import assert from 'node:assert/strict';
import { createHash, createPublicKey, ECDH } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccountId, ContractExecuteTransaction, ContractId, Hbar, PrivateKey, Timestamp, Transaction, TransactionId } from '@hiero-ledger/sdk';
import { createOwnerWallet } from './native-wallet.ts';
import { createSpendPolicy } from './native-wallet-spend.ts';

test('the attached local wallet signs only the approved SaucerSwap envelope and reserves once', async (t) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'nogra-wallet-sign-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const accountId = '0.0.900001';
  const recipient = '0x00000000000000000000000000000000000dbba1';
  const disposable = Buffer.alloc(32);
  disposable[31] = 1;
  const fixtureKey = PrivateKey.fromBytesECDSA(disposable);
  const point = ECDH.convertKey(Buffer.from(fixtureKey.publicKey.toBytesRaw()), 'secp256k1', undefined, undefined, 'uncompressed') as Buffer;
  const publicKey = createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'secp256k1', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
  } });
  const now = 1_800_000_005_000;
  let clock = now;
  const passphrase = Buffer.from('local synthetic fixture passphrase');
  const owner = { ownerUid: process.geteuid!(), expiresAtMs: now + 90_000 };
  let expireDuringResolver = false;
  const wallet = createOwnerWallet(join(dir, 'hedera-' + accountId + '.encrypted.json'), {
    now: () => clock, kdfCost: 2 ** 15, resolver: async (account, network) => {
      assert.equal(account, accountId);
      assert.equal(network, 'hedera:mainnet');
      if (expireDuringResolver) clock = now + 70_000;
      return publicKey;
    },
  });
  assert.equal((await wallet.attachHederaEcdsa(accountId, disposable, passphrase, owner)).state, 'registered');

  const validStartMs = now - 5_000;
  const routerDeadlineUnixS = (now + 60_000) / 1000;
  const nonce = 'b8'.repeat(32);
  const minimumOutUsdcAtomic = '9919161';
  const calldata = '7ff36ab5' + [
    9919161n, 0x80n, BigInt(recipient), BigInt(routerDeadlineUnixS), 2n, 1456986n, 456858n,
  ].map(value => value.toString(16).padStart(64, '0')).join('');
  const prepared = (gas: number, nodes = ['0.0.3', '0.0.4', '0.0.7']) => {
    const tx = new ContractExecuteTransaction()
      .setContractId(ContractId.fromString('0.0.3045981'))
      .setGas(gas)
      .setPayableAmount(Hbar.fromTinybars('1000'))
      .setFunctionParameters(Buffer.from(calldata, 'hex'))
      .setMaxTransactionFee(Hbar.fromTinybars('50'))
      .setTransactionId(TransactionId.withValidStart(AccountId.fromString(accountId),
        Timestamp.fromDate(new Date(validStartMs))))
      .setTransactionMemo('NograOS treasury ' + nonce.slice(0, 16))
      .setNodeAccountIds(nodes.map(id => AccountId.fromString(id)))
      .freeze();
    const unsignedBytes = tx.toBytes();
    return {
      unsignedBytes, validStartMs, routerDeadlineUnixS, minimumOutUsdcAtomic,
      request: { kind: 'nograos_treasury_swap_v1', network: 'hedera:mainnet', asset: 'HBAR',
        router: '0.0.3045981', accountId, agentId: 'treasury', missionId: 'mission-1', recipient,
        amountTinybar: '1000', maxFeeTinybar: '50', nonce,
        expiresAtMs: routerDeadlineUnixS * 1000,
        transactionSha256: createHash('sha256').update(unsignedBytes).digest('hex') },
    };
  };
  const policy = createSpendPolicy({
    network: 'hedera:mainnet', accountId, agentId: 'treasury', missionIds: ['mission-1'],
    recipients: [recipient], maxPerTxTinybar: '1050', maxFeeTinybar: '50',
    maxPerMissionTinybar: '1050', maxPerAgentDayTinybar: '1050',
  });
  const approved = prepared(300_000);
  await assert.rejects(wallet.signPreparedTreasurySwap(prepared(300_001), policy, passphrase, owner), /transaction bytes differ/i);
  await assert.rejects(wallet.signPreparedTreasurySwap(
    prepared(300_000, ['0.0.3', '0.0.4', '0.0.5']), policy, passphrase, owner), /transaction bytes differ/i);
  expireDuringResolver = true;
  await assert.rejects(wallet.signPreparedTreasurySwap(approved, policy, passphrase, owner), /signing window/);
  expireDuringResolver = false;
  clock = now;
  const signature = await wallet.signPreparedTreasurySwap(approved, policy, passphrase, owner);
  assert.ok(fixtureKey.publicKey.verifyTransaction(Transaction.fromBytes(signature)));
  await assert.rejects(wallet.signPreparedTreasurySwap(approved, policy, passphrase, owner), /reservation journal/);
});
