import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { fields, readJsonObject } from '../packages/payments/json-response.ts';
import { createMarketServer } from './market-http.ts';

const port = 18987;
const origin = 'http://127.0.0.1:' + port;
const path = '/worker/testnet-json/next';
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
type Result = {
  version: 1;
  service_id: 'json-normalize';
  valid: boolean;
  canonical_json?: string;
  canonical_sha256?: string;
};
type Job = {
  lease: string;
  document: string;
  input_sha256: string;
  claimed: boolean;
  finish: (result: Result) => void;
};

export function leaderJsonChannel(token: string) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token)) throw new Error('Invalid private Testnet worker credential.');
  const credential = Buffer.from(hash('Bearer ' + token));
  let job: Job | null = null, lastSeen = 0;
  const available = () => Date.now() - lastSeen < 5000 && job === null;
  const execute = async (document: string): Promise<Result> => {
    if (!available()) throw new Error('Leader unavailable.');
    if (Buffer.byteLength(document) > 16384) return { version: 1, service_id: 'json-normalize', valid: false };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        job = null;
        reject(new Error('Leader did not complete the request.'));
      }, 6500);
      job = {
        lease: randomBytes(32).toString('hex'),
        document,
        input_sha256: hash(document),
        claimed: false,
        finish: (result) => {
          clearTimeout(timer);
          job = null;
          resolve(result);
        },
      };
    });
  };
  const handle = async (request: Request) => {
    if (request.url !== origin + path || request.method !== 'POST' || !request.body) {
      return new Response(null, { status: 404 });
    }
    if (!timingSafeEqual(credential, Buffer.from(hash(request.headers.get('authorization') ?? '')))) {
      return new Response(null, { status: 401 });
    }
    const input = await readJsonObject(request.body, 128 * 1024);
    if (!input) return new Response(null, { status: 400 });
    if (input.size === 0) {
      lastSeen = Date.now();
      if (!job || job.claimed) return new Response(null, { status: 204 });
      job.claimed = true;
      return Response.json({
        version: 1,
        service_id: 'json-normalize',
        network: 'hedera:testnet',
        lease: job.lease,
        input_sha256: job.input_sha256,
        document: job.document,
      });
    }
    if (
      !job?.claimed || input.size !== 3 || input.get('lease')?.value !== job.lease ||
      input.get('input_sha256')?.value !== job.input_sha256
    ) return new Response(null, { status: 409 });
    const result = fields(input.get('result'));
    if (result?.get('version')?.value !== 1 || result.get('service_id')?.value !== 'json-normalize') {
      return new Response(null, { status: 400 });
    }
    const valid = result.get('valid')?.value;
    if (valid === false && result.size === 4 && typeof result.get('error')?.value === 'string') {
      job.finish({ version: 1, service_id: 'json-normalize', valid: false });
    } else {
      const canonical = result.get('canonical_json')?.value, digest = result.get('canonical_sha256')?.value;
      if (
        valid !== true || result.size !== 5 || typeof canonical !== 'string' || Buffer.byteLength(canonical) > 16384 ||
        !canonical.isWellFormed() || hash(canonical) !== digest
      ) return new Response(null, { status: 400 });
      job.finish({
        version: 1,
        service_id: 'json-normalize',
        valid: true,
        canonical_json: canonical,
        canonical_sha256: digest,
      });
    }
    return Response.json({ accepted: true });
  };
  return {
    available,
    execute,
    handle,
    listen: () => createMarketServer({ origin }, handle, path, true).listen(port, '127.0.0.1'),
  };
}
