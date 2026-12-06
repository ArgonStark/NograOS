import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideTreasury, verifyEvidence, tightenPolicy, sha256 } from '../treasury-agent.ts';
import { readPolicy } from '../treasury-decision.ts';
import { VENUES } from '../treasury-venues.ts';
import { observeTreasury } from '../treasury-observer.ts';
import { scanMarketEvents } from '../treasury-events.ts';
import { previousEvents } from '../treasury-events-cache.ts';

export const base = fileURLToPath(new URL('.', import.meta.url));
export const account = '0.0.10976483';
export const evm = '0xba352eb479b3daa58a84fb3dbc1a2d1068b540e3';
export const target = '1500000';
export const terms = readPolicy(
  JSON.stringify({
    ...JSON.parse(readFileSync(join(base, '../examples/treasury-agent-policy.example.json'))),
    recipient: account,
    max_total_debit_tinybar: '3240000000',
    max_network_fee_tinybar: '90000000',
  }),
);
export function save(name, value) {
  const path = join(base, name);
  writeFileSync(path + '.new', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(path + '.new', path);
}
async function liveEvents() {
  const cache = join(base, 'snapshot.json');
  return (
    (existsSync(cache) && previousEvents(cache, account, Date.now())) || (await scanMarketEvents(Date.now()))
  );
}
export async function collectOne(amount) {
  const events = await liveEvents();
  const limits = tightenPolicy(terms, events);
  const observation = await observeTreasury(account, [amount], undefined, fetch, 8000, {
    targetUsdcAtomic: target,
    quoteTargetSize: false,
    slippageBps: limits.max_slippage_bps,
    maxNetworkFeeTinybar: terms.max_network_fee_tinybar,
  });
  return { events, observation };
}
export async function collect() {
  const events = await liveEvents();
  const limits = tightenPolicy(terms, events);
  const amounts = ['3080000000', '3085000000', '3090000000'];
  const observation = await observeTreasury(account, amounts, undefined, fetch, 8000, {
    targetUsdcAtomic: target,
    slippageBps: limits.max_slippage_bps,
    maxNetworkFeeTinybar: terms.max_network_fee_tinybar,
  });
  const value = {
    version: 1,
    network: 'hedera:mainnet',
    account,
    collected_at: Date.now(),
    observation,
    events,
  };
  save('snapshot.json', { value, sha256: sha256(value) });
  const evidence = decideTreasury(terms, account, amounts, observation, 'mainnet_read_only', Date.now(), {
    events,
  });
  if (!verifyEvidence(evidence) || evidence.report.account.evm_address?.toLowerCase() !== evm)
    throw Error('Wallet or evidence verification failed');
  return { observation, events, evidence };
}
export function checkBounds(evidence) {
  const r = evidence.report,
    i = r.intent;
  if (
    !verifyEvidence(evidence) ||
    r.source !== 'mainnet_read_only' ||
    r.decision !== 'proposal' ||
    !i ||
    i.network !== 'hedera:mainnet' ||
    !Object.hasOwn(VENUES, i.venue) ||
    i.router !== VENUES[i.venue].router ||
    i.payer_account !== account ||
    i.recipient_evm?.toLowerCase() !== evm ||
    BigInt(i.amount_in_tinybar) <= 0n ||
    BigInt(i.amount_in_tinybar) > 3100000000n ||
    BigInt(i.maximum_network_fee_tinybar) > 90000000n ||
    BigInt(i.maximum_total_debit_tinybar) > 3200000000n ||
    BigInt(i.minimum_out_usdc_atomic) < 1500000n ||
    !r.account.usdc_associated ||
    r.account.usdc_frozen ||
    r.objective?.target_usdc_atomic !== target
  )
    throw Error('Current decision does not meet the approved mission limits');
}
export async function assess() {
  const { evidence } = await collect();
  const r = evidence.report;
  const context = {
    funds_HBAR: Number(r.account.hbar_tinybar) / 1e8,
    goal_USDC: Number(target) / 1e6,
    owned_USDC: Number(r.account.usdc_atomic) / 1e6,
    USDC_associated: r.account.usdc_associated,
    owner_max_swap_HBAR: 31,
    owner_max_fee_HBAR: 1.4,
    required_reserve_HBAR: 10,
    market: r.market_events.posture.level,
    slippage_cap_bps: r.effective_policy.max_slippage_bps,
    pool_HBAR: Number(r.pool?.whbar_reserve_tinybar) / 1e8,
    pool_USDC: Number(r.pool?.usdc_reserve_atomic) / 1e6,
    available: r.options.map((o) => ({
      venue: o.venue || o.option,
      amount_HBAR: o.amount_in_tinybar ? Number(o.amount_in_tinybar) / 1e8 : null,
      status: o.status,
      reasons: o.reasons,
      protected_USDC: o.estimate ? Number(o.estimate.minimum_out_usdc_atomic) / 1e6 : null,
      estimated_network_fee_HBAR: o.estimate ? Number(o.estimate.network_fee_tinybar) / 1e8 : null,
      price_impact_bps: o.estimate?.price_impact_bps,
    })),
    guard_selection: r.selected,
    guard_reasons: r.reasons,
  };
  for (const o of context.available) {
    if (o.amount_HBAR === null) continue;
    o.cash_left_HBAR_after_max_fee = Number(
      (context.funds_HBAR - o.amount_HBAR - context.owner_max_fee_HBAR).toFixed(8),
    );
    o.meets_cash_reserve = o.cash_left_HBAR_after_max_fee >= context.required_reserve_HBAR;
    o.meets_USDC_target =
      o.protected_USDC !== null && context.owned_USDC + o.protected_USDC >= context.goal_USDC;
    o.choice = o.venue + ':' + Math.round(o.amount_HBAR * 1e8);
  }
  const sizes = [
    ...new Set(
      context.available
        .filter((o) => o.status === 'eligible' && o.meets_cash_reserve && o.meets_USDC_target)
        .map((o) => Math.round(o.amount_HBAR * 1e8)),
    ),
  ];
  const choices = ['HOLD', ...sizes.map((size) => 'ALLOCATE_' + size)];
  const modelFacts = {
    cash_now_HBAR: context.funds_HBAR,
    goal_USDC: context.goal_USDC,
    usdc_now: context.owned_USDC,
    required_cash_left_HBAR: 10,
    market: context.market,
    spend_limit_HBAR: 32.4,
    slippage_cap_bps: context.slippage_cap_bps,
    HOLD: { cash_left_HBAR: context.funds_HBAR, USDC_after: context.owned_USDC, network_fee_HBAR: 0 },
    choices: sizes.map((size) => {
      const venues = context.available
        .filter(
          (o) => o.status === 'eligible' && Math.round(o.amount_HBAR * 1e8) === size && o.meets_USDC_target,
        )
        .sort((a, b) => b.protected_USDC - a.protected_USDC);
      return {
        choice: 'ALLOCATE_' + size,
        amount_HBAR: size / 1e8,
        protected_USDC: venues[0].protected_USDC,
        after_fee_cap_HBAR: venues[0].cash_left_HBAR_after_max_fee,
        estimated_fee_HBAR: venues[0].estimated_network_fee_HBAR,
        eligible_venues: venues.map((o) => ({
          name: o.venue,
          protected_USDC: o.protected_USDC,
          impact_bps: o.price_impact_bps,
        })),
      };
    }),
    excluded: context.available
      .filter((o) => o.status === 'blocked' || o.meets_USDC_target === false)
      .map((o) => ({
        venue: o.venue,
        amount_HBAR: o.amount_HBAR,
        reasons: o.meets_USDC_target === false ? ['target_shortfall', ...o.reasons] : o.reasons,
      })),
  };
  const reasons = ['fund_working_capital', 'preserve_cash', 'venue_or_balance_guard', 'market_risk'];
  const schema = {
    type: 'object',
    properties: { choice: { enum: choices }, primary_reason: { enum: reasons } },
    required: ['choice', 'primary_reason'],
    additionalProperties: false,
  };
  const payload = {
    model: 'nogra-local',
    temperature: 0,
    max_tokens: 70,
    chat_template_kwargs: { enable_thinking: false },
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'treasury_allocation', strict: true, schema },
    },
    messages: [
      {
        role: 'system',
        content:
          'You are the treasury allocation decision maker. Choose whether to hold cash despite an outstanding USDC operating target, or allocate the smallest observed HBAR size whose protected USDC meets the target. The owner asks to minimize principal among target-covering sizes. Take market risk, actual estimated network fee, output protection, and resulting cash reserves into account. Both holding and allocating are legitimate. The execution engine selects the venue with the best protected net output for any size you choose. Do not rank venues yourself. If allocating, the primary reason is fund_working_capital. If holding, select the appropriate reason: preserve_cash, venue_or_balance_guard, or market_risk.',
      },
      { role: 'user', content: JSON.stringify(modelFacts) },
    ],
  };
  const response = await fetch('http://127.0.0.1:18097/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw Error('Local model unavailable');
  const data = await response.json(),
    choice = JSON.parse(data.choices[0].message.content);
  if (
    !choices.includes(choice.choice) ||
    !reasons.includes(choice.primary_reason) ||
    (choice.choice === 'HOLD') === (choice.primary_reason === 'fund_working_capital')
  )
    throw Error('Local model produced inconsistent typed rationale');
  const selected = context.available.find(
    (o) =>
      o.venue === r.intent?.venue && Math.round(o.amount_HBAR * 1e8) === Number(r.intent?.amount_in_tinybar),
  );
  const describe = {
    preserve_cash: 'Preserve liquid HBAR pending a later allocation decision.',
    market_risk: 'Hold cash under the current market posture.',
    venue_or_balance_guard: 'Current venue or balance constraints favor holding.',
  };
  choice.reason =
    choice.choice === 'HOLD'
      ? describe[choice.primary_reason]
      : 'Fund the USDC operating reserve. With ' +
        Number(choice.choice.slice(9)) / 1e8 +
        ' HBAR allocated, the execution guard selects ' +
        (selected?.venue || 'no venue') +
        (selected
          ? ' for at least ' +
            selected.protected_USDC +
            ' USDC. At the maximum network fee the wallet retains ' +
            selected.cash_left_HBAR_after_max_fee +
            ' HBAR against its 10 HBAR floor.'
          : '');
  let canSign = false;
  try {
    checkBounds(evidence);
    canSign = choice.choice === 'ALLOCATE_' + r.intent.amount_in_tinybar;
  } catch {}
  const result = {
    evidence,
    ai: { model: data.model, input_digest: sha256(payload), model_facts: modelFacts, choice, context },
    canSign,
    valid_until: r.intent?.deadline_unix_s || null,
    reviewed_at: new Date().toISOString(),
  };
  save('latest-model-review.json', result);
  save('model-block-' + r.block.number + '.json', result);
  return result;
}
if (import.meta.main) {
  const result = await assess();
  console.log(
    JSON.stringify(
      {
        block: result.evidence.report.block,
        canSign: result.canSign,
        decision: result.ai.choice,
        guard: result.evidence.report.decision,
        intent: result.evidence.report.intent,
      },
      null,
      2,
    ),
  );
}
