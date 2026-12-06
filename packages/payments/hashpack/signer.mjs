import { proto } from '@hiero-ledger/proto';
import { Transaction } from '@hiero-ledger/sdk';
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
import { join } from 'node:path';
import { openSync, writeFileSync, closeSync, existsSync } from 'node:fs';
const method = 'hedera_signTransaction',
  chain = 'hedera:mainnet';
import { retryClaim, assertPriorClosed, webClient, checkAggregate, ownerFeeAllIn } from './retry-gate.mjs';
const mission = join(base, retryClaim);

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
// The wallet has more reading time. The existing economic and market freshness checks still run at broadcast.
export function walletReviewTerms(intent, report, approval, nowMs, events) {
  const candidate = report.options.find(
    (o) =>
      o.venue === intent.venue && o.amount_in_tinybar === intent.amount_in_tinybar && o.status === 'eligible',
  );
  if (!candidate?.estimate) throw Error('Missing eligible live quote');
  const quote = BigInt(candidate.estimate.quoted_out_usdc_atomic),
    guardFloor = BigInt(intent.minimum_out_usdc_atomic);
  if (quote < guardFloor || guardFloor < 1500000n)
    throw Error('Protected quote does not meet the owner target');
  // Half the currently permitted slip gives the signed floor a tighter cushion for the later fresh guard.
  const signedFloor = guardFloor + (quote - guardFloor + 1n) / 2n;
  const nowS = Math.floor(nowMs / 1000);
  // Frozen native valid start is now-5 seconds, default validity 120 seconds. Leave a further 15s margin.
  const event = events.posture.execute_before?.starts_at;
  const deadline = Math.min(
    nowS + 95,
    approval.expires_at_unix_s,
    event ? Math.floor(Date.parse(event) / 1000) : Infinity,
  );
  if (!Number.isSafeInteger(deadline) || deadline - nowS < 15)
    throw Error('Insufficient authorized wallet review time');
  return { ...intent, minimum_out_usdc_atomic: signedFloor.toString(), deadline_unix_s: deadline };
}
export function checkAtBroadcast(prepared, intent, sim, events, nowMs) {
  const current = BigInt(intent.minimum_out_usdc_atomic),
    signed = BigInt(prepared.minimum_out_usdc_atomic);
  if (!sim.ok || BigInt(sim.amount_out_usdc_atomic) < signed || signed < current)
    throw Error('Fresh quote or exact simulation moved outside the signed price limits');
  if (
    prepared.contract !== intent.router ||
    prepared.payable_tinybar !== intent.amount_in_tinybar ||
    intent.payer_account !== account ||
    intent.recipient_evm?.toLowerCase() !== evm ||
    BigInt(prepared.max_fee_tinybar) > BigInt(intent.maximum_network_fee_tinybar)
  )
    throw Error('Fresh intent differs from the signed action');
  const next = events.posture.execute_before?.starts_at;
  if (events.posture.level === 'halt' || (next && prepared.deadline_unix_s * 1000 > Date.parse(next)))
    throw Error('A market event changed the execution window');
  if (nowMs + 3000 >= Math.min(prepared.deadline_unix_s, intent.deadline_unix_s) * 1000)
    throw Error('Signed transaction or fresh quote is expiring');
}
export async function execute(model, client, session, onState) {
  if (existsSync(mission)) throw Error('One-shot mission already claimed. Check its existing receipt.');
  const closure = await assertPriorClosed(base);
  save('first-attempt-closure.json', closure);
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
  const { intent, report } = freshIntent(approval, evidence, observation, Date.now(), events, true);
  if (intent.recipient_evm.toLowerCase() !== evm || BigInt(intent.minimum_out_usdc_atomic) < 1500000n)
    throw Error('Current terms fall below the owner mandate');
  const preparedAt = Date.now();
  const reviewTerms = walletReviewTerms(intent, report, approval, preparedAt, events);
  const { tx, prepared } = buildSwap(
    reviewTerms,
    approval_sha256,
    preparedAt - 5000,
    events.posture.avoid_nodes,
  );
  if (prepared.deadline_unix_s * 1000 > preparedAt - 5000 + tx.transactionValidDuration * 1000 - 5000)
    throw Error('Native validity too short');
  checkAggregate(prepared, observation.gas_price_tinybar);
  const simulation = await simulateSwap(prepared, evm);
  if (!simulation.ok) throw Error('Simulation did not pass: ' + simulation.reason);
  const log = journal(join(base, 'execution.jsonl'), join(base, 'claims'));
  log.append({ stage: 'prepared', approval_sha256, prepared, simulation, at: new Date().toISOString() });
  const record = {
    evidence,
    ai: model.ai,
    approval,
    approval_sha256,
    prepared,
    simulation,
    wallet_review_seconds: 95,
    prior: closure,
    all_in_fee_cap_tinybar: ownerFeeAllIn.toString(),
  };
  save('retry-pending-intent.json', record);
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
  onState({ stage: 'rechecking', transaction_id: prepared.transaction_id });
  // No execution can occur on the stale pre-wallet quote. Fetch and simulate the signed data again.
  const last = await collectOne(approval.amount_in_tinybar);
  const after = freshIntent(approval, evidence, last.observation, Date.now(), last.events, true);
  checkAggregate(prepared, last.observation.gas_price_tinybar);
  const actual = await simulateSwap(prepared, evm);
  checkAtBroadcast(prepared, after.intent, actual, last.events, Date.now());
  const active = last.observation.account;
  if (
    typeof active === 'string' ||
    !active.usdc_associated ||
    active.usdc_frozen ||
    BigInt(active.usdc_atomic) >= BigInt(target) ||
    BigInt(active.hbar_tinybar) < BigInt(prepared.payable_tinybar) + ownerFeeAllIn + 1000000000n
  )
    throw Error('Treasury state changed before submission');
  save('broadcast-preflight.json', {
    block: after.report.block,
    prepared_minimum: prepared.minimum_out_usdc_atomic,
    fresh_minimum: after.intent.minimum_out_usdc_atomic,
    simulation: actual,
    checked_at: new Date().toISOString(),
  });
  const cli = webClient();
  try {
    const result = await submitSigned(
      signed,
      approval_sha256,
      prepared,
      log,
      async (transaction) => {
        checkAtBroadcast(prepared, after.intent, actual, last.events, Date.now());
        const fd = openSync(mission, 'wx', 0o600);
        try {
          writeFileSync(fd, JSON.stringify({ transaction_id: prepared.transaction_id, approval_sha256 }));
        } finally {
          closeSync(fd);
        }
        onState({ stage: 'submitted', transaction_id: prepared.transaction_id });
        transaction.setMaxAttempts(1);
        try {
          const response = await transaction.execute(cli);
          save('retry-network-response.json', {
            transaction_id: response.transactionId.toString(),
            node: response.nodeId?.toString(),
            precheck: 'OK',
          });
          const receipt = await response.getReceipt(cli);
          return { status: String(receipt.status) };
        } catch (e) {
          save('retry-transport-status.json', {
            transaction_id: prepared.transaction_id,
            code:
              e.status?.toString() ||
              String(e.message).match(
                /(?:RECEIPT_NOT_FOUND|DEADLINE_EXCEEDED|INSUFFICIENT_[A-Z_]+|INVALID_[A-Z_]+|UNAVAILABLE|BUSY)/,
              )?.[0] ||
              'UNKNOWN',
          });
          throw e;
        }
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
