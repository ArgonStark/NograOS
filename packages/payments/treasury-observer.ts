import { isCanonicalAccountId } from './account-key.ts';
import { fields, readJsonFields } from './json-response.ts';
import { mainnetMirror } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';
import { blockTimeNs, route } from './treasury-decision.ts';
import type { Observation, ProviderFailure } from './treasury-decision.ts';
import { readMainnetTreasuryQuotes } from './treasury-mirror.ts';
import { readV2Quotes } from './treasury-venues.ts';
import type { V2Observation } from './treasury-venues.ts';
import { positiveTinybar } from './tinybar.ts';

// Bonzo Lend Mainnet, from https://docs.bonzo.finance/hub/developer/bonzo-lend/lend-contracts
export const bonzo = {
  protocol: 'bonzo-lend',
  data_provider: '0.0.7308483',
  data_provider_evm: '0x78fedc4d7010e409a0c0c7af964cc517d3dcde18',
  lending_pool: '0.0.7308459',
  gateway: '0.0.7308485',
  reserve: route.token_path[0],
} as const;

export type AccountState = {
  account: string;
  evm_address: string;
  hbar_tinybar: string;
  balance_timestamp: string;
  usdc_associated: boolean;
  usdc_atomic: string;
  usdc_frozen: boolean;
  auto_association_slots: number;
};

export type BonzoReserve = { reserve: string; active: boolean; frozen: boolean; block_number: number };

export type Need = { target_usdc_atomic: string; deficit_usdc_atomic: string; amount_in_tinybar: string | null };

export type TreasuryObservation = {
  quotes: Observation[] | ProviderFailure;
  account: AccountState | ProviderFailure;
  bonzo: BonzoReserve | ProviderFailure;
  v2?: V2Observation | ProviderFailure;
  need?: Need | null;
  gas_price_tinybar?: number | null;
};

export type ObserveOptions = { targetUsdcAtomic?: string; slippageBps?: number; v2?: boolean;
  quoteTargetSize?: boolean; maxNetworkFeeTinybar?: string };

// HBAR that V1 needs to deliver `outNeeded` USDC (getAmountsIn), rounded up to a whole HBAR.
export function hbarForUsdc(outNeeded: bigint, reserveHbar: bigint, reserveUsdc: bigint) {
  if (outNeeded <= 0n || outNeeded >= reserveUsdc) return null;
  const exact = reserveHbar * outNeeded * 10_000n / ((reserveUsdc - outNeeded) * BigInt(10_000 - route.swap_fee_bps)) + 1n;
  const size = (exact + 99_999_999n) / 100_000_000n * 100_000_000n;
  return positiveTinybar(size.toString()) ? size : null;
}

// Current network gas price for contract calls, in tinybar per gas; null when Mirror does not say.
export async function readGasPrice(read: MirrorNodeReader = fetch, timeoutMs = 8_000) {
  try {
    const response = await read(new Request(mainnetMirror + '/api/v1/network/fees', { method: 'GET',
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }));
    const rows = (await readJsonFields(response, 16 * 1024))?.get('fees');
    for (const row of rows?.type === 'array' ? rows.children ?? [] : []) {
      const entry = fields(row);
      const gas = entry?.get('gas')?.value;
      if (entry?.get('transaction_type')?.value === 'ContractCall' && Number.isSafeInteger(gas) && gas > 0 && gas < 1e6) {
        return gas as number;
      }
    }
  } catch {}
  return null;
}

class InvalidMirrorResponse extends Error {}

const entityNumber = (id: string) => BigInt(id.split('.')[2]);

function mirrorJson(read: MirrorNodeReader, signal: AbortSignal, maxBytes: number) {
  return async (path: string, payload?: object) => {
    const url = mainnetMirror + path;
    const response = await read(new Request(url, {
      method: payload ? 'POST' : 'GET',
      headers: payload ? { 'Content-Type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      credentials: 'omit',
      redirect: 'error',
      signal,
    }));
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Public Mirror request failed.');
    }
    const result = await readJsonFields(response, maxBytes);
    if (!result) throw new InvalidMirrorResponse();
    return result;
  };
}

async function guarded<T>(work: (json: ReturnType<typeof mirrorJson>) => Promise<T>, read: MirrorNodeReader,
  timeoutMs: number, maxBytes: number): Promise<T | ProviderFailure> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<ProviderFailure>(resolve => {
    timer = setTimeout(() => {
      resolve('provider_timeout');
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(mirrorJson(read, controller.signal, maxBytes)), timeout]);
  } catch (error) {
    return error instanceof InvalidMirrorResponse ? 'provider_inconsistent' : 'provider_unavailable';
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}

// The account and its USDC relationship are read at the latest Mirror state, after the quote block.
export function readTreasuryAccount(account: string, read: MirrorNodeReader = fetch, timeoutMs = 8_000) {
  if (!isCanonicalAccountId(account) || !account.startsWith('0.0.')) {
    return Promise.resolve<ProviderFailure>('provider_inconsistent');
  }
  return guarded(async json => {
    const [state, tokens] = await Promise.all([
      json(`/api/v1/accounts/${account}?transactions=false&limit=1`),
      json(`/api/v1/accounts/${account}/tokens?token.id=${route.output_asset}&limit=1`),
    ]);
    const balanceFields = fields(state.get('balance'));
    const hbar = balanceFields?.get('balance');
    const timestamp = balanceFields?.get('timestamp')?.value;
    const evm = state.get('evm_address')?.value;
    const slots = state.get('max_automatic_token_associations')?.value;
    if (state.get('account')?.value !== account || state.get('deleted')?.value !== false ||
        hbar?.type !== 'number' || !Number.isSafeInteger(hbar.value) || hbar.value < 0 ||
        blockTimeNs(timestamp) === null || typeof evm !== 'string' || !/^0x[0-9a-f]{40}$/.test(evm) ||
        !Number.isSafeInteger(slots) || slots < -1) throw new InvalidMirrorResponse();

    const rows = tokens.get('tokens');
    if (rows?.type !== 'array' || (rows.children?.length ?? 0) > 1) throw new InvalidMirrorResponse();
    const row = rows.children?.[0];
    const usdc = row ? fields(row) : null;
    const usdcBalance = usdc?.get('balance')?.value;
    if (row && (!usdc || usdc.get('token_id')?.value !== route.output_asset ||
        !Number.isSafeInteger(usdcBalance) || usdcBalance < 0)) throw new InvalidMirrorResponse();
    return {
      account,
      evm_address: evm,
      hbar_tinybar: String(hbar.value),
      balance_timestamp: timestamp,
      usdc_associated: usdc !== null,
      usdc_atomic: usdc ? String(usdcBalance) : '0',
      usdc_frozen: usdc?.get('freeze_status')?.value === 'FROZEN',
      auto_association_slots: slots,
    } satisfies AccountState;
  }, read, timeoutMs, 64 * 1024);
}

// getReserveConfigurationData(asset) returns ten words; words 8 and 9 are isActive and isFrozen.
export function readBonzoReserve(blockNumber: number, read: MirrorNodeReader = fetch, timeoutMs = 8_000) {
  return guarded(async json => {
    const data = '0x3e150141' + entityNumber(bonzo.reserve).toString(16).padStart(64, '0');
    const response = await json('/api/v1/contracts/call',
      { to: bonzo.data_provider_evm, data, block: '0x' + blockNumber.toString(16), estimate: false });
    const result = response.get('result')?.value;
    if (typeof result !== 'string' || !/^0x[0-9a-f]{640}$/i.test(result)) throw new InvalidMirrorResponse();
    const word = (index: number) => BigInt('0x' + result.slice(2 + index * 64, 2 + (index + 1) * 64));
    const [active, frozen] = [word(8), word(9)];
    if (active > 1n || frozen > 1n) throw new InvalidMirrorResponse();
    return { reserve: bonzo.reserve, active: active === 1n, frozen: frozen === 1n, block_number: blockNumber };
  }, read, timeoutMs, 16 * 1024);
}

export async function observeTreasury(
  account: string, amounts: readonly string[], blockNumber?: number,
  read: MirrorNodeReader = fetch, timeoutMs = 8_000, options: ObserveOptions = {},
): Promise<TreasuryObservation> {
  const [first, state] = await Promise.all([
    readMainnetTreasuryQuotes(amounts, blockNumber, read, timeoutMs),
    readTreasuryAccount(account, read, timeoutMs),
  ]);
  let quotes = first;
  let need: Need | null = null;
  // With a USDC target the agent sizes the shortfall itself and quotes that size at the same block.
  if (options.targetUsdcAtomic !== undefined && typeof quotes !== 'string' && typeof state !== 'string') {
    const deficit = BigInt(options.targetUsdcAtomic) - BigInt(state.usdc_atomic);
    const slippage = BigInt(options.slippageBps ?? 0);
    const size = deficit > 0n ? hbarForUsdc((deficit * 10_000n + 9_999n - slippage) / (10_000n - slippage),
      BigInt(quotes[0].whbar_reserve_tinybar), BigInt(quotes[0].usdc_reserve_atomic)) : null;
    need = { target_usdc_atomic: options.targetUsdcAtomic, deficit_usdc_atomic: deficit.toString(),
      amount_in_tinybar: size?.toString() ?? null };
    if (options.quoteTargetSize !== false && size !== null && !amounts.includes(size.toString()) && amounts.length < 4) {
      quotes = await readMainnetTreasuryQuotes([...amounts, size.toString()], quotes[0].block_number, read, timeoutMs);
    }
  }
  const block = typeof quotes === 'string' ? undefined : quotes[0];
  const sizes = typeof quotes === 'string' ? [] : quotes.map(quote => quote.quoted_in_tinybar);
  const [reserve, v2Quotes, gasPrice] = await Promise.all([
    block === undefined ? Promise.resolve<ProviderFailure>(quotes as ProviderFailure)
      : readBonzoReserve(block.block_number, read, timeoutMs),
    options.v2 === false ? Promise.resolve(undefined)
      : block === undefined || typeof state === 'string' ? Promise.resolve<ProviderFailure>('provider_unavailable')
      : readV2Quotes(sizes, state.evm_address, block.block_number, Number(block.block_timestamp.split('.')[0]),
        BigInt(state.hbar_tinybar) - BigInt(options.maxNetworkFeeTinybar ?? '0'), read, timeoutMs),
    readGasPrice(read, timeoutMs),
  ]);
  return { quotes, account: state, bonzo: reserve, v2: v2Quotes, need, gas_price_tinybar: gasPrice };
}
