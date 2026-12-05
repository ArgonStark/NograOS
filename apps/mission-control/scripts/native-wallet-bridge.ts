import { ECDH } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { publicKeyToAddress } from 'viem/accounts';
import { createOwnerWallet, walletWizardDescriptor } from '../../../packages/payments/native-wallet.ts';

const passphraseLimit = walletWizardDescriptor.passphrase.max_bytes;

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

async function readPassphrase(target: Buffer) {
  let length = 0;
  for await (const chunk of process.stdin) {
    try {
      if (length + chunk.length > target.length) throw new Error('Passphrase exceeds the input limit.');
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

async function main() {
  const [operation, ...extra] = process.argv.slice(2);
  const ownerUid = process.geteuid?.();
  if ((operation !== 'inspect' && operation !== 'create') || extra.length || !ownerUid) throw new Error('Invalid request.');
  if (await liveSession()) return { state: 'live_session' };
  const state = process.env.XDG_STATE_HOME;
  const root = resolve(state && isAbsolute(state) ? state : join(homedir(), '.local', 'state'));
  const directory = join(root, 'nograos', 'wallet');
  const path = join(directory, 'owner.encrypted.json');
  const passphrase = Buffer.alloc(passphraseLimit);
  try {
    const secret = operation === 'create' ? await readPassphrase(passphrase) : null;
    if (secret !== null && secret.length < walletWizardDescriptor.passphrase.min_bytes) throw new Error('Passphrase too short.');
    if (!(await stateDirectory(directory, ownerUid, operation === 'create', true))) return { state: 'absent' };
    try {
      await lstat(path);
      if (operation === 'create') throw new Error('Wallet already exists.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (operation === 'inspect') return { state: 'absent' };
    }
    const wallet = createOwnerWallet(path, { now: Date.now, resolver: async () => null });
    const context = { ownerUid, expiresAtMs: Date.now() + 30_000 };
    const info = secret === null ? await wallet.readPublic(context) : await wallet.generateLocal(secret, context);
    const point = ECDH.convertKey(Buffer.from(info.publicKey, 'hex'), 'secp256k1', undefined, 'hex', 'uncompressed');
    return { state: info.state, address: publicKeyToAddress(`0x${point}`), authenticated: info.authenticated };
  } finally { passphrase.fill(0); }
}

try {
  process.stdout.write(`${JSON.stringify(await main())}\n`);
} catch {
  process.stdout.write('{"state":"unavailable"}\n');
  process.exitCode = 1;
}
