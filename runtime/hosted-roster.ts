import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fields, readJsonFields } from '../packages/payments/json-response.ts';
import { type MirrorNodeReader } from '../packages/payments/mirror.ts';

export const legacyAlias = 'openrouter-haiku45';
export const legacyModel = 'anthropic/claude-haiku-4.5';
export const canonicalModel = (model: string) => model === legacyAlias ? legacyModel : model;
export type Supply = {
  model: string;
  provider: string;
  provider_name: string;
  amount_atomic: string;
  reserve_microusd: number;
  input_usd_per_million: string;
  output_usd_per_million: string;
  max_prompt_bytes: number;
  max_output_tokens: number;
  context_tokens: number;
  policy_json: string;
  policy_sha256: string;
};

export function readRoster(args: string[]): Supply[] {
  const script = fileURLToPath(new URL('../workers/local/admission_policy.py', import.meta.url));
  return JSON.parse(execFileSync('python3', ['-I', '-B', script, ...args], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
    timeout: 6500,
    maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

// Compare exact decimal metadata without a floating-point tolerance near the operator's ceiling.
function decimal(value: string, shift = 0) {
  const match = /^(\d{1,20})(?:\.(\d{1,24}))?(?:[eE]([+-]?\d{1,2}))?$/.exec(value);
  if (!match) return null;
  const fraction = match[2] ?? '';
  return { coefficient: BigInt(match[1] + fraction), exponent: Number(match[3] ?? 0) - fraction.length + shift };
}
function atMost(raw: string, ceiling: string, ceilingShift = 0) {
  const a = decimal(raw), b = decimal(ceiling, ceilingShift);
  if (!a || !b) return false;
  const common = Math.min(a.exponent, b.exponent);
  return a.coefficient * 10n ** BigInt(a.exponent - common) <= b.coefficient * 10n ** BigInt(b.exponent - common);
}

export async function inspectSupply(key: string, supply: Supply[], budget: bigint, read: MirrorNodeReader = fetch) {
  async function metadata(path: string, authenticated = false) {
    const url = 'https://openrouter.ai' + path;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (authenticated) headers.authorization = 'Bearer ' + key;
    const response = await read(
      new Request(url, { headers, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(6000) }),
    );
    if (response.url && response.url !== url) throw new Error('Supplier origin mismatch');
    return fields((await readJsonFields(response, 512 * 1024))?.get('data'));
  }
  const account = await metadata('/api/v1/key', true);
  const remaining = account?.get('limit_remaining');
  if (
    account?.get('is_free_tier')?.value !== false || account.get('is_management_key')?.value !== false ||
    remaining?.type !== 'number' || !atMost(budget.toString(), String(remaining.value), 6)
  ) {
    throw new Error('Supplier budget unavailable');
  }
  const ready = new Set<string>();
  // Bound simultaneous metadata requests even for a fully populated operator roster.
  for (let i = 0; i < supply.length; i += 8) {
    await Promise.all(
      supply.slice(i, i + 8).map(async (p) => {
        try {
          const route = await metadata(
            '/api/v1/models/' + p.model.split('/').map(encodeURIComponent).join('/') + '/endpoints',
          );
          const options = route?.get('endpoints')?.children?.map(fields).filter((endpoint) => {
            const price = fields(endpoint?.get('pricing'));
            const capped = (key: string, cap: string) => {
              const raw = price?.get(key)?.value;
              return typeof raw === 'string' && atMost(raw, cap, -6);
            };
            return endpoint?.get('tag')?.value === p.provider && endpoint.get('status')?.value === 0 &&
              String(endpoint.get('provider_name')?.value ?? '').toLowerCase() === p.provider_name.toLowerCase() &&
              capped('prompt', p.input_usd_per_million) && capped('completion', p.output_usd_per_million) &&
              (price?.get('request') === undefined || capped('request', '0'));
          });
          if (route?.get('id')?.value === p.model && options?.length === 1) ready.add(p.model);
        } catch { /* An unavailable route cannot invalidate unrelated operator-admitted models. */ }
      }),
    );
  }
  return ready;
}
