import { createHash } from 'node:crypto';
import { readEstimateFile } from './read-estimate-file.ts';
import { evaluateTreasury, readPolicy, route } from './treasury-decision.ts';
import type { Observation, ProviderFailure } from './treasury-decision.ts';
import { readMainnetTreasuryQuotes } from './treasury-mirror.ts';
import { positiveTinybar } from './tinybar.ts';

type Policy = ReturnType<typeof readPolicy>;
type Source = Parameters<typeof evaluateTreasury>[2];

export function chooseTreasuryAction(
  policy: Policy, amounts: readonly string[], quotes: readonly Observation[] | ProviderFailure,
  source: Source, nowMs: number,
) {
  if (amounts.length < 1 || amounts.length > 4 || !amounts.every(positiveTinybar) ||
      new Set(amounts).size !== amounts.length) throw new RangeError('Expected 1–4 distinct tinybar amounts.');

  const first = typeof quotes === 'string' ? null : quotes[0];
  const coherent = first && typeof quotes !== 'string' && quotes.length === amounts.length &&
    quotes.every((quote, index) => quote.quoted_in_tinybar === amounts[index] &&
      quote.block_number === first.block_number && quote.block_hash === first.block_hash &&
      quote.block_timestamp === first.block_timestamp && quote.whbar_reserve_tinybar === first.whbar_reserve_tinybar &&
      quote.usdc_reserve_atomic === first.usdc_reserve_atomic);
  const failure = typeof quotes === 'string' ? quotes : 'provider_inconsistent';
  const candidates = amounts.map((amount, index) => ({
    amount_in_tinybar: amount,
    evaluation: evaluateTreasury({ ...policy, amount_in_tinybar: amount }, coherent ? quotes[index] : failure, source, nowMs),
  })).sort((a, b) => BigInt(a.amount_in_tinybar) < BigInt(b.amount_in_tinybar) ? -1 : 1);
  const selected = candidates.find(candidate => candidate.evaluation.intent);
  const report = {
    kind: 'treasury_mandate_v1',
    source,
    evaluated_at: new Date(nowMs).toISOString(),
    route,
    decision: selected ? 'conditional_proposal' : 'hold',
    reasons: selected ? ['smallest_eligible_amount', 'owner_approval_required']
      : [...new Set(candidates.flatMap(candidate => candidate.evaluation.reasons))].sort(),
    candidates: candidates.map(({ amount_in_tinybar, evaluation }) => ({
      amount_in_tinybar, observation: evaluation.observation, estimate: evaluation.estimate,
      reasons: evaluation.reasons, decision: evaluation.decision,
    })),
    operator_policy: policy,
    intent: selected?.evaluation.intent ?? null,
  };
  return { report, evidence_sha256: createHash('sha256').update(JSON.stringify(report)).digest('hex') };
}

if (import.meta.main) {
  const [policyFile, ...requestedAmounts] = process.argv.slice(2);
  try {
    const policy = readPolicy(readEstimateFile(policyFile));
    const amounts = requestedAmounts.length ? requestedAmounts : [policy.amount_in_tinybar];
    if (amounts.length > 4 || !amounts.every(positiveTinybar) || new Set(amounts).size !== amounts.length) {
      throw new RangeError('Expected 1–4 distinct tinybar amounts.');
    }
    const evidence = chooseTreasuryAction(policy, amounts, await readMainnetTreasuryQuotes(amounts), 'mainnet_read_only', Date.now());
    console.log(JSON.stringify(evidence, null, 2));
    process.exitCode = evidence.report.intent ? 0 : 1;
  } catch {
    console.error('Usage: node treasury-mandate.ts POLICY.json [AMOUNT_TINYBAR ...]');
    process.exitCode = 2;
  }
}
