import type { Facilitator } from './adapter.ts';
import { amntFeePayer, amntOrigin } from './facilitator-discovery.ts';
import { readJsonFields } from './json-response.ts';
import { createSignedBodyVerifier, type AccountKeyResolver } from './signed-body.ts';

export function createBlocky402Facilitator(
  resolveKey: AccountKeyResolver,
  send: (request: Request) => Promise<Response>,
  timeoutMs = 5_000,
): Facilitator {
  const credential = process.env.BLOCKY402_API_KEY;
  if (!credential || credential.length !== 69 || !/^b402_[a-f0-9]{64}$/i.test(credential)) {
    throw new Error('BLOCKY402_API_KEY must contain a Blocky402 mainnet API key');
  }
  return hostedFacilitator('Blocky402', resolveKey, send, timeoutMs, credential);
}

export function createAmntFacilitator(
  resolveKey: AccountKeyResolver,
  send: (request: Request) => Promise<Response>,
  timeoutMs = 5_000,
): Facilitator {
  return hostedFacilitator('AMNT', resolveKey, send, timeoutMs);
}

function hostedFacilitator(
  provider: 'Blocky402' | 'AMNT', resolveKey: AccountKeyResolver,
  send: (request: Request) => Promise<Response>, timeoutMs: number, blockyCredential?: string,
): Facilitator {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new RangeError(`${provider} timeout must be between 1 and 30000 ms`);
  }
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' });
  if (blockyCredential !== undefined) headers.set('X-Api-Key', blockyCredential);
  const origin = provider === 'Blocky402' ? 'https://api.blocky402.com' : amntOrigin;

  async function post(operation: 'verify' | 'settle', body: string) {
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
        // A streamed request has no replayable body source for Fetch-level retries.
        const init = {
          method: 'POST', headers, body: new Blob([body]).stream(), duplex: 'half',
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

  const verifiedRequests = new WeakMap<object, { body: string; transactionId: string; payer: unknown }>();
  return {
    async verify(payment, requirements) {
      verifiedRequests.delete(payment);
      if (provider === 'AMNT' && requirements.extra.feePayer !== amntFeePayer) return null;
      let body = '';
      let payer: unknown;
      const verify = createSignedBodyVerifier(resolveKey, async json => {
        body = json;
        const result = await post('verify', json);
        payer = result.get('payer')?.value;
        return { isValid: result.get('isValid')?.value, payer };
      });
      const proof = await verify(payment, requirements);
      if (proof) verifiedRequests.set(payment, { body, transactionId: proof.transactionId, payer });
      return proof;
    },
    async settle(payment) {
      const verified = verifiedRequests.get(payment);
      if (!verified) throw new Error(`Missing verified ${provider} request`);
      // Consume before awaiting the single POST. The adapter owns the durable
      // claim and reconciles ambiguous outcomes by this same transaction ID.
      verifiedRequests.delete(payment);
      const result = await post('settle', verified.body);
      const checkPayer = provider === 'AMNT' || result.has('payer');
      if ((checkPayer && result.get('payer')?.value !== verified.payer) ||
          result.get('success')?.value !== true || result.get('network')?.value !== 'hedera:mainnet' ||
          result.get('transaction')?.value !== verified.transactionId) {
        throw new Error(`${provider} settlement unconfirmed`);
      }
      return { success: true, network: 'hedera:mainnet', transaction: verified.transactionId };
    },
  };
}
