import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import { fields } from './json-response.ts';
import { positiveTinybar } from './tinybar.ts';

const MAX_INPUT_BYTES = 16 * 1024;
const BASIS_POINTS = 10_000n;
const COSTS = ['inference', 'compute', 'fees', 'supplier'] as const;
const INPUT_FIELDS = ['version', 'network', 'asset', 'proposed_amount_atomic', 'max_amount_atomic',
  'minimum_margin_bps', 'costs'];

class InputError extends Error {}

function readInput(path: string) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(file).isFile()) throw new InputError('Expected a local JSON file.');
    const bytes = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(file, bytes, size, bytes.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > MAX_INPUT_BYTES) throw new InputError('Input exceeds 16 KiB.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    closeSync(file);
  }
}

function object(node: Node | undefined, names: readonly string[], label: string) {
  const entries = fields(node);
  if (!entries || [...entries.keys()].some(key => !names.includes(key))) {
    throw new InputError(`Invalid ${label} fields.`);
  }
  return entries;
}

function amount(node: Node | undefined, label: string, allowZero = false) {
  const value = node?.value;
  if (node?.type !== 'string' || (!positiveTinybar(value) && !(allowZero && value === '0'))) {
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

  const foreign = object(node, ['asset', 'amount_atomic', 'tinybar_per_atomic'], name);
  const asset = foreign.get('asset')?.value;
  if (typeof asset !== 'string' || asset === '0.0.0' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(asset)) {
    throw new InputError(`Invalid ${name} cost asset.`);
  }
  const value = foreign.get('amount_atomic');
  const rate = foreign.get('tinybar_per_atomic');
  const foreignAmount = value && value.type !== 'null' ? amount(value, name, true) : null;
  if (!rate || rate.type === 'null') return { missing: foreignAmount === null ? 'missing_cost' : 'missing_rate' };
  const fraction = object(rate, ['numerator', 'denominator'], `${name} rate`);
  const numerator = amount(fraction.get('numerator'), `${name} rate numerator`);
  const denominator = amount(fraction.get('denominator'), `${name} rate denominator`);
  return foreignAmount === null ? { missing: 'missing_cost' } :
    { amount: ceilDivide(foreignAmount * numerator, denominator) };
}

function estimate(text: string) {
  const errors: ParseError[] = [];
  const parsed = parseTree(text, errors, { disallowComments: true });
  if (errors.length) throw new InputError('Invalid estimate JSON.');
  const input = object(parsed, INPUT_FIELDS, 'estimate');
  if (input.get('version')?.value !== 1 || input.get('network')?.value !== 'hedera:mainnet' ||
      input.get('asset')?.value !== '0.0.0') {
    throw new InputError('Expected a version 1 native HBAR estimate on hedera:mainnet.');
  }
  const price = amount(input.get('proposed_amount_atomic'), 'proposed sale');
  const budget = amount(input.get('max_amount_atomic'), 'buyer budget');
  const margin = input.get('minimum_margin_bps');
  if (margin?.type !== 'number' || !/^(?:0|[1-9]\d{0,4})$/.test(text.slice(margin.offset, margin.offset + margin.length)) ||
      margin.value > Number(BASIS_POINTS)) {
    throw new InputError('Expected an integer minimum_margin_bps from 0 to 10000.');
  }
  const minimumContribution = ceilDivide(price * BigInt(margin.value), BASIS_POINTS);
  const costNode = input.get('costs');
  const estimates = costNode && costNode.type !== 'null' ? object(costNode, COSTS, 'cost') : null;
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

const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error('Usage: node market-contribution-estimate.ts INPUT.json');
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(estimate(readInput(args[0])), null, 2));
  } catch (error) {
    console.error(error instanceof InputError ? error.message : 'Could not read the local estimate JSON.');
    process.exitCode = 2;
  }
}
