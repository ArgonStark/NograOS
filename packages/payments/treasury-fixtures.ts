// Synthetic Mirror Node responses for tests. Every account, block and amount here is a fixture,
// not an observed Mainnet record.
import { route } from './treasury-decision.ts';

export const fixtureNow = 1_800_000_005_000;
export const fixtureAccount = '0.0.900001';
export const fixtureEvm = '0x00000000000000000000000000000000000dbba1';
export const fixtureBlock = {
  number: 125, hash: '0x' + 'ab'.repeat(48), timestamp: { to: '1800000000.123456789' },
};
export const fixtureReserves = { whbar: '100000000000000', usdc: '100000000000' };
// Constant-product outputs of the fixture pool after the 30 bps fee.
export const fixtureQuotes: Record<string, string> = {
  '5000000000': '4984751',
  '10000000000': '9969006',
  '11100000000': '11065475',
  '20000000000': '19936024',
};

// V2 outputs for the same sizes: worse than V1 at 5 and 10 HBAR, better at 20 HBAR.
export const fixtureV2Quotes: Record<string, string> = {
  '5000000000': '4983000',
  '10000000000': '9968000',
  '20000000000': '19940000',
};

export const word = (value: string | number | bigint) => BigInt(value).toString(16).padStart(64, '0');
export const words = (...values: (string | number | bigint)[]) => values.map(word).join('');

export type MirrorFixture = {
  hbar?: number; usdc?: number | null; slots?: number; frozenReserve?: boolean; deleted?: boolean;
  key?: { _type: string; key: string };
  v2?: Record<string, string> | 'fail';
  gasPrice?: number;
  v1?: Record<string, string>;
  status?: (path: string) => number | undefined;
};

export function fixtureMirror(options: MirrorFixture = {}) {
  const { hbar = 30_000_000_000, usdc = 0, slots = 0, frozenReserve = false, deleted = false } = options;
  const hits: string[] = [];
  const read = async (request: Request) => {
    const url = new URL(request.url);
    const path = url.pathname + url.search;
    hits.push(request.method + ' ' + path);
    const status = options.status?.(path);
    if (status) return Response.json({ _status: { messages: [{ message: 'fixture failure' }] } }, { status });
    if (path === '/api/v1/blocks?limit=1&order=desc') return Response.json({ blocks: [fixtureBlock] });
    if (path === `/api/v1/blocks/${fixtureBlock.number}`) return Response.json(fixtureBlock);
    if (path === '/api/v1/network/fees' && options.gasPrice) {
      return Response.json({ fees: [{ gas: options.gasPrice, transaction_type: 'ContractCall' }] });
    }
    if (url.pathname === `/api/v1/accounts/${fixtureAccount}`) {
      return Response.json({
        account: fixtureAccount, deleted, evm_address: fixtureEvm, max_automatic_token_associations: slots,
        key: options.key ?? null,
        balance: { balance: hbar, timestamp: '1800000001.000000000', tokens: [] },
      });
    }
    if (url.pathname === `/api/v1/accounts/${fixtureAccount}/tokens`) {
      return Response.json({ tokens: usdc === null ? [] : [{
        token_id: route.output_asset, balance: usdc, freeze_status: 'UNFROZEN', kyc_status: 'NOT_APPLICABLE',
      }], links: { next: null } });
    }
    if (path !== '/api/v1/contracts/call' || request.method !== 'POST') return new Response('not found', { status: 404 });
    const { data, value } = await request.json();
    const selector = data.slice(0, 10);
    // V2 slot0 with sqrtPriceX96 = sqrt(1000) × 2^96: the same mid price as the fixture V1 pool.
    if (selector === '0x3850c7bd') return Response.json({ result: '0x' + words(2505414483750479311864138015696n, 0, 0, 0, 0, 1500, 1) });
    if (selector === '0x1698ee82' || selector === '0xac9650d8') {
      if (options.v2 === 'fail') return Response.json({ _status: { messages: [{ message: 'Too Many Requests' }] } }, { status: 429 });
      if (selector === '0x1698ee82') return Response.json({ result: '0x' + words('0xc5b707348da504e9be1bd4e21525459830e7b11d') });
      const out = (options.v2 ?? fixtureV2Quotes)[String(value)];
      return Response.json({ result: '0x' + words(0x20, 2, 0x40, 0x80, 0x20, out, 0) });
    }
    const result = {
      '0xe6a43905': words(route.pool),
      '0x0dfe1681': words(456858),
      '0xd21220a7': words(1456986),
      '0x0902f1ac': words(fixtureReserves.usdc, fixtureReserves.whbar, 123),
      '0x3e150141': words(8, 6272, 6798, 10198, 1168, 1, 1, 0, 1, frozenReserve ? 1 : 0),
    }[selector as string];
    if (result) return Response.json({ result: '0x' + result });
    if (selector === '0xd06ca61f') {
      const amount = BigInt('0x' + data.slice(10, 74)).toString();
      return Response.json({ result: '0x' + words(32, 2, amount, (options.v1 ?? fixtureQuotes)[amount]) });
    }
    return new Response('not found', { status: 404 });
  };
  return { read, hits };
}

export const fixturePolicy = {
  amount_in_tinybar: '10000000000',
  max_total_debit_tinybar: '15100000000',
  max_network_fee_tinybar: '100000000',
  available_tinybar: null,
  reserve_floor_tinybar: '5000000000',
  min_whbar_reserve_tinybar: '10000000000000',
  min_usdc_reserve_atomic: '10000000000',
  min_net_usdc_atomic: '4900000',
  max_price_impact_bps: 50,
  max_slippage_bps: 50,
  max_quote_age_seconds: 30,
  intent_ttl_seconds: 20,
  recipient: null,
};
