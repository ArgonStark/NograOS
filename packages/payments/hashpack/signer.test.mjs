import test from 'node:test';
import assert from 'node:assert/strict';
import { PrivateKey, Transaction } from '@hiero-ledger/sdk';
import { proto } from '@hiero-ledger/proto';
import { buildSwap } from '../treasury-executor.ts';
import { signatureRequest, assemble } from './signer.mjs';
import { checkBounds } from './review.mjs';
import { sha256 } from '../treasury-agent.ts';
const id = '0.0.900001'; // synthetic test-only payer
const intent = {
  payer_account: id,
  recipient_evm: '0x' + '01'.repeat(20),
  minimum_out_usdc_atomic: '1500123',
  amount_in_tinybar: '3100000000',
  maximum_network_fee_tinybar: '100000000',
  deadline_unix_s: 1800000050,
  venue: 'saucerswap-v1',
  router: '0.0.3045981',
};
const { tx, prepared } = buildSwap(intent, 'ac'.repeat(32), 1800000000000);
const { body, request } = signatureRequest(tx.toBytes(), prepared, id);
test('one literal native body preserves exact receipt binding and payer signature', () => {
  const ephemeral = PrivateKey.generateECDSA();
  const signature = ephemeral.sign(body);
  const sig = proto.SignatureMap.encode({
    sigPair: [{ pubKeyPrefix: ephemeral.publicKey.toBytesRaw(), ECDSASecp256k1: signature }],
  }).finish();
  const assembled = assemble(body, { signatureMap: Buffer.from(sig).toString('base64') }, prepared);
  assert.equal(request.method, 'hedera_signTransaction');
  assert.equal(request.params.signerAccountId, 'hedera:mainnet:' + id);
  assert.deepEqual(body, Buffer.from(request.params.transactionBody, 'base64'));
  assert.equal(assembled.nodeAccountIds.length, 1);
  assert.equal(ephemeral.publicKey.verifyTransaction(assembled), true);
  assert.equal(PrivateKey.generateECDSA().publicKey.verifyTransaction(assembled), false);
  assert.equal(assembled.transactionId.toString(), prepared.transaction_id);
  assembled.setMaxAttempts(1);
  assert.equal(assembled.maxAttempts, 1);
});
test('different minimum, payable amount, router, recipient, fee or txn ID is rejected', () => {
  for (const bad of [
    { calldata: '01' },
    { payable_tinybar: '1' },
    { contract: '0.0.1' },
    { max_fee_tinybar: '123' },
    { transaction_id: '0.0.1@1.2' },
  ]) {
    assert.throws(() => signatureRequest(tx.toBytes(), { ...prepared, ...bad }, id));
  }
});
test('refuses empty signature maps or unsupported input', () => {
  assert.throws(() => assemble(body, { signatureMap: '' }, prepared));
  assert.throws(() => signatureRequest(Buffer.from('no'), prepared, id));
});
test('guard rejects holds and a proposal that exceeds this owner mandate', () => {
  const report = {
    kind: 'treasury_agent_decision_v1',
    source: 'mainnet_read_only',
    decision: 'hold',
    intent: null,
    intent_sha256: null,
  };
  assert.throws(() => checkBounds({ report, evidence_sha256: sha256(report) }));
  const changed = {
    ...intent,
    network: 'hedera:mainnet',
    amount_in_tinybar: '3100000001',
    payer_account: '0.0.10976483',
    recipient_evm: '0xba352eb479b3daa58a84fb3dbc1a2d1068b540e3',
    maximum_total_debit_tinybar: '3200000001',
  };
  const excessive = {
    ...report,
    decision: 'proposal',
    intent: changed,
    intent_sha256: sha256(changed),
    account: { usdc_associated: true },
    objective: { target_usdc_atomic: '1500000' },
  };
  assert.throws(() => checkBounds({ report: excessive, evidence_sha256: sha256(excessive) }));
});
test('the official V2 router preserves exact multicall/minimum for a single-node wallet signature', () => {
  const alt = { ...intent, venue: 'saucerswap-v2', router: '0.0.3949434' };
  const v2 = buildSwap(alt, 'bd'.repeat(32), 1800000000000);
  const req = signatureRequest(v2.tx.toBytes(), v2.prepared, id);
  const payer = PrivateKey.generateECDSA();
  const signatureMap = proto.SignatureMap.encode({
    sigPair: [{ pubKeyPrefix: payer.publicKey.toBytesRaw(), ECDSASecp256k1: payer.sign(req.body) }],
  }).finish();
  const assembled = assemble(
    req.body,
    { signatureMap: Buffer.from(signatureMap).toString('base64') },
    v2.prepared,
  );
  assert.equal(assembled.contractId.toString(), '0.0.3949434');
  assert.equal(payer.publicKey.verifyTransaction(assembled), true);
  assert.equal(Buffer.from(assembled.functionParameters).toString('hex'), v2.prepared.calldata);
});
