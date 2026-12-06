import { proto } from '@hiero-ledger/proto';
import { Client, Transaction } from '@hiero-ledger/sdk';
import {
  buildSwap,
  matchesPrepared,
  createApproval,
  freshIntent,
  simulateSwap,
  submitSigned,
  payerSigned,
  journal,
} from '../treasury-executor.ts';
import { reconcileSwap } from '../treasury-reconcile.ts';
import { base, collectOne, account, evm, checkBounds, save, target } from './review.mjs';
import { readTreasuryAccount } from '../treasury-observer.ts';
import { join } from 'node:path';
import { openSync, writeFileSync, closeSync, existsSync } from 'node:fs';
const method = 'hedera_signTransaction',
  chain = 'hedera:mainnet';
const mission = join(base, 'owner-mission.claim');

function sameAccount(session) {
  const ns = session?.namespaces?.hedera;
  return ns?.accounts?.includes(chain + ':' + account) && ns.methods?.includes(method);
}
export function signatureRequest(bytes, prepared, signer) {
  const envelope = proto.TransactionList.decode(bytes);
  const first = envelope.transactionList[0];
  if (!first?.signedTransactionBytes?.length) throw Error('Invalid frozen transaction list');
  const raw = proto.SignedTransaction.decode(first.signedTransactionBytes);
  if (!raw?.bodyBytes?.length || raw.sigMap?.sigPair?.length) throw Error('Unsigned transaction required');
  const one = proto.TransactionList.encode({ transactionList: [first] }).finish();
  if (!matchesPrepared(Transaction.fromBytes(one), prepared))
    throw Error('Frozen body differs from approval');
  return {
    body: Buffer.from(raw.bodyBytes),
    request: {
      method,
      params: {
        signerAccountId: chain + ':' + signer,
        transactionBody: Buffer.from(raw.bodyBytes).toString('base64'),
      },
    },
  };
}
export function assemble(body, result, prepared) {
  if (typeof result?.signatureMap !== 'string' || result.signatureMap.length > 8192)
    throw Error('Invalid signature response');
  const sigMap = proto.SignatureMap.decode(Buffer.from(result.signatureMap, 'base64'));
  if (!sigMap.sigPair?.length) throw Error('Wallet returned no signature');
  const signedTransactionBytes = proto.SignedTransaction.encode({ bodyBytes: body, sigMap }).finish();
  const tx = Transaction.fromBytes(
    proto.TransactionList.encode({ transactionList: [{ signedTransactionBytes }] }).finish(),
  );
  if (!matchesPrepared(tx, prepared)) throw Error('Signed body differs from approval');
  return tx;
}
export async function execute(model, client, session, onState) {
  if (existsSync(mission)) throw Error('One-shot mission already claimed. Check its existing receipt.');
  if (!sameAccount(session)) throw Error('Expected the authorized Mainnet HashPack account');
  const evidence = model.evidence;
  checkBounds(evidence);
  const original = evidence.report.intent;
  if (!model.canSign || model.ai.choice.choice !== 'ALLOCATE_' + original.amount_in_tinybar)
    throw Error('Local model has not selected this eligible route');
  const age = Date.now() - Date.parse(model.reviewed_at);
  if (age < 0 || age > 600000) throw Error('Refresh the model decision');
  const { approval, approval_sha256 } = createApproval(
    evidence,
    evidence.report.intent_sha256.slice(0, 12),
    Math.floor(Date.now() / 1000),
  );
  const { observation, events } = await collectOne(approval.amount_in_tinybar);
  const { intent } = freshIntent(approval, evidence, observation, Date.now(), events);
  if (intent.recipient_evm.toLowerCase() !== evm || BigInt(intent.minimum_out_usdc_atomic) < 1500000n)
    throw Error('Current terms fall below the owner mandate');
  const { tx, prepared } = buildSwap(intent, approval_sha256, Date.now() - 5000, events.posture.avoid_nodes);
  const simulation = await simulateSwap(prepared, evm);
  if (!simulation.ok) throw Error('Simulation did not pass: ' + simulation.reason);
  const log = journal(join(base, 'execution.jsonl'), join(base, 'claims'));
  log.append({ stage: 'prepared', approval_sha256, prepared, simulation, at: new Date().toISOString() });
  const record = { evidence, ai: model.ai, approval, approval_sha256, prepared, simulation };
  save('pending-intent.json', record);
  onState({ stage: 'wallet', prepared, simulation, owner: account, recipient: evm });
  const { body, request } = signatureRequest(tx.toBytes(), prepared, account);
  if (Date.now() >= prepared.deadline_unix_s * 1000) throw Error('Quote expired before the wallet request');
  const reply = await client.request({ topic: session.topic, chainId: chain, request });
  const signed = assemble(body, reply, prepared);
  const now = Date.now(),
    approvedKey = await payerSigned(signed, account);
  if (!approvedKey) throw Error('Signature does not match the published payer key');
  if (now >= prepared.deadline_unix_s * 1000)
    throw Error('Wallet signature arrived after the protected quote expired');
  const active = await readTreasuryAccount(account);
  if (
    typeof active === 'string' ||
    !active.usdc_associated ||
    active.usdc_frozen ||
    BigInt(active.usdc_atomic) >= BigInt(target) ||
    BigInt(active.hbar_tinybar) <
      BigInt(prepared.payable_tinybar) + BigInt(prepared.max_fee_tinybar) + 1000000000n
  )
    throw Error('Treasury state changed before submission');
  const cli = Client.forMainnet().setTransportSecurity(true);
  try {
    const result = await submitSigned(
      signed,
      approval_sha256,
      prepared,
      log,
      async (transaction) => {
        const fd = openSync(mission, 'wx', 0o600);
        try {
          writeFileSync(fd, JSON.stringify({ transaction_id: prepared.transaction_id, approval_sha256 }));
        } finally {
          closeSync(fd);
        }
        onState({ stage: 'submitted', transaction_id: prepared.transaction_id });
        transaction.setMaxAttempts(1);
        const response = await transaction.execute(cli);
        const receipt = await response.getReceipt(cli);
        return { status: String(receipt.status) };
      },
      async () => approvedKey,
      { approvalExpiresAt: approval.expires_at_unix_s },
    );
    save('submission.json', result);
    onState({ stage: 'consensus', ...result });
    return await reconcile(record, onState);
  } finally {
    cli.close();
  }
}
export async function reconcile(record, onState) {
  for (let n = 0; n < 10; n++) {
    const receipt = await reconcileSwap(record);
    save('receipt.json', receipt);
    if (['reconciled', 'failed_on_chain', 'mismatch'].includes(receipt.status)) {
      onState({ stage: 'receipt', receipt });
      return receipt;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw Error('Mirror index pending. Check the existing transaction ID. No resubmission.');
}
