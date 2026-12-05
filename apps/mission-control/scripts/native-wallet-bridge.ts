import { ECDH, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { publicKeyToAddress } from 'viem/accounts';
import { createMainnetAccountKeyResolver, isCanonicalAccountId } from '../../../packages/payments/account-key.ts';
import { createOwnerWallet, walletWizardDescriptor } from '../../../packages/payments/native-wallet.ts';

const passphraseLimit = walletWizardDescriptor.passphrase.max_bytes;
const sourceLimit = 4096;
const rawHexBytes = 64;
const attachedName = /^hedera-(.*)\.encrypted\.json$/;


async function stateDirectory(path: string, ownerUid: number, create: boolean, ownerOnly: boolean): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !(await stateDirectory(parent, ownerUid, create, false))) return false;
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!create) return false;
    await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    info = await lstat(path);
  }
  const systemParent = info.uid === 0 && ((info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0);
  const ownerParent = info.uid === ownerUid && (info.mode & (ownerOnly ? 0o077 : 0o022)) === 0;
  if (!info.isDirectory() || (!ownerParent && (ownerOnly || !systemParent))) throw new Error('Untrusted state directory.');
  return true;
}

async function readInput(target: Buffer) {
  let length = 0;
  for await (const chunk of process.stdin) {
    try {
      if (length + chunk.length > target.length) throw new Error('Wallet input exceeds the limit.');
      chunk.copy(target, length);
      length += chunk.length;
    } finally { chunk.fill(0); }
  }
  return target.subarray(0, length);
}

async function liveSession() {
  if (process.platform !== 'linux') return false;
  const boot = await readFile('/proc/cmdline', 'utf8');
  if (boot.split(/\s+/).includes('boot=live')) return true;
  try {
    return (await lstat('/run/live/medium')).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function evmAddress(publicKey: string) {
  const point = ECDH.convertKey(Buffer.from(publicKey, 'hex'), 'secp256k1', undefined, 'hex', 'uncompressed');
  return publicKeyToAddress(`0x${point}`);
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

function decodeSecret(hex: Buffer) {
  const secret = Buffer.alloc(32);
  const nibble = (byte: number) => {
    if (byte >= 48 && byte <= 57) return byte - 48;
    const letter = byte | 32;
    return letter >= 97 && letter <= 102 ? letter - 87 : -1;
  };
  for (let i = 0; i < secret.length; i++) {
    const upper = nibble(hex[i * 2]);
    const lower = nibble(hex[i * 2 + 1]);
    if (upper < 0 || lower < 0 || hex.length !== rawHexBytes) {
      secret.fill(0);
      throw new Error('Invalid ECDSA private key encoding.');
    }
    secret[i] = upper * 16 + lower;
  }
  return secret;
}

async function currentAccount(directory: string) {
  const accounts = (await readdir(directory)).flatMap(name => {
    const accountId = attachedName.exec(name)?.[1];
    return isCanonicalAccountId(accountId) ? [{ accountId, path: join(directory, name) }] : [];
  });
  if (accounts.length > 1) throw new Error('Multiple attached accounts.');
  return accounts[0];
}

function accountDetails(state: 'registered' | 'attached_locked', accountId: string, publicKey: string) {
  return { state, address: evmAddress(publicKey), public_key: publicKey, account_id: accountId, network: 'hedera:mainnet' };
}

async function syncDirectory(directory: string) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function importAccount(directory: string, ownerUid: number, accountId: string, passphrase: Buffer,
  material: { source: string } | { raw: Buffer }) {
  await stateDirectory(directory, ownerUid, true, true);
  const lock = join(directory, '.hedera-attach.lock');
  // One owner operation publishes the account binding. Concurrent imports never replace an existing wallet.
  try { await mkdir(lock, { mode: 0o700 }); } catch { return { state: 'exists' }; }
  const staging = join(directory, `.import-${randomBytes(12).toString('hex')}.json`);
  try {
    if (await currentAccount(directory)) return { state: 'exists' };
    const resolver = createMainnetAccountKeyResolver(fetch);
    const wallet = createOwnerWallet(staging, { now: Date.now, resolver });
    const context = { ownerUid, expiresAtMs: Date.now() + 120_000 };
    let result;
    try {
      if ('raw' in material) {
        result = await wallet.attachHederaEcdsa(accountId, material.raw, passphrase, context);
      } else {
        await wallet.importEncrypted(material.source, passphrase, context);
        const session = await wallet.unlock(passphrase, context);
        try { result = await wallet.verifyAccount(accountId, context, session); } finally { session.lock(); }
      }
    } catch (error) {
      if ((error as Error)?.name === 'WalletError') return { state: 'rejected' };
      throw error;
    }
    if (result.state !== 'registered') return { state: result.state, account_id: accountId };
    await link(staging, join(directory, `hedera-${accountId}.encrypted.json`));
    await unlink(staging);
    await syncDirectory(directory);
    return accountDetails('registered', result.accountId, result.publicKey);
  } finally {
    await unlink(staging).catch(() => {});
    await rmdir(lock);
  }
}

async function main() {
  const [operation, ...extra] = process.argv.slice(2);
  const ownerUid = process.geteuid?.();
  const importing = operation === 'import' && extra.length === 2 && isAbsolute(extra[0]) &&
    extra[0].length <= sourceLimit && isCanonicalAccountId(extra[1]);
  const attaching = operation === 'attach' && extra.length === 1 && isCanonicalAccountId(extra[0]);
  if (!importing && !attaching && ((operation !== 'inspect' && operation !== 'create') || extra.length)) {
    throw new Error('Invalid request.');
  }
  if (!ownerUid) throw new Error('Invalid request.');
  if (await liveSession()) return { state: 'live_session' };
  const state = process.env.XDG_STATE_HOME;
  const root = resolve(state && isAbsolute(state) ? state : join(homedir(), '.local', 'state'));
  const directory = join(root, 'nograos', 'wallet');
  const path = join(directory, 'owner.encrypted.json');
  const input = Buffer.alloc(passphraseLimit + (attaching ? rawHexBytes : 0));
  let raw: Buffer | undefined;
  try {
    const secret = operation === 'inspect' ? null : await readInput(input);
    const passphrase = attaching ? secret?.subarray(rawHexBytes) : secret;
    if (passphrase && passphrase.length < walletWizardDescriptor.passphrase.min_bytes) throw new Error('Passphrase too short.');
    if (attaching && passphrase && secret) {
      raw = decodeSecret(secret.subarray(0, rawHexBytes));
      return await importAccount(directory, ownerUid, extra[0], passphrase, { raw });
    }
    if (importing && passphrase) return await importAccount(directory, ownerUid, extra[1], passphrase, { source: extra[0] });
    if (!(await stateDirectory(directory, ownerUid, operation === 'create', true))) return { state: 'absent' };
    const context = { ownerUid, expiresAtMs: Date.now() + 30_000 };
    const walletAt = (location: string) => createOwnerWallet(location, { now: Date.now, resolver: async () => null });
    if (operation === 'inspect') {
      const account = await currentAccount(directory);
      if (account) {
        const info = await walletAt(account.path).readPublic(context);
        return accountDetails('attached_locked', account.accountId, info.publicKey);
      }
      if (!await exists(path)) return { state: 'absent' };
    }
    const wallet = walletAt(path);
    const info = passphrase ? await wallet.generateLocal(passphrase, context) : await wallet.readPublic(context);
    return { state: info.state, address: evmAddress(info.publicKey), authenticated: info.authenticated };
  } finally {
    raw?.fill(0);
    input.fill(0);
  }
}

try {
  process.stdout.write(`${JSON.stringify(await main())}\n`);
} catch {
  process.stdout.write('{"state":"unavailable"}\n');
  process.exitCode = 1;
}
