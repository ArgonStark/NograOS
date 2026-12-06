import assert from 'node:assert/strict';
import { createPublicKey, ECDH } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PrivateKey } from '@hiero-ledger/sdk';
import { decideTreasury } from './treasury-agent.ts';
import { readPolicy } from './treasury-decision.ts';
import { observeTreasury } from './treasury-observer.ts';
import { fixtureAccount, fixtureMirror, fixtureNow, fixturePolicy } from './treasury-fixtures.ts';
import { createOwnerWallet } from './native-wallet.ts';
import { executeNativeTreasury, nativeTreasuryReceipt } from './native-treasury-transaction.ts';

async function setup(t: test.TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'nogra-treasury-native-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyBytes = Buffer.alloc(32);
  keyBytes[31] = 1;
  const key = PrivateKey.fromBytesECDSA(keyBytes);
  const point = ECDH.convertKey(Buffer.from(key.publicKey.toBytesRaw()), 'secp256k1', undefined, undefined, 'uncompressed') as Buffer;
  const publicKey = createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'secp256k1', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
  } });
  const owner = { ownerUid: process.geteuid!(), expiresAtMs: fixtureNow + 120_000 };
  const passphrase = Buffer.from('local treasury demo test passphrase');
  let clock = fixtureNow;
  const now = () => clock;
  const resolver = async () => publicKey;
  const wallet = createOwnerWallet(join(dir, 'hedera-' + fixtureAccount + '.encrypted.json'),
    { now, resolver, kdfCost: 2 ** 15 });
  assert.equal((await wallet.attachHederaEcdsa(fixtureAccount, keyBytes, passphrase, owner)).state, 'registered');
  keyBytes.fill(0);
  const amounts = [fixturePolicy.amount_in_tinybar];
  const observe = (account: string, values: readonly string[]) => observeTreasury(account, values, undefined, fixtureMirror().read);
  const evidence = decideTreasury(readPolicy(JSON.stringify(fixturePolicy)), fixtureAccount, amounts,
    await observe(fixtureAccount, amounts), 'mainnet_read_only', fixtureNow);
  const verifySignature: NonNullable<Parameters<typeof executeNativeTreasury>[5]>['verifySignature'] =
    async (tx, account) => account === fixtureAccount && key.publicKey.verifyTransaction(tx);
  let simulations = 0;
  let submits = 0;
  let simulates = true;
  let uncertain = false;
  const deps: NonNullable<Parameters<typeof executeNativeTreasury>[5]> = {
    now, resolver, observe, verifySignature,
    simulate: async () => {
      simulations++;
      return simulates ? { ok: true, amount_out_usdc_atomic: '9969006' } : { ok: false, reason: 'simulation_failed' };
    },
    submit: async tx => {
      submits++;
      assert.ok(key.publicKey.verifyTransaction(tx));
      if (uncertain) throw new Error('test network response missing');
      return { status: 'SUCCESS' };
    },
  };
  return {
    dir, evidence, consent: 'SWAP ' + evidence.report.intent_sha256!.slice(0, 12), owner, passphrase, deps,
    counts: () => [simulations, submits], failSimulation: () => { simulates = false; },
    timeoutSubmit: () => { uncertain = true; }, expire: () => { clock += 30_000; },
  };
}

test('wallet submits only after typed consent, simulation and owner decryption, then reconciles the same ID', async (t) => {
  const f = await setup(t);
  await assert.rejects(executeNativeTreasury(f.dir, f.evidence, 'no', f.passphrase, f.owner, f.deps),
    /owner_consent_required/);
  assert.deepEqual(f.counts(), [0, 0]);
  await assert.rejects(executeNativeTreasury(f.dir, f.evidence, f.consent, Buffer.from('invalid local passphrase'), f.owner, f.deps),
    /Unable to unlock wallet/);
  assert.deepEqual(f.counts(), [1, 0]);
  const result = await executeNativeTreasury(f.dir, f.evidence, f.consent, f.passphrase, f.owner, f.deps);
  assert.equal(result.status, 'SUCCESS');
  assert.deepEqual(f.counts(), [2, 1]);
  await assert.rejects(executeNativeTreasury(f.dir, f.evidence, f.consent, f.passphrase, f.owner, f.deps),
    /decision_already_used/);
  const report = await nativeTreasuryReceipt(f.dir, 'latest', f.owner.ownerUid, async ({ prepared, evidence }) => {
    assert.equal(prepared.transaction_id, result.transaction_id);
    assert.equal(evidence.evidence_sha256, result.evidence_sha256);
    return { kind: 'treasury_reconciliation_v1', network: 'hedera:mainnet', transaction_id: prepared.transaction_id,
      evidence_sha256: evidence.evidence_sha256, approval_sha256: '', decision: 'fixture', status: 'pending', checks: [] };
  });
  assert.equal(report.transaction_id, result.transaction_id);
  assert.deepEqual(f.counts(), [2, 1]);
});

test('failed simulation and expiry during payer verification prevent dispatch', async (t) => {
  const failed = await setup(t);
  failed.failSimulation();
  await assert.rejects(executeNativeTreasury(failed.dir, failed.evidence, failed.consent, failed.passphrase,
    failed.owner, failed.deps), /simulation_failed/);
  assert.deepEqual(failed.counts(), [1, 0]);

  const expired = await setup(t);
  const verify = expired.deps.verifySignature!;
  expired.deps.verifySignature = async (tx, payer) => {
    expired.expire();
    return verify(tx, payer);
  };
  const result = await executeNativeTreasury(expired.dir, expired.evidence, expired.consent, expired.passphrase,
    expired.owner, expired.deps);
  assert.equal(result.status, 'EXPIRED_BEFORE_SUBMISSION');
  assert.deepEqual(expired.counts(), [1, 0]);
});

test('uncertain submission still saves the transaction and blocks retransmission', async (t) => {
  const f = await setup(t);
  f.timeoutSubmit();
  const result = await executeNativeTreasury(f.dir, f.evidence, f.consent, f.passphrase, f.owner, f.deps);
  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.transaction_id, /^0\.0\.900001@/);
  await assert.rejects(executeNativeTreasury(f.dir, f.evidence, f.consent, f.passphrase, f.owner, f.deps),
    /decision_already_used/);
  assert.deepEqual(f.counts(), [1, 1]);
});
