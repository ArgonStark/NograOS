import { createHash } from 'node:crypto';
import { isCanonicalAccountId } from './account-key.ts';
import { readEstimateFile } from './read-estimate-file.ts';
import { readPolicy, route } from './treasury-decision.ts';
import { chooseTreasuryAction } from './treasury-mandate.ts';
import { bonzo, observeTreasury } from './treasury-observer.ts';
import type { TreasuryObservation } from './treasury-observer.ts';
import { positiveTinybar } from './tinybar.ts';

type Policy = ReturnType<typeof readPolicy>;
type Source = 'mainnet_read_only' | 'fixture';

export const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Reasons that come from the treasury account rather than from one swap size.
function accountBlockers(policy: Policy, observation: TreasuryObservation) {
  const state = observation.account;
  if (typeof state === 'string') return [state === 'provider_timeout' ? 'account_timeout' : 'account_unavailable'];
  const reasons = [];
  if (policy.recipient !== null && policy.recipient !== state.account) reasons.push('recipient_not_treasury_account');
  if (!state.usdc_associated && state.auto_association_slots === 0) reasons.push('usdc_not_associated');
  if (state.usdc_frozen) reasons.push('usdc_frozen_for_account');
  return reasons;
}

function bonzoOption(observation: TreasuryObservation) {
  const reserve = observation.bonzo;
  const base = { option: 'bonzo_supply_hbar', protocol: bonzo.protocol, contract: bonzo.lending_pool };
  if (typeof reserve === 'string') return { ...base, status: 'unknown', reasons: [reserve] };
  if (!reserve.active || reserve.frozen) {
    return { ...base, status: 'blocked', reasons: [reserve.active ? 'reserve_frozen' : 'reserve_inactive'], reserve };
  }
  // A live reserve earns a variable yield on HBAR but does not produce USDC working capital.
  return { ...base, status: 'not_selected', reasons: ['objective_requires_usdc'], reserve };
}

export function decideTreasury(
  policy: Policy, account: string, amounts: readonly string[], observation: TreasuryObservation,
  source: Source, nowMs: number,
) {
  if (!isCanonicalAccountId(account) || !account.startsWith('0.0.')) throw new RangeError('Expected a 0.0.N account.');
  const state = typeof observation.account === 'string' ? null : observation.account;
  const blockers = accountBlockers(policy, observation);
  // The observed balance replaces the operator's static figure; the treasury account receives the USDC.
  const mandate = chooseTreasuryAction(
    { ...policy, available_tinybar: state?.hbar_tinybar ?? null, recipient: account },
    amounts, observation.quotes, source, nowMs,
  ).report;

  const swaps = mandate.candidates.map(candidate => {
    const reasons = candidate.decision === 'conditional_proposal'
      ? blockers : [...candidate.reasons, ...blockers];
    return {
      option: 'saucerswap_v1_hbar_to_usdc',
      protocol: route.protocol,
      contract: route.router,
      amount_in_tinybar: candidate.amount_in_tinybar,
      status: reasons.length ? 'blocked' : 'eligible',
      reasons: reasons.length ? [...new Set(reasons)] : ['policy_limits_met'],
      estimate: candidate.estimate,
    };
  });
  // The smallest eligible size meets the USDC floor while committing the least HBAR.
  const selected = swaps.find(option => option.status === 'eligible');
  const intent = selected && mandate.intent?.amount_in_tinybar === selected.amount_in_tinybar
    ? { ...mandate.intent, payer_account: account, recipient_evm: state!.evm_address } : null;
  const observedQuote = typeof observation.quotes === 'string' ? null : observation.quotes[0];

  const report = {
    kind: 'treasury_agent_decision_v1',
    source,
    evaluated_at: new Date(nowMs).toISOString(),
    network: route.network,
    block: observedQuote && {
      number: observedQuote.block_number, hash: observedQuote.block_hash, timestamp: observedQuote.block_timestamp,
    },
    pool: observedQuote && {
      whbar_reserve_tinybar: observedQuote.whbar_reserve_tinybar, usdc_reserve_atomic: observedQuote.usdc_reserve_atomic,
    },
    account: state ?? { account, failure: observation.account },
    decision: intent ? 'proposal' : 'hold',
    selected: intent ? `saucerswap_v1_hbar_to_usdc:${intent.amount_in_tinybar}` : 'hold',
    reasons: intent ? ['smallest_eligible_amount', 'owner_approval_required']
      : [...new Set(swaps.flatMap(option => option.reasons))].sort(),
    options: [
      { option: 'hold', status: 'available', reasons: ['no_spend'], limits: 'keeps HBAR; no USDC working capital' },
      ...swaps,
      bonzoOption(observation),
    ],
    operator_policy: policy,
    intent,
    intent_sha256: intent ? sha256(intent) : null,
  };
  return { report, evidence_sha256: sha256(report) };
}

export function verifyEvidence(evidence: unknown) {
  const value = evidence as { report?: { kind?: string; intent?: unknown; intent_sha256?: unknown }; evidence_sha256?: unknown };
  return !!value?.report && value.report.kind === 'treasury_agent_decision_v1' &&
    typeof value.evidence_sha256 === 'string' && value.evidence_sha256 === sha256(value.report) &&
    value.report.intent_sha256 === (value.report.intent ? sha256(value.report.intent) : null);
}

if (import.meta.main) {
  const [command, policyFile, account, ...requested] = process.argv.slice(2);
  try {
    if (command !== 'decide' || !policyFile || !isCanonicalAccountId(account)) throw new RangeError();
    const policy = readPolicy(readEstimateFile(policyFile));
    const amounts = requested.length ? requested : [policy.amount_in_tinybar];
    if (amounts.length > 4 || !amounts.every(positiveTinybar) || new Set(amounts).size !== amounts.length) {
      throw new RangeError();
    }
    const evidence = decideTreasury(policy, account, amounts, await observeTreasury(account, amounts),
      'mainnet_read_only', Date.now());
    console.log(JSON.stringify(evidence, null, 2));
    process.exitCode = evidence.report.intent ? 0 : 1;
  } catch {
    console.error('Usage: node treasury-agent.ts decide POLICY.json ACCOUNT_ID [AMOUNT_TINYBAR ...]');
    process.exitCode = 2;
  }
}
