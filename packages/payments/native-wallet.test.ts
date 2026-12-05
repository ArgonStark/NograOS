import assert from 'node:assert/strict';
import { createPublicKey, ECDH, generateKeyPairSync } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { PrivateKey } from '@hiero-ledger/sdk';
import { createOwnerWallet, walletWizardDescriptor, type WalletDependencies } from '@nograos/payments/native-wallet';

const uid = process.getuid!();
const now = 1_700_000_000_000;
const context = { ownerUid: uid, expiresAtMs: now + 60_000 };
const passphrase = Buffer.from('correct horse battery staple');
const dirs: string[] = [];
after(async () => Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))));

async function fixture(overrides: Partial<WalletDependencies> = {}) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'nograos-wallet-'));
  await chmod(dir, 0o700);
  dirs.push(dir);
  const path = join(dir, 'owner.wallet');
  const calls: [string, string][] = [];
  const deps: WalletDependencies = {
    resolver: async (id, network) => {
      calls.push([id, network]);
      return null;
    },
    now: () => now, kdfCost: 2 ** 15, ...overrides,
  };
  return { dir, path, calls, deps, wallet: createOwnerWallet(path, deps) };
}

function keyObject(compressedHex: string) {
  const point = ECDH.convertKey(Buffer.from(compressedHex, 'hex'), 'secp256k1', undefined, undefined, 'uncompressed') as Buffer;
  return createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'secp256k1', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
  } });
}

test('descriptor is secret-free and excludes writes, unscoped signing and export', () => {
  assert.ok(walletWizardDescriptor.excluded.includes('unscoped_signing'));
  assert.ok(walletWizardDescriptor.excluded.includes('key_export'));
  assert.equal(walletWizardDescriptor.account_id.source, 'owner_supplied');
  assert.ok(Object.isFrozen(walletWizardDescriptor));
});

test('generates an unfunded local ECDSA wallet with owner-only encrypted keystore', async () => {
  const { path, wallet, calls } = await fixture();
  const created = await wallet.generateLocal(passphrase, context);
  assert.equal(created.state, 'local_unfunded');
  assert.equal(created.accountId, null);
  assert.equal(created.authenticated, true);
  assert.match(created.publicKey, /^0[23][0-9a-f]{64}$/);
  assert.equal(calls.length, 0);
  const info = await stat(path);
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal(info.uid, uid);
  const text = await readFile(path, 'utf8');
  assert.ok(!text.includes(passphrase.toString()));
  const file = JSON.parse(text);
  assert.equal(file.kdf, 'scrypt');
  assert.equal(file.n, 2 ** 15);
  assert.deepEqual(await wallet.readPublic(context), { ...created, authenticated: false });
  await assert.rejects(wallet.generateLocal(passphrase, context), /already exists/);
});

test('fresh salts and nonces for every wallet', async () => {
  const a = await fixture();
  const b = await fixture();
  await a.wallet.generateLocal(passphrase, context);
  await b.wallet.generateLocal(passphrase, context);
  const fa = JSON.parse(await readFile(a.path, 'utf8'));
  const fb = JSON.parse(await readFile(b.path, 'utf8'));
  assert.notEqual(fa.salt, fb.salt);
  assert.notEqual(fa.nonce, fb.nonce);
});

test('unlock, lock and wrong passphrase', async () => {
  const { wallet } = await fixture();
  const created = await wallet.generateLocal(passphrase, context);
  const session = await wallet.unlock(passphrase, context);
  assert.equal(session.publicKey, created.publicKey);
  assert.equal(session.isUnlocked(), true);
  session.lock();
  assert.equal(session.isUnlocked(), false);
  assert.deepEqual(Object.keys(session).sort(), ['isUnlocked', 'lock', 'publicKey']);
  await assert.rejects(wallet.unlock(Buffer.from('wrong passphrase!!'), context), /Unable to unlock/);
  await assert.rejects(wallet.unlock(Buffer.from('short'), context), /length/);
});

test('rejects group/other permissions and foreign UID contexts', async () => {
  const { path, wallet } = await fixture();
  await wallet.generateLocal(passphrase, context);
  await chmod(path, 0o644);
  await assert.rejects(wallet.readPublic(context), /owner-only/);
  await chmod(path, 0o600);
  await assert.rejects(wallet.readPublic({ ...context, ownerUid: uid + 1 }), /Owner/);
});

test('rejects symlinks in path components and hardlinked keystores', async () => {
  const { dir, path, wallet, deps } = await fixture();
  await wallet.generateLocal(passphrase, context);
  const symlinkedFile = join(dir, 'linked.wallet');
  await symlink(path, symlinkedFile);
  await assert.rejects(createOwnerWallet(symlinkedFile, deps).readPublic(context), /unavailable/);
  await assert.rejects(createOwnerWallet(symlinkedFile, deps).generateLocal(passphrase, context), /already exists/);
  const container = join(dir, 'actual');
  await mkdir(join(container, 'private'), { mode: 0o700, recursive: true });
  const symlinkedParent = join(dir, 'alternate');
  await symlink(container, symlinkedParent, 'dir');
  const alternate = createOwnerWallet(join(symlinkedParent, 'private', 'owner.wallet'), deps);
  await assert.rejects(alternate.generateLocal(passphrase, context), /owner-controlled/);
  await link(path, join(dir, 'hardlinked.wallet'));
  await assert.rejects(wallet.readPublic(context), /owner-only/);
});

test('tampered ciphertext or authenticated metadata fails closed', async () => {
  const { path, wallet } = await fixture();
  await wallet.generateLocal(passphrase, context);
  const original = JSON.parse(await readFile(path, 'utf8'));
  const other = PrivateKey.generateECDSA().publicKey.toStringRaw();
  const ct = Buffer.from(original.ciphertext, 'base64url');
  ct[0] ^= 1;
  for (const tampered of [
    { ...original, ciphertext: ct.toString('base64url') },
    { ...original, public_key: other },
    { ...original, created_at: '2001-01-01T00:00:00.000Z' },
    { ...original, n: 2 ** 16 },
  ]) {
    await writeFile(path, JSON.stringify(tampered), { mode: 0o600 });
    await assert.rejects(wallet.unlock(passphrase, context), /Unable to unlock/);
  }
  for (const bad of [{ ...original, n: 2 ** 30 }, { ...original, extra: 1 }, { ...original, r: 1 }]) {
    await writeFile(path, JSON.stringify(bad), { mode: 0o600 });
    await assert.rejects(wallet.unlock(passphrase, context), /malformed/);
  }
});

test('imports an encrypted wallet only after authenticated decryption', async () => {
  const source = await fixture();
  const created = await source.wallet.generateLocal(passphrase, context);
  const target = await fixture();
  await assert.rejects(target.wallet.importEncrypted(source.path, Buffer.from('not the passphrase'), context));
  assert.deepEqual(await target.wallet.importEncrypted(source.path, passphrase, context), created);
  assert.equal((await stat(target.path)).mode & 0o777, 0o600);
});

test('verifies a supplied account only via the read-only resolver; mismatch is distinct', async () => {
  let resolved: ReturnType<typeof keyObject> | null = null;
  const calls: [string, string][] = [];
  const { wallet } = await fixture({ resolver: async (id, network) => {
    calls.push([id, network]);
    return resolved;
  } });
  const created = await wallet.generateLocal(passphrase, context);
  const session = await wallet.unlock(passphrase, context);
  assert.equal((await wallet.verifyAccount('0.0.1234', context, session)).state, 'account_unavailable');
  resolved = keyObject(PrivateKey.generateECDSA().publicKey.toStringRaw());
  assert.equal((await wallet.verifyAccount('0.0.1234', context, session)).state, 'account_mismatch');
  resolved = generateKeyPairSync('ed25519').publicKey;
  assert.equal((await wallet.verifyAccount('0.0.1234', context, session)).state, 'account_mismatch');
  resolved = keyObject(created.publicKey);
  assert.deepEqual(await wallet.verifyAccount('0.0.1234', context, session), {
    state: 'registered', publicKey: created.publicKey, keyType: 'ECDSA_SECP256K1',
    accountId: '0.0.1234', network: 'hedera:mainnet',
  });
  assert.deepEqual(calls.at(-1), ['0.0.1234', 'hedera:mainnet']);
  await assert.rejects(wallet.verifyAccount('0.0.01234', context, session), /canonical/);
});

test('account verification rejects forged sessions, tampered headers and resolver diagnostics', async () => {
  const privateMessage = 'PRIVATE_FIXTURE_DIAGNOSTIC';
  const { path, wallet } = await fixture({ resolver: async () => { throw new Error(privateMessage); } });
  const created = await wallet.generateLocal(passphrase, context);
  const session = await wallet.unlock(passphrase, context);
  const forged = { ...session };
  await assert.rejects(wallet.verifyAccount('0.0.1234', context, forged), /Authenticate/);
  const unavailable = await wallet.verifyAccount('0.0.1234', context, session);
  assert.equal(unavailable.state, 'account_unavailable');
  assert.ok(!JSON.stringify(unavailable).includes(privateMessage));
  const original = JSON.parse(await readFile(path, 'utf8'));
  const other = PrivateKey.generateECDSA().publicKey.toStringRaw();
  assert.notEqual(created.publicKey, other);
  await writeFile(path, JSON.stringify({ ...original, public_key: other }));
  assert.equal((await wallet.readPublic(context)).authenticated, false);
  await assert.rejects(wallet.verifyAccount('0.0.1234', context, session), /Authenticate/);
});

test('expired owner context blocks every operation and auto-locks sessions', async () => {
  let clock = now;
  const { wallet } = await fixture({ now: () => clock });
  await wallet.generateLocal(passphrase, context);
  const session = await wallet.unlock(passphrase, context);
  clock = context.expiresAtMs;
  assert.equal(session.isUnlocked(), false);
  await assert.rejects(wallet.readPublic(context), /expired/);
  await assert.rejects(wallet.unlock(passphrase, context), /expired/);
  await assert.rejects(wallet.generateLocal(passphrase, context), /expired/);
  await assert.rejects(wallet.verifyAccount('0.0.1234', context, session), /expired/);
});


test('attaches an existing ECDSA account only after the public key matches', async () => {
  const disposable = Buffer.alloc(32);
  disposable[31] = 1;
  const publicKey = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
  let resolved = generateKeyPairSync('ed25519').publicKey;
  const { wallet, path } = await fixture({ resolver: async () => resolved });
  const accountId = '0.0.900001';
  assert.deepEqual(await wallet.attachHederaEcdsa(accountId, disposable, passphrase, context),
    { state: 'account_mismatch', accountId });
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  resolved = keyObject(publicKey);
  const attached = await wallet.attachHederaEcdsa(accountId, disposable, passphrase, context);
  assert.deepEqual(attached, { state: 'registered', publicKey, keyType: 'ECDSA_SECP256K1',
    accountId, network: 'hedera:mainnet' });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await readFile(path)).includes(disposable), false);
  await assert.rejects(wallet.attachHederaEcdsa(accountId, disposable, passphrase, context), /already exists/);
  const session = await wallet.unlock(passphrase, context);
  assert.deepEqual(await wallet.verifyAccount(accountId, context, session), attached);
});
