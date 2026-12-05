import { getNodeValue, parseTree, type ParseError } from 'jsonc-parser';
import { isCanonicalAccountId } from './account-key.ts';
import { fields } from './json-response.ts';
import { positiveTinybar } from './tinybar.ts';

export const route = {
  network: 'hedera:mainnet',
  protocol: 'saucerswap-v1',
  router: '0.0.3045981',
  factory: '0.0.1062784',
  pool: '0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d',
  input_asset: '0.0.0',
  output_asset: '0.0.456858',
  token_path: ['0.0.1456986', '0.0.456858'],
  swap_fee_bps: 30,
} as const;

const BPS = 10_000n;
const MAX_HBAR = 9_223_372_036_854_775_807n;
const MAX_RESERVE = (1n << 112n) - 1n;
const NS_PER_SECOND = 1_000_000_000n;

export type Observation = {
  block_number: number;
  block_hash: string;
  block_timestamp: string;
  whbar_reserve_tinybar: string;
  usdc_reserve_atomic: string;
  quoted_in_tinybar: string;
  quoted_out_usdc_atomic: string;
};

type Policy = ReturnType<typeof readPolicy>;
type Source = 'mainnet_read_only' | 'fixture';
export type ProviderFailure = 'provider_unavailable' | 'provider_timeout' | 'provider_inconsistent';

function readObject(json: string) {
  const errors: ParseError[] = [];
  const object = fields(parseTree(json, errors, { disallowComments: true }));
  if (!object || errors.length) throw new Error('Expected one JSON object.');
  return Object.fromEntries([...object].map(([key, node]) => [key, getNodeValue(node)]));
}

function amount(value: unknown, maximum: bigint): value is string {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,33})$/.test(value) && BigInt(value) <= maximum;
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function readPolicy(json: string) {
  const {
    amount_in_tinybar, max_total_debit_tinybar, max_network_fee_tinybar, available_tinybar,
    reserve_floor_tinybar, min_whbar_reserve_tinybar, min_usdc_reserve_atomic, min_net_usdc_atomic,
    max_price_impact_bps, max_slippage_bps, max_quote_age_seconds, intent_ttl_seconds, recipient,
  } = readObject(json);
  if (!positiveTinybar(amount_in_tinybar) || !positiveTinybar(max_total_debit_tinybar) ||
      !positiveTinybar(max_network_fee_tinybar) || !positiveTinybar(reserve_floor_tinybar) ||
      (available_tinybar !== null && !amount(available_tinybar, MAX_HBAR)) ||
      !amount(min_whbar_reserve_tinybar, MAX_RESERVE) || min_whbar_reserve_tinybar === '0' ||
      !amount(min_usdc_reserve_atomic, MAX_RESERVE) || min_usdc_reserve_atomic === '0' ||
      !amount(min_net_usdc_atomic, MAX_RESERVE) || min_net_usdc_atomic === '0' ||
      !integer(max_price_impact_bps, 0, 9_999) || !integer(max_slippage_bps, 0, 9_999) ||
      !integer(max_quote_age_seconds, 1, 300) || !integer(intent_ttl_seconds, 1, 120) ||
      (recipient !== null && (!isCanonicalAccountId(recipient) || !recipient.startsWith('0.0.')))) {
    throw new Error('Invalid Treasury policy.');
  }
  return {
    amount_in_tinybar, max_total_debit_tinybar, max_network_fee_tinybar, available_tinybar,
    reserve_floor_tinybar, min_whbar_reserve_tinybar, min_usdc_reserve_atomic, min_net_usdc_atomic,
    max_price_impact_bps, max_slippage_bps, max_quote_age_seconds, intent_ttl_seconds, recipient,
  };
}

export function blockTimeNs(timestamp: unknown) {
  if (typeof timestamp !== 'string') return null;
  const match = /^([1-9]\d{0,9})\.(\d{9})$/.exec(timestamp);
  return match && match[0] === timestamp ? BigInt(match[1]) * NS_PER_SECOND + BigInt(match[2]) : null;
}

export function readObservation(json: string): Observation {
  const { block_number, block_hash, block_timestamp, whbar_reserve_tinybar, usdc_reserve_atomic,
    quoted_in_tinybar, quoted_out_usdc_atomic } = readObject(json);
  if (!integer(block_number, 1, Number.MAX_SAFE_INTEGER) || typeof block_hash !== 'string' ||
      !/^0x[0-9a-f]{96}$/.test(block_hash) || blockTimeNs(block_timestamp) === null ||
      !amount(whbar_reserve_tinybar, MAX_RESERVE) || !amount(usdc_reserve_atomic, MAX_RESERVE) ||
      !positiveTinybar(quoted_in_tinybar) || !amount(quoted_out_usdc_atomic, MAX_RESERVE)) {
    throw new Error('Invalid Treasury observation.');
  }
  return { block_number, block_hash, block_timestamp, whbar_reserve_tinybar, usdc_reserve_atomic,
    quoted_in_tinybar, quoted_out_usdc_atomic };
}

function ceilDivide(numerator: bigint, denominator: bigint) {
  return (numerator + denominator - 1n) / denominator;
}

export function evaluateTreasury(
  policy: Policy, input: Observation | ProviderFailure, source: Source, nowMs: number,
) {
  const observation = typeof input === 'string' ? null : input;
  const report = {
    kind: 'treasury_liquidity_guard_v1',
    source,
    evaluated_at: new Date(nowMs).toISOString(),
    route,
    observation,
    operator_policy: policy,
  };
  const hold = (...reasons: string[]) => ({ ...report, decision: 'hold', reasons, estimate: null, intent: null });
  if (typeof input === 'string') return hold(input);

  const checkedAt = BigInt(nowMs) * 1_000_000n;
  const blockTime = blockTimeNs(input.block_timestamp);
  if (blockTime === null || blockTime > checkedAt) return hold('invalid_block_time');
  const quoteExpiry = blockTime + BigInt(policy.max_quote_age_seconds) * NS_PER_SECOND;
  const deadline = (quoteExpiry < checkedAt + BigInt(policy.intent_ttl_seconds) * NS_PER_SECOND
    ? quoteExpiry : checkedAt + BigInt(policy.intent_ttl_seconds) * NS_PER_SECOND) / NS_PER_SECOND;
  if (deadline * NS_PER_SECOND <= checkedAt) return hold('stale_quote');
  if (input.quoted_in_tinybar !== policy.amount_in_tinybar) return hold('quote_input_mismatch');

  const amountIn = BigInt(policy.amount_in_tinybar);
  const reserveIn = BigInt(input.whbar_reserve_tinybar);
  const reserveOut = BigInt(input.usdc_reserve_atomic);
  if (reserveIn < BigInt(policy.min_whbar_reserve_tinybar) || reserveOut < BigInt(policy.min_usdc_reserve_atomic)) {
    return hold('insufficient_pool_liquidity');
  }

  const quote = BigInt(input.quoted_out_usdc_atomic);
  const amountAfterSwapFee = amountIn * (BPS - BigInt(route.swap_fee_bps));
  const denominator = reserveIn * BPS + amountAfterSwapFee;
  if (amountAfterSwapFee * reserveOut / denominator !== quote) return hold('quote_reserve_mismatch');
  const impactBps = ceilDivide(amountAfterSwapFee * BPS, denominator);
  const minimumOut = ceilDivide(quote * (BPS - BigInt(policy.max_slippage_bps)), BPS);
  const networkFee = BigInt(policy.max_network_fee_tinybar);
  const totalDebit = amountIn + networkFee;
  const feeInUsdc = ceilDivide(networkFee * reserveOut, reserveIn);
  const spot = amountIn * reserveOut / reserveIn;
  const net = minimumOut - feeInUsdc;
  const floor = BigInt(policy.min_net_usdc_atomic);
  const estimate = {
    spot_usdc_atomic: spot.toString(),
    quoted_margin_vs_floor_usdc_atomic: (quote - floor).toString(),
    price_impact_bps: Number(impactBps),
    minimum_out_usdc_atomic: minimumOut.toString(),
    network_fee_at_spot_usdc_atomic: feeInUsdc.toString(),
    net_at_limits_usdc_atomic: net.toString(),
    net_margin_vs_floor_usdc_atomic: (net - floor).toString(),
    maximum_total_debit_tinybar: totalDebit.toString(),
  };

  const reasons = [];
  if (quote === 0n || net < floor) reasons.push('net_below_floor');
  if (impactBps > BigInt(policy.max_price_impact_bps)) reasons.push('price_impact_limit');
  if (totalDebit > MAX_HBAR || totalDebit > BigInt(policy.max_total_debit_tinybar)) reasons.push('spend_limit');
  if (policy.available_tinybar === null) reasons.push('treasury_balance_unavailable');
  else if (BigInt(policy.available_tinybar) - totalDebit < BigInt(policy.reserve_floor_tinybar)) {
    reasons.push('hbar_reserve_floor');
  }
  if (policy.recipient === null) reasons.push('recipient_unconfigured');
  if (reasons.length) return { ...hold(...reasons), estimate };

  return {
    ...report,
    decision: 'conditional_proposal',
    reasons: ['policy_limits_met', 'owner_approval_required'],
    estimate,
    intent: {
      scope: source,
      action: 'swap_exact_hbar_for_usdc',
      network: route.network,
      router: route.router,
      pool: route.pool,
      input_asset: route.input_asset,
      output_asset: route.output_asset,
      amount_in_tinybar: policy.amount_in_tinybar,
      maximum_network_fee_tinybar: policy.max_network_fee_tinybar,
      maximum_total_debit_tinybar: totalDebit.toString(),
      minimum_out_usdc_atomic: minimumOut.toString(),
      recipient: policy.recipient,
      deadline_unix_s: Number(deadline),
      quote_block_hash: input.block_hash,
    },
  };
}
