import { fields, readJsonFields } from './json-response.ts';

export const rhizoModel = 'nvidia/nemotron-3.5-bolt';
const catalogUrl = 'https://api.rhizo.reza.dev/v1/models';
const decimal = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/;

export async function readRhizoCatalog(read: (request: Request) => Promise<Response> = fetch, timeoutMs = 5000) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const query = async () => {
    const response = await read(new Request(catalogUrl, { method: 'GET', redirect: 'error',
      credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' }, signal: controller.signal }));
    if (response.url && response.url !== catalogUrl) return null;
    const root = await readJsonFields(response, 256 * 1024);
    const models = root?.get('data');
    if (root?.get('object')?.value !== 'list' || models?.type !== 'array') return null;
    const rows = (models.children ?? []).map(fields);
    if (rows.some(row => !row)) return null;
    const matched = rows.filter(row => row?.get('id')?.value === rhizoModel);
    if (matched.length !== 1) return null;
    const rhizo = fields(matched[0]!.get('rhizo'));
    const mainnet = fields(rhizo?.get('request_by_network'))?.get('mainnet')?.value;
    const margin = rhizo?.get('hbar_margin')?.value;
    const has = (key: string, value: string) => rhizo?.get(key)?.type === 'array' &&
      !!rhizo.get(key)?.children?.some(node => node.type === 'string' && node.value === value);
    if (rhizo?.get('kind')?.value !== 'chat' || !has('networks', 'mainnet') || !has('payment_assets', 'HBAR') ||
        typeof mainnet !== 'string' || !decimal.test(mainnet) || typeof margin !== 'string' || !decimal.test(margin)) return null;
    const input = fields(matched[0]!.get('architecture'))?.get('input_modalities');
    if (input?.type !== 'array' || !input.children?.some(node => node.value === 'text')) return null;
    return { advertised_usd_per_request: mainnet, advertised_hbar_markup: margin };
  };

  try {
    const price = await Promise.race([query(), new Promise<null>(resolve => {
      timer = setTimeout(() => { resolve(null); controller.abort(); }, timeoutMs);
    })]);
    return { scope: 'public_catalog', provider: 'rhizo', model: rhizoModel, source: catalogUrl,
      status: price ? 'advertised' : 'unavailable', price, amount_atomic: null, downstream_use: 'unconfirmed' };
  } catch {
    return { scope: 'public_catalog', provider: 'rhizo', model: rhizoModel, source: catalogUrl,
      status: 'unavailable', price: null, amount_atomic: null, downstream_use: 'unconfirmed' };
  } finally { clearTimeout(timer); controller.abort(); }
}
