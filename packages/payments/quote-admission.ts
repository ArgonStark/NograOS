import type { Node } from 'jsonc-parser';
import { estimateFields, InputError, parseEstimateJson } from './contribution-estimate.ts';
import { positiveTinybar } from './tinybar.ts';

const ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_FIELDS = ['version', 'order_id', 'network', 'asset', 'max_amount_atomic', 'delivery_window_secs',
  'question', 'documents', 'service_id', 'model', 'prompt', 'max_output_tokens'];
const SNAPSHOT_FIELDS = ['order_id', 'mission_id', 'status', 'guard', 'steps', 'worker', 'receipt', 'quote',
  'version', 'service_id', 'model', 'max_output_tokens'];
const QUOTE_FIELDS = ['network', 'asset', 'amount_atomic', 'estimated_cost_atomic', 'estimated_seconds', 'deadline_unix_s'];
const NATIVE_HBAR = { network: 'hedera:mainnet', asset: '0.0.0' };

export function isQuoteOrderId(value: unknown): value is string {
  return typeof value === 'string' && ORDER_ID.test(value);
}

function whole(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function serviceFacts(request: Map<string, Node>, snapshot: Map<string, Node>) {
  const inferenceFields = ['service_id', 'model', 'max_output_tokens'];
  if (request.get('version')?.value === 1 && !snapshot.has('version') &&
      inferenceFields.every(key => !request.has(key) && !snapshot.has(key)) && !request.has('prompt')) {
    return { request: { version: 1 }, snapshot: {} };
  }

  const model = request.get('model')?.value;
  const tokens = request.get('max_output_tokens')?.value;
  if (request.get('version')?.value === 2 && snapshot.get('version')?.value === 2 &&
      request.get('service_id')?.value === 'text-inference' && !request.has('documents') && !request.has('question') &&
      isQuoteOrderId(model) && whole(tokens, 1, 256) &&
      inferenceFields.every(key => request.get(key)?.value === snapshot.get(key)?.value)) {
    const typed = { version: 2, service_id: 'text-inference', model, max_output_tokens: tokens };
    return { request: typed, snapshot: typed };
  }

  throw new InputError('The request service and Rust snapshot disagree.');
}

function admissionFacts(orderId: unknown, requestNode?: Node, snapshotNode?: Node) {
  const request = estimateFields(requestNode, REQUEST_FIELDS, 'admitted request');
  const snapshot = estimateFields(snapshotNode, SNAPSHOT_FIELDS, 'Rust snapshot');
  if (!isQuoteOrderId(orderId) || request.get('order_id')?.value !== orderId ||
      snapshot.get('order_id')?.value !== orderId || snapshot.get('mission_id')?.value !== `mission-${orderId}`) {
    throw new InputError('The admission and quote order IDs disagree.');
  }
  const service = serviceFacts(request, snapshot);

  const quote = estimateFields(snapshot.get('quote'), QUOTE_FIELDS, 'Guard quote');
  if (quote.get('network')?.value !== NATIVE_HBAR.network || quote.get('asset')?.value !== NATIVE_HBAR.asset ||
      request.get('network')?.value !== NATIVE_HBAR.network || request.get('asset')?.value !== NATIVE_HBAR.asset) {
    throw new InputError('The request and quote must agree on native HBAR on hedera:mainnet.');
  }
  const price = quote.get('amount_atomic')?.value;
  const budget = request.get('max_amount_atomic')?.value;
  const estimatedCost = quote.get('estimated_cost_atomic')?.value;
  if (!positiveTinybar(price) || !positiveTinybar(budget) || !positiveTinybar(estimatedCost)) {
    throw new InputError('Invalid tinybar amount in the admission export.');
  }

  const steps = snapshot.get('steps');
  const firstStep = steps?.type === 'array' ? steps.children?.[0] : undefined;
  const initial = estimateFields(firstStep, ['status', 'at_unix_s'], 'initial Guard step');
  const opened = initial.get('at_unix_s')?.value;
  const window = request.get('delivery_window_secs')?.value;
  const deadline = quote.get('deadline_unix_s')?.value;
  const estimatedSeconds = quote.get('estimated_seconds')?.value;
  if (!whole(opened, 1, Number.MAX_SAFE_INTEGER) || !whole(window, 1, 86400) ||
      !whole(estimatedSeconds, 1, Number.MAX_SAFE_INTEGER) || !whole(deadline, 1, Number.MAX_SAFE_INTEGER) ||
      deadline !== opened + window) {
    throw new InputError('The quote deadline disagrees with the admission.');
  }

  const reason = BigInt(price) > BigInt(budget) ? 'over_budget' :
    estimatedSeconds > window ? 'deadline_too_short' : 'within_budget_and_deadline';
  const approved = reason === 'within_budget_and_deadline';
  const status = approved ? 'quoted' : 'rejected';
  const decision = approved ? 'approved' : 'denied';
  const guard = estimateFields(snapshot.get('guard'), ['decision', 'reason'], 'Guard decision');
  if (snapshot.get('status')?.value !== status || initial.get('status')?.value !== status ||
      guard.get('decision')?.value !== decision || guard.get('reason')?.value !== reason) {
    throw new InputError('The Guard decision disagrees with the admitted budget or delivery window.');
  }

  // Build from validated fields so arbitrary request text and private snapshot data cannot travel with the export.
  return {
    order_id: orderId,
    request: { ...service.request, order_id: orderId, ...NATIVE_HBAR,
      max_amount_atomic: budget, delivery_window_secs: window },
    snapshot: { ...service.snapshot, order_id: orderId, mission_id: `mission-${orderId}`, status,
      guard: { decision, reason }, steps: [{ status, at_unix_s: opened }],
      quote: { ...NATIVE_HBAR, amount_atomic: price, estimated_cost_atomic: estimatedCost,
        estimated_seconds: estimatedSeconds, deadline_unix_s: deadline } },
  };
}

export function readQuoteAdmission(text: string) {
  const row = estimateFields(parseEstimateJson(text), ['order_id', 'request', 'snapshot'], 'admission export');
  return admissionFacts(row.get('order_id')?.value, row.get('request'), row.get('snapshot'));
}

export function exportQuoteAdmission(orderId: string, request: string, snapshot: string) {
  return admissionFacts(orderId, parseEstimateJson(request), parseEstimateJson(snapshot));
}
