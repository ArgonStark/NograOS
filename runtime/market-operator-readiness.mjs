import { execFile } from 'node:child_process';
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';

const MAX_BYTES = 64 * 1024;
const DISCOVERY_MAX_AGE = 300;
const EXTRACTION_MAX_AGE = 15;
const HBAR = { network: 'hedera:mainnet', asset: '0.0.0' };
const PROFILES = new URL('../contracts/', import.meta.url);
const COMPUTE_PROJECTION = fileURLToPath(new URL('./compute_operator_evidence.py', import.meta.url));
const exec = promisify(execFile);
const evidenceKeys = ['extraction', 'extraction_recovery', 'inference_profile', 'inference_quote',
  'inference_recovery', 'csv_recovery', 'provider', 'sale_qualification'];
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const report = (state, reason, source = 'none') => ({ state, reason, source });
const missing = reason => report('missing', reason);
const invalid = source => report('error', 'invalid_observation', source);
const unix = value => Number.isSafeInteger(value) && value > 0;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const decode = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

function readJson(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('invalid_file');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MAX_BYTES) throw new Error('file_too_large');
    return decode(bytes.subarray(0, length));
  } finally { closeSync(fd); }
}

function inspect(input, key, now, run) {
  const entry = input[key];
  const source = input.scope === 'fixture' ? 'fixture' : 'operator_archive';
  if (entry === undefined) return missing(`${key}_not_supplied`);
  if (!record(entry) || !unix(entry.observed_at_unix_s) || entry.observed_at_unix_s > now) return invalid(source);
  if (entry.error === true && !Object.hasOwn(entry, 'report')) return report('error', 'source_command_failed', source);
  if (!record(entry.report) || Object.hasOwn(entry, 'error')) return invalid(source);
  return run(entry.report, source, entry.observed_at_unix_s);
}

function extractionCapacity(value, source, observed, now) {
  if (!['fixture', 'live_read_only'].includes(value.scope) || (value.scope === 'fixture' && source !== 'fixture')) {
    return invalid(source);
  }
  const gate = value.gates?.worker;
  if (gate === 'ready' && value.gates.order === 'ready') {
    return now - observed < EXTRACTION_MAX_AGE
      ? report('present', 'recent_order_capacity_check', source)
      : report('expired', 'saved_capacity_check_expired', source);
  }
  if (gate === 'not_checked' || gate === 'not_required_for_replay') {
    return value.gates.order === 'order_store_unavailable'
      ? report('error', 'order_store_unavailable', source) : report('missing', 'no_order_capacity_check', source);
  }
  if (['worker_not_enrolled', 'worker_heartbeat_unavailable', 'worker_offer_mismatch', 'order_capacity_unavailable'].includes(gate)) {
    return report('unavailable', gate, source);
  }
  return invalid(source);
}

function extractionGate(value, source, observed, now) {
  if (!['fixture', 'live_read_only'].includes(value.scope) || (value.scope === 'fixture' && source !== 'fixture')) {
    return invalid(source);
  }
  const gates = value.gates;
  if (value.ready === true && value.reason === 'ready' &&
      ['approval', 'release', 'catalog', 'health', 'order', 'worker', 'provider', 'transport']
        .every(gate => gates?.[gate] === 'ready')) {
    return now - observed < EXTRACTION_MAX_AGE
      ? report('present', 'saved_extraction_gates_ready', source)
      : report('expired', 'saved_extraction_gate_check_expired', source);
  }
  if (value.ready !== false || typeof value.reason !== 'string') return invalid(source);
  for (const [component, failure] of [['release', 'release_unavailable'], ['catalog', 'catalog_unavailable'],
    ['health', 'health_unavailable'], ['order', 'order_store_unavailable'], ['transport', 'provider_transport_unavailable']]) {
    if (gates?.[component] === failure) return report('error', failure, source);
  }
  if (['order_store_unavailable', 'config_unavailable', 'release_unavailable', 'health_unavailable', 'catalog_unavailable',
    'verify_evidence_unreadable', 'verifier_unavailable', 'verifier_timeout', 'provider_transport_unavailable',
    'invalid_configuration_or_database'].includes(value.reason)) return report('error', value.reason, source);
  if (['checkout_closed', 'order_not_approved_for_rollout', 'waiting_for_verify_evidence', 'waiting_for_pr94',
    'verify_evidence_mismatch', 'verifier_mismatch'].includes(value.reason)) return report('unavailable', value.reason, source);
  return report('unavailable', 'extraction_gate_closed', source);
}

function extractionVerifier(value, source, observed, now) {
  if (!['fixture', 'live_read_only'].includes(value.scope) || (value.scope === 'fixture' && source !== 'fixture')) {
    return invalid(source);
  }
  const gate = value.gates?.provider;
  if (gate === 'ready') return now - observed < EXTRACTION_MAX_AGE
    ? report('present', 'saved_same_order_verifier_check', source)
    : report('expired', 'saved_verifier_check_expired', source);
  if (['verify_evidence_unreadable', 'verifier_unavailable', 'verifier_timeout'].includes(gate)) {
    return report('error', gate, source);
  }
  if (['waiting_for_verify_evidence', 'waiting_for_pr94', 'not_checked'].includes(gate)) {
    return report('missing', gate, source);
  }
  if (['verify_evidence_mismatch', 'verifier_mismatch'].includes(gate)) return report('unavailable', gate, source);
  if (value.reason === 'invalid_configuration_or_database') return report('error', value.reason, source);
  return invalid(source);
}

function extractionRecovery(value, source) {
  if (value.scope !== 'live_read_only' || source !== 'operator_archive') return invalid(source);
  const stored = value.recovery;
  if (!stored) return value.reason === 'invalid_configuration_or_database'
    ? report('error', value.reason, source) : invalid(source);
  if (stored.payment === 'unknown' || stored.delivery === 'unknown') return report('error', 'order_store_unavailable', source);
  if (!['none', 'pending_reconciliation', 'settled'].includes(stored.payment) ||
      !['none', 'queued', 'running', 'delivered'].includes(stored.delivery)) return invalid(source);
  if (stored.payment === 'none' && stored.delivery === 'none') return report('missing', 'no_saved_attempt_or_delivery', source);
  return { ...report('present', 'saved_order_recovery_state', source), payment_state: stored.payment, delivery_state: stored.delivery };
}

function inferenceProfile(value, source) {
  if (value.scope !== 'loopback_profile_preflight') return invalid(source);
  if (value.status === 'blocked') {
    return value.reason === 'inference_profile_unavailable'
      ? report('missing', 'inference_opt_in_not_advertised', source)
      : report('error', 'inference_profile_check_failed', source);
  }
  return value.status === 'profile_ready' && value.service_id === 'text-inference' && value.mode === 'quote-only' &&
    value.quote_path === '/api/quotes' && value.result_path_template === '/api/orders/{order_id}/result' &&
    value.authorization === 'per-order-bearer' && value.purchase_enabled === false && value.public_invoke_enabled === false &&
    matches(/^[a-f0-9]{64}$/, value.catalog_sha256)
    ? report('present', 'staged_quote_only_profile', source === 'fixture' ? source : 'loopback_profile_archive') : invalid(source);
}

function inferenceCapacity(value, source, observed, now) {
  if (value.status === 'quote_expired') return report('expired', 'inference_quote_expired', source);
  if (['quote_rejected', 'over_budget'].includes(value.status)) return report('unavailable', 'inference_quote_denied', source);
  if (value.status === 'unavailable' && Number.isInteger(value.http_status) && value.http_status >= 500) {
    return report('error', 'inference_quote_upstream_failed', source);
  }
  if (value.status !== 'quoted' || !unix(value.quote?.deadline_unix_s)) return invalid(source);
  const capacity = value.inference_capacity;
  if (capacity?.state === 'available' && unix(capacity.valid_until_unix_s) &&
      capacity.valid_until_unix_s <= value.quote.deadline_unix_s &&
      capacity.valid_until_unix_s > observed && capacity.valid_until_unix_s <= observed + 15) {
    if (value.after_heartbeat_stopped?.state === 'unavailable' || capacity.valid_until_unix_s <= now) {
      return report('expired', 'inference_capacity_expired', source);
    }
    return { ...report('present', 'inference_capacity_observed', source), valid_until_unix_s: capacity.valid_until_unix_s };
  }
  if (['unavailable', 'too_large', 'checking'].includes(capacity?.state)) {
    return report('unavailable', `inference_${capacity.state}`, source);
  }
  return invalid(source);
}

function recovery(value, source, service) {
  if (source !== 'fixture' || value.deliveries !== 1 || value.wrong_bearer !== 404) return invalid(source);
  const completed = {
    extraction: value.scope === 'loopback_fixture' && value.receipt === 'fixture_replayed' &&
      value.rollback === 'challenge-only' && value.unsigned_challenge_http_status === 402 &&
      value.settle_calls === 1 && value.capacity_reservations === 1,
    inference: value.scope === 'loopback_inference_acceptance' && value.result_after_gateway_restart === 'delivered' &&
      value.same_quote_on_retry === true && value.model_runs === 1 && value.unsigned_and_signed_checkout === 503 &&
      value.checkout_upstream_calls === 0 && value.payment_scope === 'seeded_settlement_fixture',
    csv: value.scope === 'loopback_csv_acceptance' && value.result_replay === 'byte_identical' &&
      value.worker_runs === 1 && value.billing === 'unpaid_demo',
  }[service];
  if (!completed) return invalid(source);
  const result = report('present', 'private_recovery_rehearsed', source);
  return service === 'extraction' ? { ...result, unsigned_challenge_http_status: 402 } : result;
}

function provider(value, source, observed, now) {
  const proof = value.proof_levels;
  if (!['blocky402', 'amnt'].includes(value.provider) || value.network !== HBAR.network || value.asset !== HBAR.asset ||
      !unix(value.checked_at_unix_s) || value.checked_at_unix_s > observed || proof?.mirror_settlement !== 'not_checked' ||
      !['saved_file', 'live'].includes(value.discovery_source)) return invalid(source);
  if (value.discovery_source === 'saved_file') source = 'fixture';
  if (value.state === 'unavailable') return report('error', 'provider_discovery_unavailable', source);
  if (proof.public_discovery !== 'observed' || value.discovery_status !== 'matched') return invalid(source);
  if (now - value.checked_at_unix_s >= DISCOVERY_MAX_AGE) return report('expired', 'provider_observation_expired', source);
  if (value.state === 'advertised' && ['none', 'saved_response_rejected'].includes(proof.hosted_verify)) {
    return report('present', 'advertised_only', source);
  }
  if (value.state === 'native_hbar_verified' && proof.hosted_verify === 'saved_response_accepted' &&
      value.contract?.checked === true && Array.isArray(value.contract.mismatches) && value.contract.mismatches.length === 0 &&
      value.evidence?.accepted === true && value.evidence.basis === 'hosted_verify_response') {
    return report('present', 'saved_hosted_verify_report', source);
  }
  return invalid(source);
}

function saleQualification(value, source, observed) {
  if (source === 'fixture') return report('unavailable', 'fixture_is_not_mainnet_evidence', source);
  if (value.status === 'unqualified' && value.external_gross_atomic === null) {
    return report('unavailable', 'sale_not_qualified', source);
  }
  if (value.status !== 'qualified' || value.network !== HBAR.network || value.asset !== HBAR.asset || value.unit !== 'tinybar' ||
      !matches(/^0\.0\.[1-9][0-9]*@[1-9][0-9]*\.[0-9]{9}$/, value.transaction_id) ||
      !matches(/^[1-9][0-9]*\.[0-9]{9}$/, value.consensus_timestamp) ||
      Number(value.consensus_timestamp.split('.')[0]) > observed || !matches(/^[1-9][0-9]{0,18}$/, value.external_gross_atomic) ||
      typeof value.order_id !== 'string' || value.order_id.length === 0) return invalid(source);
  const [payer, start] = value.transaction_id.split('@');
  const detail = `${payer}-${start.replace('.', '-')}`;
  if (value.mirror_url !== `https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/${detail}?nonce=0&scheduled=false`) {
    return invalid(source);
  }
  return report('present', 'saved_mirror_qualification_report', source);
}

async function csvOffer(origin, manifest) {
  if (origin === undefined) return missing('csv_loopback_not_supplied');
  const url = URL.canParse(origin) && new URL(origin);
  if (!url || url.origin !== origin || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    return report('error', 'invalid_loopback_origin', 'loopback');
  }
  try {
    const response = await fetch(origin + '/api/csv-offer', {
      method: 'GET', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(2000),
    });
    if (!response.ok || response.status !== 200 || !response.body ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => {});
      return report('error', 'csv_offer_read_failed', 'loopback');
    }
    const bytes = [];
    let size = 0;
    // Break cancels the stream. The timeout covers headers and every chunk.
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BYTES) return report('error', 'csv_offer_read_failed', 'loopback');
      bytes.push(chunk);
    }
    const offer = decode(Buffer.concat(bytes));
    if (offer.version !== 2 || offer.service_id !== manifest.id || offer.billing !== 'unpaid_demo' ||
        !isDeepStrictEqual(offer.limits, manifest.input.limits) || offer.worker_timeout_seconds !== manifest.worker.max_seconds ||
        JSON.stringify(offer.output_fields) !== '["headers","column_count","row_count"]' ||
        !matches(/^[1-9][0-9]{0,18}$/, offer.price_tinybar) ||
        !Number.isSafeInteger(offer.executor_timeout_seconds) || offer.executor_timeout_seconds < offer.worker_timeout_seconds ||
        !Number.isSafeInteger(offer.min_remaining_seconds) || offer.min_remaining_seconds <= offer.executor_timeout_seconds) {
      return report('error', 'csv_offer_contract_mismatch', 'loopback');
    }
    return { ...report('present', 'private_unpaid_offer', 'loopback'), price_tinybar: offer.price_tinybar,
      limits: manifest.input.limits, min_remaining_seconds: offer.min_remaining_seconds };
  } catch { return report('error', 'csv_offer_read_failed', 'loopback'); }
}

async function computeEvidence(file) {
  const empty = { version: 1, scope: 'private_compute_qa', purchase_enabled: false, start_authorized: false,
    realized_cost_tinybar: null, leases: [] };
  if (file === undefined) return { ...empty, status: 'missing', reason: 'no_compute_evidence' };
  try {
    const { stdout } = await exec('python3', ['-E', '-s', '-B', COMPUTE_PROJECTION, file], {
      timeout: 3000, maxBuffer: MAX_BYTES, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });
    return JSON.parse(stdout);
  } catch {
    return { ...empty, status: 'error', reason: 'compute_projection_unavailable' };
  }
}

async function main() {
  const { values } = parseArgs({ options: { evidence: { type: 'string' }, 'csv-origin': { type: 'string' },
    'compute-evidence': { type: 'string' } } });
  const input = values.evidence === undefined ? { version: 1, scope: 'operator_archive' } : readJson(values.evidence);
  if (!record(input) || input.version !== 1 || !['fixture', 'operator_archive'].includes(input.scope) ||
      Object.keys(input).some(key => !['version', 'scope', ...evidenceKeys].includes(key))) throw new Error('invalid_evidence');

  const catalog = readJson(fileURLToPath(new URL('services.json', PROFILES)));
  const [csv] = readJson(fileURLToPath(new URL('csv-summary.service.json', PROFILES))).services;
  const [extraction, inference] = ['evidence-extraction', 'text-inference'].map(id => catalog.services.filter(row => row.id === id));
  if (catalog.version !== 1 || [extraction, inference].some(rows => rows.length !== 1 ||
      rows[0].purchase_enabled !== false || rows[0].public_invoke_enabled !== false) ||
      extraction[0].public_quote?.unsigned_challenge?.accepts_payment_signatures !== false ||
      extraction[0].public_quote.mode !== 'quote-only' || csv.id !== 'csv-summary' || csv.status !== 'local' ||
      csv.purchase_enabled !== false || csv.public_invoke_enabled !== false || catalog.services.some(row => row.id === csv.id)) {
    throw new Error('catalog_contract_changed');
  }
  const now = Math.floor(Date.now() / 1000);
  const check = (key, run) => inspect(input, key, now, run);
  const recovered = (key, service) => check(key, (value, source) => recovery(value, source, service));
  const [localCsv, compute] = await Promise.all([csvOffer(values['csv-origin'], csv), computeEvidence(values['compute-evidence'])]);
  const csvRecovery = recovered('csv_recovery', 'csv');
  const v1Recovery = input.scope === 'operator_archive' && input.extraction_recovery === undefined
    ? check('extraction', extractionRecovery) : recovered('extraction_recovery', 'extraction');
  const disabled = reason => report('disabled', reason, 'repository_contract');
  const services = [
    { service_id: 'evidence-extraction', order_version: 1, catalog_mode: 'quote_only',
      quote: report('declared', 'public_quote_unsigned_challenge', 'repository_contract'),
      capacity: check('extraction', (value, source, observed) => extractionCapacity(value, source, observed, now)),
      result_recovery: v1Recovery, payment_mode: 'challenge_only',
      activation_gate: check('extraction', (value, source, observed) => extractionGate(value, source, observed, now)),
      verifier_gate: check('extraction', (value, source, observed) => extractionVerifier(value, source, observed, now)),
      provider: check('provider', (value, source, observed) => provider(value, source, observed, now)),
      settlement: check('sale_qualification', saleQualification), purchase: disabled('owner_review_and_checkout_gate_required') },
    { service_id: 'text-inference', order_version: 2, catalog_mode: 'local', payment_mode: 'disabled',
      quote: check('inference_profile', inferenceProfile),
      capacity: check('inference_quote', (value, source, observed) => inferenceCapacity(value, source, observed, now)),
      result_recovery: recovered('inference_recovery', 'inference'), activation_gate: disabled('inference_checkout_503'),
      settlement: disabled('inference_checkout_503'),
      purchase: disabled('inference_checkout_503') },
    { service_id: 'csv-summary', order_version: 2, catalog_mode: 'private', payment_mode: 'unpaid_demo', quote: localCsv,
      capacity: csvRecovery.state === 'present' ? report('present', 'fixed_worker_rehearsed', 'fixture') :
        missing('offer_does_not_measure_worker_capacity'), result_recovery: csvRecovery,
      activation_gate: disabled('private_unpaid_demo'),
      settlement: disabled('private_unpaid_demo'), purchase: disabled('private_unpaid_demo') },
  ];
  const output = { version: 1, scope: 'read_only_operator_preflight', evidence_scope: input.scope, as_of_unix_s: now,
    production_capacity: 'not_checked', mainnet_settlement: 'not_checked', services, compute };
  console.log(JSON.stringify(output));
  if (compute.status === 'error' || services.some(service => Object.values(service).some(field => field?.state === 'error'))) {
    process.exitCode = 1;
  }
}

try { await main(); }
catch {
  console.log(JSON.stringify({ version: 1, scope: 'read_only_operator_preflight', state: 'error',
    reason: 'invalid_arguments_evidence_or_contract' }));
  process.exitCode = 2;
}
