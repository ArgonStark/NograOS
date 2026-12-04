import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import { fields } from './json-response.ts';
import { positiveTinybar } from './tinybar.ts';

const BASIS_POINTS = 10_000n;
const COSTS = ['inference', 'compute', 'fees', 'supplier'] as const;
const INPUT_FIELDS = ['version', 'network', 'asset', 'proposed_amount_atomic', 'max_amount_atomic',
  'minimum_margin_bps', 'costs'];

export class InputError extends Error {}

export function estimateFields(node: Node | undefined, names: readonly string[], label: string) {
  const entries = fields(node);
  if (!entries || [...entries.keys()].some(key => !names.includes(key))) {
    throw new InputError(`Invalid ${label} fields.`);
  }
  return entries;
}

function amount(node: Node | undefined, label: string, allowZero = false) {
  if (node?.type !== 'string') throw new InputError(`Invalid ${label} amount.`);
  return atomic(node.value, label, allowZero);
}

function atomic(value: unknown, label: string, allowZero = false) {
  if (!positiveTinybar(value) && !(allowZero && value === '0')) {
    throw new InputError(`Invalid ${label} amount.`);
  }
  return BigInt(value);
}

function ceilDivide(numerator: bigint, denominator: bigint) {
  return (numerator + denominator - 1n) / denominator;
}

type Cost = { amount: bigint } | { missing: 'missing_cost' | 'missing_rate' };

function cost(node: Node | undefined, name: typeof COSTS[number]): Cost {
  if (!node || node.type === 'null') return { missing: 'missing_cost' };
  if (node.type === 'string') return { amount: amount(node, name, true) };

  const foreign = estimateFields(node, ['asset', 'amount_atomic', 'tinybar_per_atomic'], name);
  const asset = foreign.get('asset')?.value;
  if (typeof asset !== 'string' || asset === '0.0.0' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(asset)) {
    throw new InputError(`Invalid ${name} cost asset.`);
  }
  const value = foreign.get('amount_atomic');
  const rate = foreign.get('tinybar_per_atomic');
  const foreignAmount = value && value.type !== 'null' ? amount(value, name, true) : null;
  if (!rate || rate.type === 'null') return { missing: foreignAmount === null ? 'missing_cost' : 'missing_rate' };
  const fraction = estimateFields(rate, ['numerator', 'denominator'], `${name} rate`);
  const numerator = amount(fraction.get('numerator'), `${name} rate numerator`);
  const denominator = amount(fraction.get('denominator'), `${name} rate denominator`);
  return foreignAmount === null ? { missing: 'missing_cost' } :
    { amount: ceilDivide(foreignAmount * numerator, denominator) };
}

export function parseEstimateJson(text: string) {
  const errors: ParseError[] = [];
  const parsed = parseTree(text, errors, { disallowComments: true });
  if (errors.length) throw new InputError('Invalid estimate JSON.');
  return parsed;
}

export function estimateProposedSale(text: string) {
  const input = estimateFields(parseEstimateJson(text), INPUT_FIELDS, 'estimate');
  if (input.get('version')?.value !== 1 || input.get('network')?.value !== 'hedera:mainnet' ||
      input.get('asset')?.value !== '0.0.0') {
    throw new InputError('Expected a version 1 native HBAR estimate on hedera:mainnet.');
  }
  const price = amount(input.get('proposed_amount_atomic'), 'proposed sale');
  const budget = amount(input.get('max_amount_atomic'), 'buyer budget');
  return estimateContribution(price, budget, input, text);
}

export function estimateQuoteContribution(price: string, budget: string, costText: string) {
  const policy = estimateFields(parseEstimateJson(costText), ['minimum_margin_bps', 'costs'], 'cost policy');
  return estimateContribution(atomic(price, 'proposed sale'), atomic(budget, 'buyer budget'), policy, costText);
}

export function quotePricingGuidance(estimate: ReturnType<typeof estimateQuoteContribution>) {
  if (estimate.estimated_total_cost_atomic === null) {
    return { action: 'unknown', minimum_price_atomic: null, reason: 'unknown_costs' };
  }
  const cost = BigInt(estimate.estimated_total_cost_atomic);
  const costShareBps = BASIS_POINTS - BigInt(estimate.minimum_margin_bps);
  if (cost > 0n && costShareBps === 0n) {
    return { action: 'reject', minimum_price_atomic: null, reason: 'margin_unattainable' };
  }

  // The portion of the sale price outside the margin must cover the cost.
  const minimum = cost === 0n ? 1n : ceilDivide(cost * BASIS_POINTS, costShareBps);
  const minimumPrice = minimum.toString();
  if (!positiveTinybar(minimumPrice)) {
    return { action: 'reject', minimum_price_atomic: null, reason: 'outside_native_hbar_range' };
  }
  if (minimum > BigInt(estimate.max_amount_atomic)) {
    return { action: 'reject', minimum_price_atomic: minimumPrice, reason: 'above_buyer_ceiling' };
  }
  if (estimate.budget_status === 'within_budget' && BigInt(estimate.proposed_amount_atomic) >= minimum) {
    return { action: 'accept', minimum_price_atomic: minimumPrice, reason: 'price_meets_minimum' };
  }
  return { action: 'reprice', minimum_price_atomic: minimumPrice, reason: 'minimum_within_ceiling' };
}

function estimateContribution(price: bigint, budget: bigint, input: Map<string, Node>, text: string) {
  const margin = input.get('minimum_margin_bps');
  if (margin?.type !== 'number' || !/^(?:0|[1-9]\d{0,4})$/.test(text.slice(margin.offset, margin.offset + margin.length)) ||
      margin.value > Number(BASIS_POINTS)) {
    throw new InputError('Expected an integer minimum_margin_bps from 0 to 10000.');
  }
  const minimumContribution = ceilDivide(price * BigInt(margin.value), BASIS_POINTS);
  const costNode = input.get('costs');
  const estimates = costNode && costNode.type !== 'null' ? estimateFields(costNode, COSTS, 'cost') : null;
  const costs: Record<string, string | null> = {};
  const unknownCosts: Record<string, string> = {};
  let total = 0n;
  for (const name of COSTS) {
    const entry = cost(estimates?.get(name), name);
    if ('missing' in entry) {
      costs[name] = null;
      unknownCosts[name] = entry.missing;
    } else {
      costs[name] = entry.amount.toString();
      total += entry.amount;
    }
  }

  const known = Object.keys(unknownCosts).length === 0;
  const contribution = known ? price - total : null;
  const marginBand = contribution === null ? 'unknown' :
    contribution >= minimumContribution ? 'meets_minimum' : 'below_minimum';
  const budgetStatus = price > budget ? 'over_budget' : 'within_budget';
  return {
    version: 1,
    kind: 'contribution_estimate',
    network: 'hedera:mainnet',
    asset: '0.0.0',
    unit: 'tinybar',
    proposed_amount_atomic: price.toString(),
    max_amount_atomic: budget.toString(),
    budget_status: budgetStatus,
    costs_atomic: costs,
    unknown_costs: unknownCosts,
    estimated_total_cost_atomic: known ? total.toString() : null,
    estimated_contribution_atomic: contribution?.toString() ?? null,
    minimum_margin_bps: margin.value,
    minimum_contribution_atomic: minimumContribution.toString(),
    margin_band: marginBand,
    decision: budgetStatus === 'over_budget' ? budgetStatus : marginBand,
  };
}
