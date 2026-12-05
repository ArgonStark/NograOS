#!/usr/bin/env node
// Read-only offline verifier for treasury_agent_decision_v1 evidence (PR191). No network, no env, no signing.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const MIRROR = 'https://mainnet-public.mirrornode.hedera.com';
const MAX_EVENTS_AGE_MS = 10 * 60_000, MAX_SKEW_MS = 60_000, MAX_ARTIFACT_AGE_MS = 10 * 60_000;
const HEDERA_GENESIS_S = 1568411616n; // first mainnet blocks, Sept 2019; earlier timestamps are fabricated
const sha256 = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail = (code, detail) => {
  console.log(JSON.stringify({ valid: false, error: code, detail: detail ?? null }));
  process.exit(1);
};
const need = (cond, code, detail) => {
  if (!cond) fail(code, detail);
};
const isUint = (s) => typeof s === 'string' && /^(0|[1-9]\d*)$/.test(s);
const isAcct = (s) => typeof s === 'string' && /^0\.0\.(0|[1-9]\d{0,18})$/.test(s);
const tsNs = (s) => {
  const m = /^(\d{10})\.(\d{9})$/.exec(s ?? '');
  return m ? BigInt(m[1]) * 10n ** 9n + BigInt(m[2]) : null;
};

const [file, account, mode, blockFile] = process.argv.slice(2);
const recorded = mode === '--recorded-block';
if (!file || !isAcct(account) || (recorded ? !blockFile || process.argv.length !== 6 : process.argv.length !== 4)) {
  console.error('Usage: node verify-leader-treasury.mjs EVIDENCE ACCOUNT [--recorded-block MIRROR_BLOCK]');
  process.exit(2);
}
function boundedFile(path) {
  const b = readFileSync(path);
  if (b.length > 1536 * 1024) throw Error();
  return JSON.parse(b.toString('utf8'));
}
let ev;
try {
  ev = boundedFile(file);
} catch {
  fail('unreadable_evidence');
}
const r = ev?.report, nowMs = Date.now();

// 1. Self-recomputable hashes, exactly as treasury-agent.ts defines them (JSON.stringify in parsed key order).
need(r && r.kind === 'treasury_agent_decision_v1', 'wrong_kind');
need(typeof ev.evidence_sha256 === 'string' && /^[0-9a-f]{64}$/.test(ev.evidence_sha256), 'evidence_sha256_format');
need(ev.evidence_sha256 === sha256(r), 'evidence_hash_mismatch');
need(r.intent_sha256 === (r.intent ? sha256(r.intent) : null), 'intent_hash_mismatch');

// 2. Source, account, freshness of the artifact at the current time.
need(r.source === 'mainnet_read_only', 'not_mainnet_observation', r.source);
need(r.network === 'hedera:mainnet', 'network_mismatch');
need(
  r.account && typeof r.account === 'object' && r.account.account === account,
  'account_mismatch',
  r.account?.account,
);
need(!('failure' in r.account) && isUint(r.account.hbar_tinybar), 'account_observation_unavailable', r.account.failure);
need(typeof r.account.usdc_associated === 'boolean', 'usdc_association_unobserved');
const evalMs = Date.parse(r.evaluated_at);
need(Number.isFinite(evalMs) && new Date(evalMs).toISOString() === r.evaluated_at, 'evaluated_at_format');
need(evalMs <= nowMs + MAX_SKEW_MS, 'evaluated_in_future');
need(recorded || nowMs - evalMs <= MAX_ARTIFACT_AGE_MS, 'artifact_stale', {
  age_s: Math.round((nowMs - evalMs) / 1000),
});

// 3. Pinned Mainnet block: plausible, not synthetic, not after evaluation.
const b = r.block;
need(b && Number.isSafeInteger(b.number) && b.number > 0, 'block_unavailable');
need(typeof b.hash === 'string' && /^0x[0-9a-f]{96}$/i.test(b.hash), 'block_hash_invalid_or_synthetic');
const bNs = tsNs(b.timestamp);
need(bNs !== null && bNs / 10n ** 9n >= HEDERA_GENESIS_S, 'block_timestamp_invalid');
need(bNs <= BigInt(evalMs) * 1_000_000n + BigInt(MAX_SKEW_MS) * 1_000_000n, 'block_after_evaluation');
need(
  r.pool && isUint(r.pool.whbar_reserve_tinybar) && isUint(r.pool.usdc_reserve_atomic) &&
    r.pool.whbar_reserve_tinybar !== '0' && r.pool.usdc_reserve_atomic !== '0',
  'pool_reserves_invalid',
);
const pol = r.effective_policy ?? r.operator_policy;
need(pol && Number.isFinite(pol.max_quote_age_seconds), 'policy_missing');
const blockAgeS = Number((BigInt(evalMs) * 1_000_000n - bNs) / 10n ** 9n);
const reasons = Array.isArray(r.reasons) ? r.reasons : fail('reasons_missing');
need(
  pol.max_quote_age_seconds > 0 && pol.max_quote_age_seconds <= 120 && blockAgeS <= pol.max_quote_age_seconds,
  'quote_stale_without_hold',
  { block_age_s: blockAgeS },
);

if (recorded) {
  let independentlyRetrieved;
  try {
    independentlyRetrieved = boundedFile(blockFile);
  } catch {
    fail('unreadable_mirror_block');
  }
  need(
    independentlyRetrieved.number === b.number && independentlyRetrieved.hash === b.hash &&
      independentlyRetrieved.timestamp?.to === b.timestamp,
    'recorded_block_mismatch',
  );
} else {
  need(nowMs - Number(b.timestamp) * 1000 <= pol.max_quote_age_seconds * 1000, 'market_quote_expired');
}

// 4. Market events (covered by evidence_sha256; no separate hash is recomputable offline).
const me = r.market_events;
if (me) {
  const sMs = Date.parse(me.scanned_at);
  need(Number.isFinite(sMs) && sMs <= evalMs + MAX_SKEW_MS, 'events_time_invalid');
  need(evalMs - sMs <= MAX_EVENTS_AGE_MS || reasons.includes('market_events_stale'), 'events_stale_without_hold');
  need(
    Array.isArray(me.sources) && me.posture && ['normal', 'cautious', 'halt'].includes(me.posture.level),
    'events_shape',
  );
  need(me.posture.level !== 'halt' || r.decision === 'hold', 'halt_posture_not_held');
  need(
    me.operator_calendar_sha256 === undefined || /^[0-9a-f]{64}$/.test(me.operator_calendar_sha256),
    'calendar_hash_format',
  );
}

// 5. Decision consistency: proposal or honest hold.
const opts = Array.isArray(r.options) ? r.options : fail('options_missing');
const swaps = opts.filter((o) => typeof o.venue === 'string');
need(swaps.length > 0, 'no_swap_options_evaluated');
if (r.decision === 'hold') {
  need(r.intent === null && r.intent_sha256 === null && r.selected === 'hold', 'hold_with_intent');
  const union = [...new Set(swaps.flatMap((o) => o.reasons))].sort();
  need(JSON.stringify(union) === JSON.stringify(reasons), 'hold_reasons_mismatch');

  if (!r.account.usdc_associated) need(reasons.includes('usdc_not_associated'), 'association_not_reflected');
} else {
  need(r.decision === 'proposal' && r.intent, 'unknown_decision', r.decision);
  const i = r.intent;
  need(i.scope === 'mainnet_read_only' && i.network === r.network, 'intent_scope');
  need(
    i.recipient === account && i.payer_account === account && i.recipient_evm === r.account.evm_address,
    'intent_account',
  );
  need(i.quote_block_hash === b.hash, 'intent_block_mismatch');
  need(r.account.usdc_associated === true && !r.account.usdc_frozen, 'proposal_without_usdc_link');
  need(
    isUint(i.amount_in_tinybar) && isUint(i.maximum_network_fee_tinybar) &&
      BigInt(i.amount_in_tinybar) + BigInt(i.maximum_network_fee_tinybar) === BigInt(i.maximum_total_debit_tinybar),
    'intent_debit',
  );
  need(
    Number.isSafeInteger(i.deadline_unix_s) && i.deadline_unix_s * 1000 > (recorded ? evalMs : nowMs),
    'intent_expired',
  );
  const o = swaps.find((x) => x.venue === i.venue && x.amount_in_tinybar === i.amount_in_tinybar);
  need(
    o && o.status === 'eligible' && o.estimate?.minimum_out_usdc_atomic === i.minimum_out_usdc_atomic,
    'intent_option_mismatch',
  );
  need(r.selected === `${o.option}:${i.amount_in_tinybar}`, 'selected_mismatch');
  need(reasons.includes('owner_approval_required'), 'owner_approval_missing');
}

console.log(JSON.stringify(
  {
    valid: true,
    mode: recorded ? 'archived_decision_with_matching_block_file' : 'fresh_review',
    decision: r.decision,
    action: r.intent ? `owner may review ${r.selected}; this verifier never signs or builds transactions` : 'hold',
    reasons,
    account: {
      id: account,
      hbar_tinybar: r.account.hbar_tinybar,
      usdc_atomic: r.account.usdc_atomic ?? null,
      usdc_associated: r.account.usdc_associated,
      usdc_frozen: r.account.usdc_frozen ?? null,
    },
    objective: r.objective ?? null,
    network: r.network,
    source: r.source,
    evaluated_at: r.evaluated_at,
    block: {
      number: b.number,
      hash: b.hash,
      timestamp: b.timestamp,
      age_at_evaluation_s: blockAgeS,
      mirror_url: `${MIRROR}/api/v1/blocks/${b.number}`,
    },
    pool: r.pool,
    market_posture: me?.posture?.level ?? null,
    intent_sha256: r.intent_sha256,
    evidence_sha256: ev.evidence_sha256,
    self_recomputed: [
      'evidence_sha256 = sha256(JSON.stringify(report))',
      'intent_sha256 = sha256(JSON.stringify(intent))',
    ],
    independently_queryable: [
      'block.number/hash/timestamp via mirror_url',
      'pool reserves via eth_call at pinned block',
      'account balance and USDC association via mirror /api/v1/accounts',
    ],
    limitations: [
      'offline: block hash, timestamp, reserves and account state are format/consistency checked, not confirmed against Mainnet',
      'evidence_sha256 proves integrity only; anyone can recompute it for fabricated content (no signature or attestation)',
      'operator_calendar_sha256 cannot be recomputed without the calendar file',
      'market event signals and off-chain sources are not re-fetched; posture is taken as recorded',
      'A recorded review compares the supplied block file. Obtain that file independently from the displayed Mainnet Mirror URL.',
    ],
    wallet_signing: false,
  },
  null,
  2,
));
