import { readJsonFields } from './json-response.ts';
import { mainnetMirror } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';
import { route } from './treasury-decision.ts';
import type { ProviderFailure } from './treasury-decision.ts';

// SaucerSwap V2 (concentrated liquidity) on Mainnet, from https://docs.saucerswap.finance/developers/contracts.
// WHBAR/USDC has one V2 pool, in the 0.15% tier.
export const v2 = {
  protocol: 'saucerswap-v2',
  router: '0.0.3949434',
  router_evm: '0x00000000000000000000000000000000003c437a',
  factory_evm: '0x00000000000000000000000000000000003c3951',
  pool: '0xc5b707348da504e9be1bd4e21525459830e7b11d',
  fee_tier: 1500,
  fee_bps: 15,
} as const;

export const VENUES = {
  'saucerswap-v1': { router: route.router, pool: route.pool, fee_bps: route.swap_fee_bps, gas: 300_000 },
  // A single-hop exactInput + refundETH multicall estimates at about 204k gas.
  'saucerswap-v2': { router: v2.router, pool: v2.pool, fee_bps: v2.fee_bps, gas: 400_000 },
} as const;
export type Venue = keyof typeof VENUES;

const word = (value: bigint | number | string) => BigInt(value).toString(16).padStart(64, '0');
const entity = (id: string) => BigInt(id.split('.')[2]).toString(16).padStart(40, '0');
const padded = (hex: string) => hex.padEnd(Math.ceil(hex.length / 64) * 64, '0');
const bytes = (hex: string) => word(hex.length / 2) + padded(hex);

export const v2Path = () => entity(route.token_path[0]) + v2.fee_tier.toString(16).padStart(6, '0') +
  entity(route.token_path[1]);

type SwapArgs = { amount_in_tinybar: string; minimum_out_usdc_atomic: string; recipient_evm: string; deadline_unix_s: number };

// multicall([exactInput((path, recipient, deadline, amountIn, amountOutMinimum)), refundETH()])
export function v2SwapCalldata(args: SwapArgs) {
  const exactInput = 'c04b8d59' + word(0x20) + word(0xa0) + word(args.recipient_evm) + word(args.deadline_unix_s) +
    word(args.amount_in_tinybar) + word(args.minimum_out_usdc_atomic) + bytes(v2Path());
  const refund = '12210e8a';
  const first = bytes(exactInput);
  return 'ac9650d8' + word(0x20) + word(2) + word(0x40) + word(0x40 + first.length / 2) + first + bytes(refund);
}

// multicall returns bytes[]; the first element is exactInput's uint256 amountOut.
export function v2AmountOut(result: string) {
  if (!/^0x[0-9a-f]*$/i.test(result) || (result.length - 2) % 64 !== 0) return null;
  const words = (result.slice(2).match(/.{64}/g) ?? []).map(value => BigInt('0x' + value));
  if (words.length !== 7 || words[0] !== 0x20n || words[1] !== 2n || words[2] !== 0x40n || words[3] !== 0x80n ||
      words[4] !== 0x20n || words[6] !== 0n) return null;
  return words[5];
}

class InvalidMirrorResponse extends Error {}

// The public Mirror throttles QuoterV2, so the V2 quote is the router itself, simulated at the quote block
// from the treasury account with no minimum. Nothing is signed or sent.
export async function readV2Quotes(
  amounts: readonly string[], fromEvm: string, blockNumber: number, blockTimeS: number,
  read: MirrorNodeReader = fetch, timeoutMs = 8_000,
): Promise<Record<string, string> | ProviderFailure> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const call = async (payload: object) => {
    const url = mainnetMirror + '/api/v1/contracts/call';
    const response = await read(new Request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error',
      signal: controller.signal, body: JSON.stringify({ ...payload, block: '0x' + blockNumber.toString(16), estimate: false }),
    }));
    if (response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Public Mirror request failed.');
    }
    const result = (await readJsonFields(response, 16 * 1024))?.get('result')?.value;
    if (typeof result !== 'string') throw new InvalidMirrorResponse();
    return result;
  };
  try {
    const pool = await call({ to: v2.factory_evm, data: '0x1698ee82' + word('0x' + entity(route.token_path[0])) +
      word('0x' + entity(route.token_path[1])) + word(v2.fee_tier) });
    if (pool.toLowerCase() !== '0x' + word(v2.pool)) throw new InvalidMirrorResponse();
    const quotes: Record<string, string> = {};
    // Sequential calls stay under the public Mirror rate limit.
    for (const amount of amounts) {
      const data = v2SwapCalldata({ amount_in_tinybar: amount, minimum_out_usdc_atomic: '0', recipient_evm: fromEvm,
        deadline_unix_s: blockTimeS + 600 });
      const out = v2AmountOut(await call({ from: fromEvm, to: v2.router_evm, value: Number(amount),
        gas: VENUES['saucerswap-v2'].gas, data: '0x' + data }));
      if (out === null || out >= 1n << 112n) throw new InvalidMirrorResponse();
      quotes[amount] = out.toString();
    }
    return quotes;
  } catch (error) {
    if (controller.signal.aborted) return 'provider_timeout';
    return error instanceof InvalidMirrorResponse ? 'provider_inconsistent' : 'provider_unavailable';
  } finally {
    clearTimeout(timer);
  }
}
