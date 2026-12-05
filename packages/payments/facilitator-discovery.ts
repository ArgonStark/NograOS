import { isCanonicalAccountId } from './account-key.ts';
import { fields, readJsonFields } from './json-response.ts';
import { privateFacilitatorOrigin, privateFacilitatorToken } from './private-facilitator-config.ts';

export const amntFeePayer = '0.0.10774954';
export const amntOrigin = 'https://facilitator.amnt.io';
const network = 'hedera:mainnet';

async function inspect(response: Response, expected: string, endpoint: string) {
  if (response.redirected || (response.url && response.url !== endpoint)) return { status: 'invalid_response' };
  if (response.status !== 200) return { status: 'http_error', http_status: response.status };

  const root = await readJsonFields(response, 64 * 1024);
  const kinds = root?.get('kinds');
  if (kinds?.type !== 'array') return { status: 'invalid_response' };

  let advertised: string | undefined;
  for (const entry of kinds.children ?? []) {
    const kind = fields(entry);
    if (kind?.get('x402Version')?.type !== 'number' || kind.get('scheme')?.type !== 'string' ||
        kind.get('network')?.type !== 'string') return { status: 'invalid_response' };
    if (kind.get('x402Version')!.value !== 2 || kind.get('scheme')!.value !== 'exact' ||
        kind.get('network')!.value !== network) continue;
    if (advertised !== undefined) return { status: 'ambiguous_kind' };
    const payer = fields(kind.get('extra'))?.get('feePayer')?.value;
    if (!isCanonicalAccountId(payer)) return { status: 'invalid_response' };
    advertised = payer;
  }
  if (!advertised) return { status: 'kind_missing' };

  const signers = fields(root?.get('signers'));
  const hedera = signers?.get('hedera:*');
  if (!signers || signers.has(network) || signers.has('*') || hedera?.type !== 'array' ||
      hedera.children?.length !== 1 || hedera.children[0].value !== advertised) {
    return { status: 'ambiguous_signers', advertised_fee_payer: advertised };
  }
  return {
    status: advertised === expected ? 'matched' : 'fee_payer_changed',
    expected_fee_payer: expected, advertised_fee_payer: advertised,
  };
}

export async function facilitatorPreflight(
  expected: string, read: (request: Request) => Promise<Response> = fetch, timeoutMs = 5000,
) {
  return discover('https://api.blocky402.com/supported', expected, read, timeoutMs);
}

export function amntPreflight(read: (request: Request) => Promise<Response> = fetch, timeoutMs = 5000) {
  return discover(amntOrigin + '/supported', amntFeePayer, read, timeoutMs);
}

export function privateFacilitatorPreflight(config: { origin: string; token: string; feePayer: string },
                                            read: (request: Request) => Promise<Response> = fetch, timeoutMs = 5000) {
  return discover(privateFacilitatorOrigin(config.origin) + '/supported', config.feePayer, read, timeoutMs,
    privateFacilitatorToken(config.token));
}

async function discover(endpoint: string, expected: string, read: (request: Request) => Promise<Response>, timeoutMs: number,
                        privateToken?: string) {
  if (!isCanonicalAccountId(expected)) return { status: 'invalid_expected_fee_payer' };
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new RangeError('Invalid timeout');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<{ status: string }>(resolve => {
    timer = setTimeout(() => {
      resolve({ status: 'timeout' });
      controller.abort();
    }, timeoutMs);
  });
  try {
    const request = new Request(endpoint, {
      method: 'GET', headers: { accept: 'application/json', ...(privateToken && { authorization: 'Bearer ' + privateToken }) }, redirect: 'error',
      credentials: 'omit', cache: 'no-store', signal: controller.signal,
    });
    const check = read(request).then(response => inspect(response, expected, endpoint));
    return await Promise.race([check, timeout]);
  } catch {
    return { status: 'read_error' };
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}
