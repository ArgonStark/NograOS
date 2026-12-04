import type { Facilitator } from './adapter.ts';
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
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new RangeError('Blocky402 timeout must be between 1 and 30000 ms');
  }
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Api-Key': credential };

  async function post(operation: 'verify' | 'settle', body: string) {
    const url = `https://api.blocky402.com/${operation}`;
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
      throw new Error(`Blocky402 ${operation} unavailable`);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  const verifiedRequests = new WeakMap<object, { body: string; transactionId: string }>();
  return {
    async verify(payment, requirements) {
      let body = '';
      const verify = createSignedBodyVerifier(resolveKey, async json => {
        body = json;
        const result = await post('verify', json);
        return { isValid: result.get('isValid')?.value, payer: result.get('payer')?.value };
      });
      const proof = await verify(payment, requirements);
      if (proof) verifiedRequests.set(payment, { body, transactionId: proof.transactionId });
      return proof;
    },
    async settle(payment) {
      const verified = verifiedRequests.get(payment);
      if (!verified) throw new Error('Missing verified Blocky402 request');
      // Consume before awaiting the single POST. The adapter owns the durable
      // claim and reconciles ambiguous outcomes by this same transaction ID.
      verifiedRequests.delete(payment);
      const result = await post('settle', verified.body);
      if (result.get('success')?.value !== true || result.get('network')?.value !== 'hedera:mainnet' ||
          result.get('transaction')?.value !== verified.transactionId) {
        throw new Error('Blocky402 settlement unconfirmed');
      }
      return { success: true, network: 'hedera:mainnet', transaction: verified.transactionId };
    },
  };
}
