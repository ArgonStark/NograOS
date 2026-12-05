import {
  createCipheriv, createDecipheriv, createECDH, createHash, createPublicKey, ECDH, randomBytes, scrypt,
  type KeyObject,
} from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isCanonicalAccountId } from './account-key.ts';
import type { AccountKeyResolver } from './signed-body.ts';
import { createSpendJournal, createSpendPolicy, parseTreasuryRequest, validateSpend } from './native-wallet-spend.ts';
import type { SpendPolicy } from './native-wallet-spend.ts';
import { route } from './treasury-decision.ts';
import { positiveTinybar } from './tinybar.ts';

const FORMAT = 'nograos-owner-wallet';
const VERSION = 1;
const MIN_COST = 2 ** 15;
const MAX_COST = 2 ** 18;
const DEFAULT_COST = 2 ** 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MAX_FILE_BYTES = 4096;
const MIN_PASSPHRASE = 12;
const MAX_PASSPHRASE = 1024;
const MAX_OWNER_WINDOW_MS = 5 * 60 * 1000;

export type OwnerContext = { readonly ownerUid: number; readonly expiresAtMs: number };

export type PreparedTreasuryWalletSwap = {
  readonly request: unknown;
  readonly unsignedBytes: Uint8Array;
  readonly validStartMs: number;
  readonly routerDeadlineUnixS: number;
  readonly minimumOutUsdcAtomic: string;
};

export type WalletDependencies = {
  readonly resolver: AccountKeyResolver;
  readonly now: () => number;
  readonly kdfCost?: number;
};

export type LocalWallet = {
  readonly state: 'local_unfunded';
  readonly publicKey: string;
  readonly keyType: 'ECDSA_SECP256K1';
  readonly accountId: null;
  readonly authenticated: boolean;
};

export type RegisteredWallet = {
  readonly state: 'registered';
  readonly publicKey: string;
  readonly keyType: 'ECDSA_SECP256K1';
  readonly accountId: string;
  readonly network: 'hedera:mainnet';
};

export type AccountVerification =
  | RegisteredWallet
  | { readonly state: 'account_mismatch' | 'account_unavailable'; readonly accountId: string };

export type UnlockedWallet = {
  readonly publicKey: string;
  isUnlocked(): boolean;
  lock(): void;
};

/** Static, secret-free descriptor for native owner consumers. */
export const walletWizardDescriptor = Object.freeze({
  kind: 'nograos_owner_wallet_wizard_v1',
  key_type: 'ECDSA_SECP256K1',
  network: 'hedera:mainnet',
  passphrase: Object.freeze({ source: 'process_input', min_bytes: MIN_PASSPHRASE, max_bytes: MAX_PASSPHRASE }),
  keystore: Object.freeze({ kdf: 'scrypt', cipher: 'aes-256-gcm', file_mode: '0600', owner_only: true }),
  states: Object.freeze(['absent', 'local_unfunded', 'registered', 'account_mismatch', 'account_unavailable']),
  operations: Object.freeze([
    'generate_local', 'import_encrypted', 'attach_hedera_ecdsa', 'read_public_metadata', 'unlock', 'lock', 'verify_account', 'sign_prepared_treasury_swap',
  ]),
  account_id: Object.freeze({ source: 'owner_supplied', verified_by: 'read_only_mirror_resolver' }),
  excluded: Object.freeze(['funding', 'unscoped_signing', 'network_writes', 'key_export', 'clipboard', 'auto_unlock']),
});

type Header = {
  format: string; version: number; kdf: 'scrypt'; n: number; r: number; p: number;
  salt: string; nonce: string; public_key: string; created_at: string;
};

const headerKeys = ['format', 'version', 'kdf', 'n', 'r', 'p', 'salt', 'nonce', 'public_key', 'created_at'] as const;
const fileKeys = [...headerKeys, 'tag', 'ciphertext'].sort();

class WalletError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalletError';
  }
}

function checkContext(context: OwnerContext, deps: WalletDependencies) {
  const now = deps.now();
  if (!context || !Number.isSafeInteger(context.ownerUid) || !Number.isSafeInteger(context.expiresAtMs) ||
      process.geteuid?.() !== context.ownerUid || !Number.isSafeInteger(now) || now < 0 ||
      now >= context.expiresAtMs || context.expiresAtMs - now > MAX_OWNER_WINDOW_MS) {
    throw new WalletError('Owner context is invalid or expired.');
  }
}

function checkPassphrase(passphrase: Uint8Array) {
  if (!(passphrase instanceof Uint8Array) || passphrase.length < MIN_PASSPHRASE ||
      passphrase.length > MAX_PASSPHRASE) {
    throw new WalletError('Passphrase does not meet length requirements.');
  }
}

function deriveKey(passphrase: Uint8Array, salt: Buffer, n: number) {
  return new Promise<Buffer>((resolve, reject) => scrypt(passphrase, salt, 32,
    { N: n, r: SCRYPT_R, p: SCRYPT_P, maxmem: 256 * n * SCRYPT_R },
    (error, key) => error ? reject(new WalletError('Key derivation failed.')) : resolve(key)));
}

function aad(header: Header) {
  return Buffer.from(JSON.stringify(headerKeys.map(key => [key, header[key]])), 'utf8');
}

function compressedKeyObject(hex: string): KeyObject {
  const point = ECDH.convertKey(Buffer.from(hex, 'hex'), 'secp256k1', undefined, undefined, 'uncompressed') as Buffer;
  return createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'secp256k1', x: point.subarray(1, 33).toString('base64url'),
    y: point.subarray(33).toString('base64url'),
  } });
}

function parseKeystore(bytes: Buffer) {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new WalletError('Keystore is malformed.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new WalletError('Keystore is malformed.');
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const b64 = (v: unknown, len: number) => typeof v === 'string' &&
    /^[A-Za-z0-9_-]+$/.test(v) && Buffer.from(v, 'base64url').length === len &&
    Buffer.from(v, 'base64url').toString('base64url') === v;
  if (keys.length !== fileKeys.length || keys.some((key, i) => key !== fileKeys[i]) ||
      record.format !== FORMAT || record.version !== VERSION || record.kdf !== 'scrypt' ||
      typeof record.n !== 'number' || !Number.isSafeInteger(record.n) || record.n < MIN_COST ||
      record.n > MAX_COST || (record.n & (record.n - 1)) !== 0 ||
      record.r !== SCRYPT_R || record.p !== SCRYPT_P ||
      !b64(record.salt, 32) || !b64(record.nonce, 12) || !b64(record.tag, 16) ||
      !b64(record.ciphertext, 32) || typeof record.public_key !== 'string' ||
      !/^0[23][0-9a-f]{64}$/.test(record.public_key) || typeof record.created_at !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.created_at)) {
    throw new WalletError('Keystore is malformed.');
  }
  try { compressedKeyObject(record.public_key); } catch { throw new WalletError('Keystore is malformed.'); }
  return record as Header & { tag: string; ciphertext: string };
}

async function checkDirectory(path: string, uid: number) {
  let directory = dirname(path);
  let immediate = true;
  while (true) {
    let dir;
    try { dir = await lstat(directory); } catch { throw new WalletError('Wallet directory is unavailable.'); }
    // A sticky system temp directory prevents other users renaming the owner's private child.
    const stickySystem = dir.uid === 0 && (dir.mode & 0o1000) !== 0;
    const trusted = immediate ? dir.uid === uid && (dir.mode & 0o077) === 0
      : (dir.uid === uid || dir.uid === 0) && ((dir.mode & 0o022) === 0 || stickySystem);
    if (!dir.isDirectory() || !trusted) break;
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
    immediate = false;
  }
  throw new WalletError('Wallet directory must be owner-controlled.');
}

async function readOwnerFile(path: string, uid: number) {
  await checkDirectory(path, uid);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    throw new WalletError('Keystore is unavailable.');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0 || info.nlink !== 1 || info.size > MAX_FILE_BYTES) {
      throw new WalletError('Keystore must be an owner-only regular file.');
    }
    const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count);
      if (bytesRead === 0) return bytes.subarray(0, count);
      count += bytesRead;
    }
    throw new WalletError('Keystore exceeds the file size limit.');
  } catch (error) {
    if (error instanceof WalletError) throw error;
    throw new WalletError('Keystore could not be read.');
  } finally {
    await handle.close();
  }
}

async function writeOwnerFileAtomic(path: string, bytes: Buffer, uid: number) {
  await checkDirectory(path, uid);
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(12).toString('hex')}.tmp`);
  let created = false;
  try {
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    await link(temp, path); // fails if a wallet already exists: never clobber key material
    await unlink(temp);
    created = false;
    const dir = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await dir.sync(); } finally { await dir.close(); }
  } catch {
    throw new WalletError('Wallet already exists or could not be saved.');
  } finally {
    if (created) await unlink(temp).catch(() => {});
  }
}

async function decryptSecret(record: ReturnType<typeof parseKeystore>, passphrase: Uint8Array): Promise<Buffer> {
  const key = await deriveKey(passphrase, Buffer.from(record.salt, 'base64url'), record.n);
  let plain: Buffer | undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.nonce, 'base64url'), { authTagLength: 16 });
    decipher.setAAD(aad(record));
    decipher.setAuthTag(Buffer.from(record.tag, 'base64url'));
    plain = decipher.update(Buffer.from(record.ciphertext, 'base64url'));
    decipher.final().fill(0);
    const derived = createECDH('secp256k1');
    derived.setPrivateKey(plain);
    if (derived.getPublicKey('hex', 'compressed') !== record.public_key) throw new Error('mismatch');
    return plain;
  } catch {
    plain?.fill(0);
    throw new WalletError('Unable to unlock wallet.');
  } finally { key.fill(0); }
}

async function authenticate(record: ReturnType<typeof parseKeystore>, passphrase: Uint8Array) {
  (await decryptSecret(record, passphrase)).fill(0);
}

const swapNodes = ['0.0.3', '0.0.4', '0.0.5'];
const swapGas = 300_000;

function swapWord(value: bigint | string) { return BigInt(value).toString(16).padStart(64, '0'); }

function canonicalTreasurySwap(sdk: typeof import('@hiero-ledger/sdk'),
  request: NonNullable<ReturnType<typeof parseTreasuryRequest>>, intent: PreparedTreasuryWalletSwap) {
  const calldata = '7ff36ab5' + [
    intent.minimumOutUsdcAtomic, 0x80n, request.recipient, BigInt(intent.routerDeadlineUnixS), 2n,
    ...route.token_path.map(id => id.split('.')[2]),
  ].map(swapWord).join('');
  const tx = new sdk.ContractExecuteTransaction()
    .setContractId(sdk.ContractId.fromString(route.router))
    .setGas(swapGas)
    .setPayableAmount(sdk.Hbar.fromTinybars(request.amountTinybar))
    .setFunctionParameters(Buffer.from(calldata, 'hex'))
    .setMaxTransactionFee(sdk.Hbar.fromTinybars(request.maxFeeTinybar))
    .setTransactionId(sdk.TransactionId.withValidStart(sdk.AccountId.fromString(request.accountId),
      sdk.Timestamp.fromDate(new Date(intent.validStartMs))))
    .setTransactionMemo('NograOS treasury ' + request.nonce.slice(0, 16))
    .setNodeAccountIds(swapNodes.map(id => sdk.AccountId.fromString(id)))
    .freeze();
  if (!Buffer.from(tx.toBytes()).equals(intent.unsignedBytes)) {
    throw new WalletError('The transaction bytes differ from the approved SaucerSwap action.');
  }
  return tx;
}

function local(publicKey: string, authenticated: boolean): LocalWallet {
  return Object.freeze({ state: 'local_unfunded', publicKey, keyType: 'ECDSA_SECP256K1', accountId: null, authenticated });
}

export function createOwnerWallet(destination: string, deps: WalletDependencies) {
  const path = resolve(destination);
  const sessions = new WeakMap<UnlockedWallet, { hash: string; expiresAtMs: number }>();
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const cost = deps.kdfCost ?? DEFAULT_COST;
  if (!Number.isSafeInteger(cost) || cost < MIN_COST || cost > MAX_COST || (cost & (cost - 1)) !== 0) {
    throw new RangeError('KDF cost must be a power of two within bounds.');
  }

  async function saveLocalSecret(secret: Uint8Array, publicKey: string, passphrase: Uint8Array, context: OwnerContext) {
    const header: Header = {
      format: FORMAT, version: VERSION, kdf: 'scrypt', n: cost, r: SCRYPT_R, p: SCRYPT_P,
      salt: randomBytes(32).toString('base64url'), nonce: randomBytes(12).toString('base64url'),
      public_key: publicKey, created_at: new Date(deps.now()).toISOString(),
    };
    const key = await deriveKey(passphrase, Buffer.from(header.salt, 'base64url'), cost);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(header.nonce, 'base64url'), { authTagLength: 16 });
      cipher.setAAD(aad(header));
      const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
      const file = { ...header, tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') };
      checkContext(context, deps);
      await writeOwnerFileAtomic(path, Buffer.from(JSON.stringify(file)), context.ownerUid);
    } finally { key.fill(0); }
  }

  async function readPublic(context: OwnerContext): Promise<LocalWallet> {
    checkContext(context, deps);
    const record = parseKeystore(await readOwnerFile(path, context.ownerUid));
    checkContext(context, deps);
    return local(record.public_key, false);
  }

  return Object.freeze({
    async generateLocal(passphrase: Uint8Array, context: OwnerContext): Promise<LocalWallet> {
      checkContext(context, deps);
      checkPassphrase(passphrase);
      const generator = createECDH('secp256k1');
      const publicKey = generator.generateKeys('hex', 'compressed');
      const raw = generator.getPrivateKey();
      const secret = Buffer.alloc(32);
      raw.copy(secret, secret.length - raw.length);
      try {
        await saveLocalSecret(secret, publicKey, passphrase, context);
      } finally {
        raw.fill(0);
        secret.fill(0);
      }
      return local(publicKey, true);
    },

    async attachHederaEcdsa(accountId: string, secret: Uint8Array, passphrase: Uint8Array,
      context: OwnerContext): Promise<AccountVerification> {
      checkContext(context, deps);
      checkPassphrase(passphrase);
      if (!isCanonicalAccountId(accountId) || !(secret instanceof Uint8Array) || secret.length !== 32) {
        throw new WalletError('Hedera account or key format is invalid.');
      }
      const raw = Buffer.from(secret);
      try {
        const point = createECDH('secp256k1');
        try { point.setPrivateKey(raw); } catch { throw new WalletError('Hedera ECDSA key is invalid.'); }
        const publicKey = point.getPublicKey('hex', 'compressed');
        const resolved = await Promise.resolve().then(() => deps.resolver(accountId, 'hedera:mainnet')).catch(() => null);
        checkContext(context, deps);
        if (!resolved) return Object.freeze({ state: 'account_unavailable', accountId });
        if (resolved.asymmetricKeyType !== 'ec' || !resolved.equals(compressedKeyObject(publicKey))) {
          return Object.freeze({ state: 'account_mismatch', accountId });
        }
        await saveLocalSecret(raw, publicKey, passphrase, context);
        return Object.freeze({
          state: 'registered', publicKey, keyType: 'ECDSA_SECP256K1', accountId, network: 'hedera:mainnet',
        });
      } finally { raw.fill(0); }
    },

    async importEncrypted(sourcePath: string, passphrase: Uint8Array, context: OwnerContext): Promise<LocalWallet> {
      checkContext(context, deps);
      checkPassphrase(passphrase);
      const bytes = await readOwnerFile(resolve(sourcePath), context.ownerUid);
      const record = parseKeystore(bytes);
      await authenticate(record, passphrase);
      checkContext(context, deps);
      await writeOwnerFileAtomic(path, bytes, context.ownerUid);
      return local(record.public_key, true);
    },

    readPublic,

    async unlock(passphrase: Uint8Array, context: OwnerContext): Promise<UnlockedWallet> {
      checkContext(context, deps);
      checkPassphrase(passphrase);
      const bytes = await readOwnerFile(path, context.ownerUid);
      const record = parseKeystore(bytes);
      await authenticate(record, passphrase);
      checkContext(context, deps);
      const expiresAtMs = context.expiresAtMs;
      const session: UnlockedWallet = Object.freeze({
        publicKey: record.public_key,
        isUnlocked() {
          if (deps.now() >= expiresAtMs) sessions.delete(session);
          return sessions.has(session);
        },
        lock() { sessions.delete(session); },
      });
      sessions.set(session, { hash: hash(bytes), expiresAtMs });
      return session;
    },

    // Consume a trusted local owner mandate and independently reconstruct the prepared swap.
    // The approval hash is the nonce and binds the transaction memo to the same decision.
    async signPreparedTreasurySwap(prepared: PreparedTreasuryWalletSwap, policy: SpendPolicy,
      passphrase: Uint8Array, context: OwnerContext): Promise<Uint8Array> {
      checkContext(context, deps);
      checkPassphrase(passphrase);
      const frozenPolicy = createSpendPolicy(policy);
      const request = parseTreasuryRequest(prepared.request);
      if (!request || basename(path) !== 'hedera-' + request.accountId + '.encrypted.json' ||
          !(prepared.unsignedBytes instanceof Uint8Array) || prepared.unsignedBytes.length > 8192 ||
          !positiveTinybar(prepared.minimumOutUsdcAtomic) || !Number.isSafeInteger(prepared.validStartMs) ||
          !Number.isSafeInteger(prepared.routerDeadlineUnixS)) {
        throw new WalletError('Prepared transaction is invalid.');
      }
      const intent = { ...prepared, unsignedBytes: Buffer.from(prepared.unsignedBytes), request };
      const deadlineMs = intent.routerDeadlineUnixS * 1000;
      const checkSpendingWindow = () => {
        checkContext(context, deps);
        const now = deps.now();
        const decision = validateSpend(frozenPolicy, request, now);
        if (!decision.ok || intent.validStartMs > now || now >= intent.validStartMs + 120_000 ||
            now >= deadlineMs || deadlineMs > request.expiresAtMs || deadlineMs > intent.validStartMs + 120_000) {
          throw new WalletError('The Treasury spend is outside its grant or signing window.');
        }
      };
      checkSpendingWindow();
      if (hash(intent.unsignedBytes) !== request.transactionSha256) {
        throw new WalletError('The transaction is outside the approved digest.');
      }
      const record = parseKeystore(await readOwnerFile(path, context.ownerUid));
      // Loading the ledger SDK is deferred to the local signer. Inspection and import need only Node and Viem.
      const sdk = await import('@hiero-ledger/sdk');
      const tx = canonicalTreasurySwap(sdk, request, intent);
      const current = await Promise.resolve().then(() => deps.resolver(request.accountId, 'hedera:mainnet')).catch(() => null);
      if (!current || current.asymmetricKeyType !== 'ec' || !current.equals(compressedKeyObject(record.public_key))) {
        throw new WalletError('The attached account key could not be verified.');
      }
      const secret = await decryptSecret(record, passphrase);
      try {
        checkSpendingWindow();
        const ownerJournal = join(dirname(path), 'treasury-reservations');
        await mkdir(ownerJournal, { mode: 0o700 }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
        const journal = createSpendJournal(ownerJournal, frozenPolicy, { now: deps.now, uid: context.ownerUid });
        const reserved = await journal.reserve(request);
        if (!reserved.ok) throw new WalletError('The Treasury spend was denied by the reservation journal.');
        checkSpendingWindow();
        const signer = sdk.PrivateKey.fromBytesECDSA(secret);
        const signed = await tx.sign(signer);
        if (!signer.publicKey.verifyTransaction(signed)) throw new WalletError('The signed transaction cannot be verified.');
        checkSpendingWindow();
        return signed.toBytes();
      } finally { secret.fill(0); }
    },

    async verifyAccount(accountId: string, context: OwnerContext, session: UnlockedWallet): Promise<AccountVerification> {
      checkContext(context, deps);
      if (!isCanonicalAccountId(accountId)) throw new WalletError('Account ID is not canonical.');
      const authenticated = sessions.get(session);
      if (!authenticated || !session.isUnlocked() || context.expiresAtMs > authenticated.expiresAtMs ||
          hash(await readOwnerFile(path, context.ownerUid)) !== authenticated.hash) {
        throw new WalletError('Authenticate the current keystore before checking the account.');
      }
      const resolved = await Promise.resolve().then(() => deps.resolver(accountId, 'hedera:mainnet')).catch(() => null);
      checkContext(context, deps);
      if (!session.isUnlocked() || hash(await readOwnerFile(path, context.ownerUid)) !== authenticated.hash) {
        throw new WalletError('Authenticate the current keystore before checking the account.');
      }
      if (!resolved) return Object.freeze({ state: 'account_unavailable', accountId });
      if (resolved.asymmetricKeyType !== 'ec' || !resolved.equals(compressedKeyObject(session.publicKey))) {
        return Object.freeze({ state: 'account_mismatch', accountId });
      }
      return Object.freeze({
        state: 'registered', publicKey: session.publicKey, keyType: 'ECDSA_SECP256K1',
        accountId, network: 'hedera:mainnet',
      });
    },
  });
}
