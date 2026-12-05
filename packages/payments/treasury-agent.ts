import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isCanonicalAccountId } from './account-key.ts';
import { readEstimateFile } from './read-estimate-file.ts';
import { blockTimeNs, readPolicy, route } from './treasury-decision.ts';
import { chooseTreasuryAction } from './treasury-mandate.ts';
import { bonzo, observeTreasury } from './treasury-observer.ts';
import type { TreasuryObservation } from './treasury-observer.ts';
import { positiveTinybar } from './tinybar.ts';
import { scanMarketEvents } from './treasury-events.ts';
import type { MarketEvents } from './treasury-events.ts';
import { v2Mid, VENUES } from './treasury-venues.ts';
import type { Venue } from './treasury-venues.ts';

type Policy = ReturnType<typeof readPolicy>;
type Source = 'mainnet_read_only' | 'fixture';

export const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Reasons that come from the treasury account rather than from one swap size.
function accountBlockers(policy: Policy, observation: TreasuryObservation) {
  const state = observation.account;
  if (typeof state === 'string') return [state === 'provider_timeout' ? 'account_timeout' : 'account_unavailable'];
  const reasons = [];
  if (policy.recipient !== null && policy.recipient !== state.account) reasons.push('recipient_not_treasury_account');
  // Auto-association inside the swap needs about four times the gas, so the link must exist beforehand.
  if (!state.usdc_associated) reasons.push('usdc_not_associated');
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

// Venues for one size may disagree by at most this much before the agent distrusts both quotes.
export const MAX_VENUE_DIVERGENCE_BPS = 150n;
// V1 quote checks from the constant-product guard; size, account and economics are judged below per venue.
const V1_QUOTE_REASONS = new Set(['quote_input_mismatch', 'quote_reserve_mismatch']);

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

// Market events older than this no longer describe the market the swap would meet.
export const MAX_EVENTS_AGE_MS = 10 * 60_000;

// The events agent may only tighten the operator's limits, never loosen them.
export function tightenPolicy(policy: Policy, events?: MarketEvents | null): Policy {
  if (!events) return policy;
  const overlay = events.posture.overlay;
  const min = (current: number, limit?: number) => limit === undefined ? current : Math.min(current, limit);
  return { ...policy,
    max_slippage_bps: min(policy.max_slippage_bps, overlay.max_slippage_bps),
    max_price_impact_bps: min(policy.max_price_impact_bps, overlay.max_price_impact_bps),
    max_quote_age_seconds: min(policy.max_quote_age_seconds, overlay.max_quote_age_seconds),
    intent_ttl_seconds: min(policy.intent_ttl_seconds, overlay.intent_ttl_seconds) };
}

// `ownerApproved` marks a re-check of a spend the owner already approved: a halt still stops it,
// but a cautious posture no longer defers it.
type Decide = { venues?: readonly Venue[]; events?: MarketEvents | null; ownerApproved?: boolean };

export function decideTreasury(
  operatorPolicy: Policy, account: string, amounts: readonly string[], observation: TreasuryObservation,
  source: Source, nowMs: number, { venues = ['saucerswap-v1', 'saucerswap-v2'], events = null, ownerApproved = false }: Decide = {},
) {
  if (!isCanonicalAccountId(account) || !account.startsWith('0.0.')) throw new RangeError('Expected a 0.0.N account.');
  const policy = tightenPolicy(operatorPolicy, events);
  const posture = events?.posture ?? null;
  const eventsAge = events ? nowMs - Date.parse(events.scanned_at) : 0;
  const state = typeof observation.account === 'string' ? null : observation.account;
  const blockers = accountBlockers(policy, observation);
  const need = observation.need ?? null;
  const sizes = need?.amount_in_tinybar && !amounts.includes(need.amount_in_tinybar) && amounts.length < 4
    ? [...amounts, need.amount_in_tinybar] : [...amounts];
  // The observed balance replaces the operator's static figure; the treasury account receives the USDC.
  const mandate = chooseTreasuryAction(
    { ...policy, available_tinybar: state?.hbar_tinybar ?? null, recipient: account },
    sizes, observation.quotes, source, nowMs,
  ).report;
  const quote = typeof observation.quotes === 'string' ? null : observation.quotes[0];
  const reserveHbar = quote ? BigInt(quote.whbar_reserve_tinybar) : 0n;
  const reserveUsdc = quote ? BigInt(quote.usdc_reserve_atomic) : 0n;
  const blockTime = quote ? blockTimeNs(quote.block_timestamp) : null;
  const deadline = blockTime === null ? null : Number((() => {
    const byQuote = blockTime + BigInt(policy.max_quote_age_seconds) * 1_000_000_000n;
    const byTtl = BigInt(nowMs) * 1_000_000n + BigInt(policy.intent_ttl_seconds) * 1_000_000_000n;
    return (byQuote < byTtl ? byQuote : byTtl) / 1_000_000_000n;
  })());
  const fee = BigInt(policy.max_network_fee_tinybar);
  const toUsdc = (tinybar: bigint) => quote ? ceilDiv(tinybar * reserveUsdc, reserveHbar) : 0n;
  const gasPrice = observation.gas_price_tinybar ?? null;
  const slip = BigInt(policy.max_slippage_bps);
  const deficit = need ? BigInt(need.deficit_usdc_atomic) : null;
  const v2 = typeof observation.v2 === 'object' ? observation.v2 : null;
  const nowNs = BigInt(nowMs) * 1_000_000n;

  const options = mandate.candidates.flatMap(candidate => {
    const amount = BigInt(candidate.amount_in_tinybar);
    // Size and account limits are checked here, independently of whether the V1 quote itself is valid.
    const sizeReasons: string[] = candidate.reasons.filter(reason => reason.startsWith('provider_'));
    if (blockTime !== null && blockTime > nowNs) sizeReasons.push('invalid_block_time');
    else if (deadline === null || BigInt(deadline) * 1_000_000_000n <= nowNs) sizeReasons.push('stale_quote');
    if (amount + fee > BigInt(policy.max_total_debit_tinybar)) sizeReasons.push('spend_limit');
    if (!state) sizeReasons.push('treasury_balance_unavailable');
    else if (BigInt(state.hbar_tinybar) - amount - fee < BigInt(policy.reserve_floor_tinybar)) {
      sizeReasons.push('hbar_reserve_floor');
    }
    if (quote && (reserveHbar < BigInt(policy.min_whbar_reserve_tinybar) ||
        reserveUsdc < BigInt(policy.min_usdc_reserve_atomic))) sizeReasons.push('insufficient_pool_liquidity');

    const v1Out = quote && typeof observation.quotes !== 'string'
      ? BigInt(observation.quotes.find(q => q.quoted_in_tinybar === candidate.amount_in_tinybar)!.quoted_out_usdc_atomic)
      : null;
    const v2Raw = v2?.quotes[candidate.amount_in_tinybar];
    const v2Out = v2Raw === undefined ? null : BigInt(v2Raw);
    const divergence = v1Out !== null && v2Out !== null && v1Out > 0n && v2Out > 0n
      ? ceilDiv((v1Out > v2Out ? v1Out - v2Out : v2Out - v1Out) * 10_000n, v1Out > v2Out ? v1Out : v2Out) : null;

    return venues.map(venue => {
      const out = venue === 'saucerswap-v1' ? v1Out : v2Out;
      const venueReasons: string[] = venue === 'saucerswap-v1'
        ? candidate.reasons.filter(reason => V1_QUOTE_REASONS.has(reason))
        : out === null ? [typeof observation.v2 === 'string' ? observation.v2 : 'venue_quote_unavailable'] : [];
      // Expected network fee for this venue's gas limit; without a gas price, the policy cap is assumed.
      const gasFee = gasPrice === null ? fee : BigInt(VENUES[venue].gas) * BigInt(gasPrice);
      if (gasFee > fee) venueReasons.push('network_fee_cap');
      let estimate = null;
      if (out !== null && quote) {
        const minOut = ceilDiv(out * (10_000n - slip), 10_000n);
        const net = minOut - toUsdc(gasFee);
        // Cost against the venue's own mid price, its fee included; impact is that cost minus the fee.
        const mid = venue === 'saucerswap-v2' && v2 ? v2Mid(amount, BigInt(v2.sqrt_price_x96))
          : amount * reserveUsdc / reserveHbar;
        const costBps = mid > out ? ceilDiv((mid - out) * 10_000n, mid) : 0n;
        const impactBps = costBps > BigInt(VENUES[venue].fee_bps) ? costBps - BigInt(VENUES[venue].fee_bps) : 0n;
        estimate = {
          quoted_out_usdc_atomic: out.toString(),
          minimum_out_usdc_atomic: minOut.toString(),
          network_fee_tinybar: gasFee.toString(),
          net_at_limits_usdc_atomic: net.toString(),
          cost_vs_mid_bps: Number(costBps),
          price_impact_bps: Number(impactBps),
          venue_divergence_bps: divergence === null ? null : Number(divergence),
        };
        if (out === 0n || net < BigInt(policy.min_net_usdc_atomic)) venueReasons.push('net_below_floor');
        if (impactBps > BigInt(policy.max_price_impact_bps)) venueReasons.push('price_impact_limit');
      }
      if (divergence !== null && divergence > MAX_VENUE_DIVERGENCE_BPS) venueReasons.push('venue_price_divergence');
      if (deficit !== null && deficit <= 0n) venueReasons.push('usdc_target_met');
      if (events && !(eventsAge >= 0 && eventsAge <= MAX_EVENTS_AGE_MS)) venueReasons.push('market_events_stale');
      if (posture?.level === 'halt') venueReasons.push('market_event_halt');
      // Without a USDC shortfall a swap is discretionary, and a cautious market is no time for it.
      else if (posture?.defer_discretionary && !ownerApproved && (deficit === null || deficit <= 0n)) {
        venueReasons.push('deferred_by_market_events');
      }
      const reasons = [...new Set([...sizeReasons, ...venueReasons, ...blockers])];
      return {
        option: `${venue.replace('-', '_')}_hbar_to_usdc`,
        venue,
        contract: VENUES[venue].router,
        amount_in_tinybar: candidate.amount_in_tinybar,
        need_based: candidate.amount_in_tinybar === need?.amount_in_tinybar,
        status: reasons.length ? 'blocked' : 'eligible',
        reasons: reasons.length ? reasons : ['policy_limits_met'],
        estimate,
      };
    });
  });

  // Size: with a USDC target, the smallest eligible size whose guaranteed output covers the shortfall;
  // otherwise the smallest eligible size. Venue: the higher guaranteed output for that size.
  const eligible = options.filter(option => option.status === 'eligible');
  const covers = (option: typeof options[number]) =>
    deficit === null || BigInt(option.estimate!.minimum_out_usdc_atomic) >= deficit;
  const pool = eligible.some(covers) ? eligible.filter(covers) : eligible;
  const smallest = pool.reduce<bigint | null>((min, option) =>
    min === null || BigInt(option.amount_in_tinybar) < min ? BigInt(option.amount_in_tinybar) : min, null);
  const contenders = pool.filter(option => smallest !== null && BigInt(option.amount_in_tinybar) === smallest)
    .sort((a, b) => Number(BigInt(b.estimate!.net_at_limits_usdc_atomic) - BigInt(a.estimate!.net_at_limits_usdc_atomic)));
  const chosen = contenders[0];
  // Best execution compares guaranteed output net of each venue's own network fee, among eligible venues only.
  const runnerUp = contenders[1];

  const intent = chosen && deadline !== null && state && quote ? {
    scope: source,
    action: 'swap_exact_hbar_for_usdc',
    venue: chosen.venue,
    network: route.network,
    router: VENUES[chosen.venue].router,
    pool: VENUES[chosen.venue].pool,
    input_asset: route.input_asset,
    output_asset: route.output_asset,
    amount_in_tinybar: chosen.amount_in_tinybar,
    maximum_network_fee_tinybar: policy.max_network_fee_tinybar,
    maximum_total_debit_tinybar: (BigInt(chosen.amount_in_tinybar) + fee).toString(),
    minimum_out_usdc_atomic: chosen.estimate!.minimum_out_usdc_atomic,
    recipient: account,
    deadline_unix_s: deadline,
    quote_block_hash: quote.block_hash,
    payer_account: account,
    recipient_evm: state.evm_address,
  } : null;

  const why = [];
  if (chosen) {
    why.push(deficit !== null && covers(chosen) ? 'covers_usdc_shortfall' : 'smallest_eligible_amount');
    if (deficit !== null && !covers(chosen)) why.push('partial_cover');
    if (posture?.execute_before && deficit !== null && deficit > 0n) why.push('execute_before_event');
    if (posture?.level === 'cautious') why.push('tightened_by_market_events');
    why.push(runnerUp ? 'best_execution_across_venues' : 'only_eligible_venue', 'owner_approval_required');
  }
  const report = {
    kind: 'treasury_agent_decision_v1',
    source,
    evaluated_at: new Date(nowMs).toISOString(),
    network: route.network,
    block: quote && { number: quote.block_number, hash: quote.block_hash, timestamp: quote.block_timestamp },
    pool: quote && { whbar_reserve_tinybar: quote.whbar_reserve_tinybar, usdc_reserve_atomic: quote.usdc_reserve_atomic },
    account: state ?? { account, failure: observation.account },
    objective: need,
    decision: intent ? 'proposal' : 'hold',
    selected: intent ? `${chosen!.option}:${intent.amount_in_tinybar}` : 'hold',
    reasons: intent ? why : [...new Set(options.flatMap(option => option.reasons))].sort(),
    best_execution: intent && runnerUp ? {
      chosen: chosen!.venue, alternative: runnerUp.venue,
      gain_usdc_atomic: (BigInt(chosen!.estimate!.net_at_limits_usdc_atomic) -
        BigInt(runnerUp.estimate!.net_at_limits_usdc_atomic)).toString(),
    } : null,
    options: [
      { option: 'hold', status: 'available', reasons: posture?.level === 'halt' ? ['market_event_halt']
        : deficit !== null && deficit <= 0n ? ['usdc_target_met'] : ['no_spend'],
        limits: 'keeps HBAR; no USDC working capital' },
      ...options,
      bonzoOption(observation),
    ],
    operator_policy: operatorPolicy,
    effective_policy: events ? policy : null,
    market_events: events,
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

const usdc = (atomic: string | null | undefined) => atomic == null ? '—'
  : (Number(BigInt(atomic)) / 1e6).toFixed(6);
const hbar = (tinybar: string) => (Number(BigInt(tinybar)) / 1e8).toString();

// A plain-text view of the decision for an operator or a demo; the JSON evidence stays the record.
export function explain(evidence: ReturnType<typeof decideTreasury>) {
  const { report } = evidence;
  const lines = [
    `NograOS treasury · ${report.network} · block ${report.block?.number ?? '—'} · ${report.evaluated_at}`,
    `Account ${report.account.account}: ${'hbar_tinybar' in report.account ? hbar(report.account.hbar_tinybar) + ' HBAR, ' +
      usdc(report.account.usdc_atomic) + ' USDC' : 'unavailable'}`,
  ];
  if (report.market_events) {
    const { posture, signals, price } = report.market_events;
    lines.push(`Market: ${posture.level.toUpperCase()}` + (posture.reasons.length ? ` (${posture.reasons.join(', ')})` : '') +
      (price?.move_24h_bps != null ? ` · HBAR 1h ${(price.move_1h_bps! / 100).toFixed(2)}% · 24h ${(price.move_24h_bps / 100).toFixed(2)}%` : ''));
    const market = report.market_events.market;
    if (market) {
      const pct = (value: number | null) => value === null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(1)}%`;
      const usd = (value: number | null) => value === null ? '—' : value.toFixed(4);
      lines.push(`  crypto 24h: BTC ${pct(market.btc_24h_pct)} · ETH ${pct(market.eth_24h_pct)} · total ${pct(market.total_cap_24h_pct)}` +
        ` · Fear & Greed ${market.fear_greed ?? '—'} · USDC ${usd(market.usdc_usd)} · USDT ${usd(market.usdt_usd)}`);
    }
    for (const signal of signals.filter(signal => signal.severity !== 'ignored' && signal.severity !== 'info').slice(0, 6)) {
      lines.push(`  ${signal.severity === 'critical' ? '!!' : ' !'} ${signal.title} [${signal.rule}]`);
    }
    const macro = signals.find(signal => signal.rule === 'macro_event_upcoming');
    if (macro && !posture.execute_before) lines.push(`  next macro event: ${macro.title} at ${macro.starts_at}`);
    if (posture.execute_before) lines.push(`  next known event: ${posture.execute_before.signal} at ${posture.execute_before.starts_at}`);
    if (posture.avoid_nodes.length) lines.push(`  submission avoids nodes ${posture.avoid_nodes.join(', ')}`);
    const tightened = report.effective_policy ? (['max_slippage_bps', 'max_price_impact_bps', 'intent_ttl_seconds'] as const)
      .filter(field => report.effective_policy![field] < report.operator_policy[field])
      .map(field => `${field} ${report.operator_policy[field]}→${report.effective_policy![field]}`) : [];
    if (tightened.length) lines.push(`  limits tightened: ${tightened.join(', ')}`);
    if (posture.level === 'halt') lines.push('  every swap is held until the posture clears');
  }
  if (report.objective) {
    lines.push(`Target ${usdc(report.objective.target_usdc_atomic)} USDC · shortfall ${usdc(report.objective.deficit_usdc_atomic)}` +
      (report.objective.amount_in_tinybar ? ` · needs about ${hbar(report.objective.amount_in_tinybar)} HBAR` : ''));
  }
  lines.push('', 'Option                         Size HBAR   Min USDC     Net USDC   Cost bps  Status    Reasons');
  for (const option of report.options) {
    const o = option as { option: string; amount_in_tinybar?: string; status: string; reasons: string[];
      estimate?: { minimum_out_usdc_atomic: string; net_at_limits_usdc_atomic: string; cost_vs_mid_bps: number } | null;
      need_based?: boolean };
    const chosen = report.intent && o.amount_in_tinybar === report.intent.amount_in_tinybar &&
      o.option.startsWith(report.intent.venue.replace('-', '_'));
    lines.push([
      ((chosen ? '▶ ' : '  ') + o.option + (o.need_based ? ' *' : '')).padEnd(31),
      (o.amount_in_tinybar ? hbar(o.amount_in_tinybar) : '—').padStart(9),
      usdc(o.estimate?.minimum_out_usdc_atomic).padStart(10),
      usdc(o.estimate?.net_at_limits_usdc_atomic).padStart(12),
      String(o.estimate?.cost_vs_mid_bps ?? '—').padStart(9),
      ' ' + (chosen ? 'SELECTED' : o.status).padEnd(9),
      o.reasons.join(', '),
    ].join(' '));
  }
  lines.push('');
  if (report.intent) {
    lines.push(`Decision: swap ${hbar(report.intent.amount_in_tinybar)} HBAR on ${report.intent.venue} ` +
      `for at least ${usdc(report.intent.minimum_out_usdc_atomic)} USDC (${report.reasons.join(', ')}).`);
    if (report.best_execution) {
      lines.push(`Best execution: ${report.best_execution.chosen} beats ${report.best_execution.alternative} by ` +
        `${usdc(report.best_execution.gain_usdc_atomic)} USDC guaranteed.`);
    }
    lines.push(`Approve with: node treasury-executor.ts approve EVIDENCE.json ${report.intent_sha256!.slice(0, 12)}`);
  } else {
    lines.push(`Decision: hold (${report.reasons.join(', ')}).`);
  }
  if (report.objective) lines.push('* sized by the agent from the USDC shortfall');
  return lines.join('\n');
}

function parseArgs(args: string[]) {
  const options: { target?: string; every?: number; out?: string; events?: boolean; calendar?: string } = {};
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--events') options.events = true;
    else if (flag === '--target-usdc' || flag === '--every' || flag === '--out' || flag === '--calendar') {
      const value = args[++index];
      if (value === undefined) throw new RangeError();
      if (flag === '--target-usdc') {
        if (!/^(?:0|[1-9]\d{0,17})$/.test(value)) throw new RangeError();
        options.target = value;
      } else if (flag === '--every') {
        if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) < 15) throw new RangeError();
        options.every = Number(value);
      } else if (flag === '--calendar') {
        options.events = true;
        options.calendar = value;
      } else options.out = value;
    } else rest.push(flag);
  }
  return { options, rest };
}

async function decideLive(policy: Policy, account: string, amounts: string[], target?: string,
  scan?: { calendar?: string }) {
  const events = scan ? await scanMarketEvents(Date.now(), { calendar: scan.calendar }) : null;
  const limits = tightenPolicy(policy, events);
  const observation = await observeTreasury(account, amounts, undefined, fetch, 8_000,
    { targetUsdcAtomic: target, slippageBps: limits.max_slippage_bps, maxNetworkFeeTinybar: policy.max_network_fee_tinybar });
  return decideTreasury(policy, account, amounts, observation, 'mainnet_read_only', Date.now(), { events });
}

const usage = `Usage:
  node treasury-agent.ts decide POLICY.json ACCOUNT_ID [--target-usdc ATOMIC] [--events] [--calendar EVENTS.json] [AMOUNT_TINYBAR ...]
  node treasury-agent.ts explain EVIDENCE.json
  node treasury-agent.ts watch POLICY.json ACCOUNT_ID --every SECONDS --out EVIDENCE.json [--target-usdc ATOMIC] [--events] [AMOUNT ...]`;

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'explain') {
      if (args.length !== 1) throw new RangeError();
      const evidence = JSON.parse(readFileSync(args[0], 'utf8'));
      if (!verifyEvidence(evidence)) throw new RangeError('evidence_hash_mismatch');
      console.log(explain(evidence));
    } else if (command === 'decide' || command === 'watch') {
      const { options, rest: [policyFile, account, ...requested] } = parseArgs(args);
      if (!policyFile || !isCanonicalAccountId(account) || (command === 'watch') !== (options.every !== undefined) ||
          (command === 'watch' && !options.out)) throw new RangeError();
      const policy = readPolicy(readEstimateFile(policyFile));
      const amounts = requested.length ? requested : [policy.amount_in_tinybar];
      if (amounts.length > (options.target ? 3 : 4) || !amounts.every(positiveTinybar) ||
          new Set(amounts).size !== amounts.length) throw new RangeError();
      if (command === 'decide') {
        const evidence = await decideLive(policy, account, amounts, options.target,
          options.events ? { calendar: options.calendar } : undefined);
        console.log(JSON.stringify(evidence, null, 2));
        process.exitCode = evidence.report.intent ? 0 : 1;
      } else {
        // Observe on an interval and stop at the first proposal; the owner still has to approve it.
        for (;;) {
          const evidence = await decideLive(policy, account, amounts, options.target,
          options.events ? { calendar: options.calendar } : undefined);
          const { report } = evidence;
          console.log(`${report.evaluated_at} block ${report.block?.number ?? '—'}` +
            (report.market_events ? ` market ${report.market_events.posture.level}` : '') + ` ${report.decision}: ` +
            (report.intent ? report.selected : report.reasons.join(', ')));
          if (report.intent) {
            writeFileSync(options.out!, JSON.stringify(evidence, null, 2) + '\n');
            console.log('\n' + explain(evidence));
            break;
          }
          await new Promise(resolve => setTimeout(resolve, options.every! * 1000));
        }
      }
    } else throw new RangeError();
  } catch (error) {
    console.error(error instanceof RangeError && error.message === 'evidence_hash_mismatch'
      ? JSON.stringify({ error: 'evidence_hash_mismatch' }) : usage);
    process.exitCode = 2;
  }
}
