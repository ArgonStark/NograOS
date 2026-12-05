import { createPublicKey, ECDH } from 'node:crypto';
import { fields, readJsonFields } from './json-response.ts';
import { mainnetMirror, testnetMirror } from './mirror.ts';
import type { HederaPaymentNetwork } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';
import type { AccountKeyResolver } from './signed-body.ts';

const maxAccountComponent = 9_223_372_036_854_775_807n;
const maxResponseBytes = 256 * 1024;

export function isCanonicalAccountId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const match = /^(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,18})\.([1-9]\d{0,18})$/.exec(id);
  return match?.[0] === id && match.slice(1).every(part => BigInt(part) <= maxAccountComponent);
}

async function parseAccount(response: Response, accountId: string) {
  const account = await readJsonFields(response, maxResponseBytes);
  if (!account || account.get('account')?.value !== accountId ||
      account.get('deleted')?.value !== false) return null;

  const key = fields(account.get('key'));
  const hex = key?.get('key')?.value;
  if (key?.size !== 2 || typeof hex !== 'string') return null;
  const type = key.get('_type')?.value;
  if (type === 'ED25519' && hex.length === 64 && /^[0-9a-f]{64}$/i.test(hex)) {
    return createPublicKey({ format: 'jwk', key: {
      kty: 'OKP', crv: 'Ed25519', x: Buffer.from(hex, 'hex').toString('base64url'),
    } });
  }
  if (type !== 'ECDSA_SECP256K1' || hex.length !== 66 || !/^0[23][0-9a-f]{64}$/i.test(hex)) return null;
  // OpenSSL validates the compressed point before exposing its two JWK coordinates.
  const point = ECDH.convertKey(Buffer.from(hex, 'hex'), 'secp256k1', undefined, undefined, 'uncompressed') as Buffer;
  return createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'secp256k1', x: point.subarray(1, 33).toString('base64url'),
    y: point.subarray(33).toString('base64url'),
  } });
}

export function createMainnetAccountKeyResolver(
  fetchAccount: MirrorNodeReader, timeoutMs = 5_000,
): AccountKeyResolver {
  return createAccountKeyResolver('hedera:mainnet', fetchAccount, timeoutMs);
}

export function createTestnetAccountKeyResolver(fetchAccount: MirrorNodeReader, timeoutMs = 5_000): AccountKeyResolver {
  return createAccountKeyResolver('hedera:testnet', fetchAccount, timeoutMs);
}

function createAccountKeyResolver(expectedNetwork: HederaPaymentNetwork, fetchAccount: MirrorNodeReader,
  timeoutMs: number): AccountKeyResolver {
  const origin = expectedNetwork === 'hedera:testnet' ? testnetMirror : mainnetMirror;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new RangeError('Account key timeout must be between 1 and 30000 ms');
  }
  return async (accountId, network) => {
    if (network !== expectedNetwork || !isCanonicalAccountId(accountId)) return null;
    const controller = new AbortController();
    const url = `${origin}/api/v1/accounts/${accountId}?transactions=false`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, timeoutMs);
    });
    try {
      const lookup = (async () => {
        const response = await fetchAccount(new Request(url, {
          method: 'GET', headers: { accept: 'application/json' },
          redirect: 'error', cache: 'no-store', credentials: 'omit',
          signal: controller.signal,
        }));
        if (response.url && response.url !== url) return null;
        return parseAccount(response, accountId);
      })();
      return await Promise.race([lookup, timeout]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}
