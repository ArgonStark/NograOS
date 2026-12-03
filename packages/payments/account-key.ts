import { createPublicKey } from 'node:crypto';
import { parseTree } from 'jsonc-parser';
import type { Node, ParseError } from 'jsonc-parser';
import { mainnetMirror } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';
import type { AccountKeyResolver } from './signed-body.ts';

const maxAccountComponent = 9_223_372_036_854_775_807n;
const maxResponseBytes = 256 * 1024;

function isCanonicalAccountId(id: string) {
  const match = /^(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,18})\.([1-9]\d{0,18})$/.exec(id);
  return match?.[0] === id && match.slice(1).every(part => BigInt(part) <= maxAccountComponent);
}

function fields(node?: Node) {
  if (node?.type !== 'object') return null;
  const result = new Map<string, Node>();
  for (const property of node.children ?? []) {
    const [name, value] = property.children ?? [];
    if (!name || !value || result.has(name.value)) return null;
    result.set(name.value, value);
  }
  return result;
}

async function parseAccount(response: Response, accountId: string) {
  if (response.status !== 200 || response.redirected || !response.body ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) return null;

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      json += decoder.decode(value, { stream: true });
    }
    json += decoder.decode();
  } finally {
    reader.releaseLock();
  }

  const errors: ParseError[] = [];
  const root = parseTree(json, errors, { disallowComments: true });
  if (errors.length) return null;
  const account = fields(root);
  if (!account || account.get('account')?.value !== accountId ||
      account.get('deleted')?.value !== false) return null;

  const key = fields(account.get('key'));
  const hex = key?.get('key')?.value;
  if (key?.size !== 2 || key.get('_type')?.value !== 'ED25519' ||
      typeof hex !== 'string' || hex.length !== 64 || !/^[0-9a-f]{64}$/i.test(hex)) return null;

  return createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(hex, 'hex').toString('base64url') },
  });
}

export function createMainnetAccountKeyResolver(
  fetchAccount: MirrorNodeReader, timeoutMs = 5_000,
): AccountKeyResolver {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new RangeError('Account key timeout must be between 1 and 30000 ms');
  }
  return async (accountId, network) => {
    if (network !== 'hedera:mainnet' || !isCanonicalAccountId(accountId)) return null;
    const controller = new AbortController();
    const url = `${mainnetMirror}/api/v1/accounts/${accountId}?transactions=false`;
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
