import { originalPaymentSignature, type Facilitator, type Requirements } from './adapter.ts';
import { isCanonicalAccountId } from './account-key.ts';
import { amntFeePayer, amntOrigin } from './facilitator-discovery.ts';
import { readJsonFields } from './json-response.ts';
import { privateFacilitatorOrigin, privateFacilitatorToken } from './private-facilitator-config.ts';
import { createSignedBodyVerifier, type AccountKeyResolver } from './signed-body.ts';

export function createBlocky402Facilitator(
  resolveKey: AccountKeyResolver,
  send: (request: Request) => Promise<Response>,
  timeoutMs = 5_000,
): Facilitator {
  return hostedFacilitator('Blocky402', resolveKey, send, timeoutMs, blockyCredential());
}

function blockyCredential() {
  const credential = process.env.BLOCKY402_API_KEY;
  if (!credential || credential.length !== 69 || !/^b402_[a-f0-9]{64}$/i.test(credential)) {
    throw new Error('BLOCKY402_API_KEY must contain a Blocky402 mainnet API key');
  }
  return credential;
}

export function createAmntFacilitator(
  resolveKey: AccountKeyResolver,
  send: (request: Request) => Promise<Response>,
  timeoutMs = 5_000,
): Facilitator {
  return hostedFacilitator('AMNT', resolveKey, send, timeoutMs);
}

export function createHostedVerifyOnly(provider: 'blocky402' | 'amnt', resolveKey: AccountKeyResolver,
                                       send: (request: Request) => Promise<Response>, timeoutMs = 5_000) {
  const endpoint = (provider === 'blocky402' ? 'https://api.blocky402.com' : amntOrigin) + '/verify';
  const sendVerify = (request: Request) => {
    if (request.method !== 'POST' || request.url !== endpoint) throw new Error('Unsupported verifier request');
    return send(request);
  };
  return provider === 'blocky402' ? hostedFacilitator('Blocky402', resolveKey, sendVerify, timeoutMs, blockyCredential()).verifyOnly :
    hostedFacilitator('AMNT', resolveKey, sendVerify, timeoutMs).verifyOnly;
}

export function createPrivateHederaFacilitator(config: { origin: string; token: string; feePayer: string },
                                               resolveKey: AccountKeyResolver,
                                               send: (request: Request) => Promise<Response>, timeoutMs = 5_000) {
  if (!isCanonicalAccountId(config.feePayer)) throw new Error('Invalid private facilitator fee payer');
  return hostedFacilitator('Private Hedera', resolveKey, send, timeoutMs, undefined, {
    origin: privateFacilitatorOrigin(config.origin), token: privateFacilitatorToken(config.token), feePayer: config.feePayer,
  });
}

function hostedFacilitator(
  provider: 'Blocky402' | 'AMNT' | 'Private Hedera', resolveKey: AccountKeyResolver,
  send: (request: Request) => Promise<Response>, timeoutMs: number, blockyCredential?: string,
  local?: { origin: string; token: string; feePayer: string },
): Facilitator {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new RangeError(`${provider} timeout must be between 1 and 30000 ms`);
  }
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' });
  if (blockyCredential !== undefined) headers.set('X-Api-Key', blockyCredential);
  if (local) headers.set('Authorization', 'Bearer ' + local.token);
  const origin = local?.origin ?? (provider === 'Blocky402' ? 'https://api.blocky402.com' : amntOrigin);

  async function post(operation: 'verify' | 'settle', body: string, signature?: string) {
    const url = `${origin}/${operation}`;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Timed out'));
      }, timeoutMs);
    });
    try {
      const read = async () => {
        const requestHeaders = new Headers(headers);
        if (local) {
          if (!signature) throw new Error('Missing original proof');
          requestHeaders.set('Payment-Signature', signature);
        }
        // A streamed request has no replayable body source for Fetch-level retries.
        const init = {
          method: 'POST', headers: requestHeaders, body: new Blob([body]).stream(), duplex: 'half',
          redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
        } as const;
        const response = await send(new Request(url, init));
        if (response.url && response.url !== url) throw new Error('Unexpected origin');
        const result = await readJsonFields(response, 64 * 1024);
        if (!result) throw new Error('Invalid response');
        return result;
      };
      return await Promise.race([read(), deadline]);
    } catch {
      // Upstream errors and response bodies may contain request details.
      throw new Error(`${provider} ${operation} unavailable`);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  const verifiedRequests = new WeakMap<object, { body: string; transactionId: string; payer: unknown; signature?: string }>();
  async function observeVerification(payment: Record<string, unknown>, requirements: Requirements) {
    if (provider === 'AMNT' && requirements.extra.feePayer !== amntFeePayer) return null;
    const signature = local ? originalPaymentSignature(payment) : undefined;
    if (local && (!signature || requirements.extra.feePayer !== local.feePayer)) return null;
    let body = '';
    let payer: unknown;
    let contradictory = false;
    const verify = createSignedBodyVerifier(resolveKey, async json => {
      body = json;
      const result = await post('verify', json, signature);
      payer = result.get('payer')?.value;
      contradictory = ['invalidReason', 'invalidMessage'].some(key => {
        const value = result.get(key)?.value;
        return value !== undefined && value !== null && value !== '';
      });
      return { isValid: result.get('isValid')?.value, payer };
    });
    const proof = await verify(payment, requirements);
    return proof ? { proof, body, payer, contradictory, signature } : null;
  }
  return {
    async verify(payment: Record<string, unknown>, requirements: Requirements) {
      verifiedRequests.delete(payment);
      const observed = await observeVerification(payment, requirements);
      if (!observed || (local && observed.contradictory)) return null;
      const { proof, body, payer, signature } = observed;
      verifiedRequests.set(payment, { body, transactionId: proof.transactionId, payer, signature });
      return proof;
    },
    async verifyOnly(...args: Parameters<Facilitator['verify']>) {
      const observed = await observeVerification(...args);
      return observed && !observed.contradictory && typeof observed.payer === 'string' ?
        { isValid: true as const, payer: observed.payer } : null;
    },
    async settle(payment: Parameters<Facilitator['settle']>[0]) {
      const verified = verifiedRequests.get(payment);
      if (!verified) throw new Error(`Missing verified ${provider} request`);
      // Consume before awaiting the single POST. The adapter owns the durable
      // claim and reconciles ambiguous outcomes by this same transaction ID.
      verifiedRequests.delete(payment);
      const result = await post('settle', verified.body, verified.signature);
      const checkPayer = !!local || provider === 'AMNT' || result.has('payer');
      if ((checkPayer && result.get('payer')?.value !== verified.payer) ||
          result.get('success')?.value !== true || result.get('network')?.value !== 'hedera:mainnet' ||
          result.get('transaction')?.value !== verified.transactionId) {
        throw new Error(`${provider} settlement unconfirmed`);
      }
      return { success: true, network: 'hedera:mainnet', transaction: verified.transactionId };
    },
  };
}
