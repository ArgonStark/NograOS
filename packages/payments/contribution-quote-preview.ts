import type { Node } from 'jsonc-parser';
import { estimateFields, estimateQuoteContribution, InputError, parseEstimateJson } from './contribution-estimate.ts';
import { readEstimateFile } from './read-estimate-file.ts';
import { positiveTinybar } from './tinybar.ts';

const ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_FIELDS = ['version', 'order_id', 'network', 'asset', 'max_amount_atomic', 'delivery_window_secs',
  'question', 'documents', 'service_id', 'model', 'prompt', 'max_output_tokens'];
const SNAPSHOT_FIELDS = ['order_id', 'mission_id', 'status', 'guard', 'steps', 'worker', 'receipt', 'quote',
  'version', 'service_id', 'model', 'max_output_tokens'];
const QUOTE_FIELDS = ['network', 'asset', 'amount_atomic', 'estimated_cost_atomic', 'estimated_seconds', 'deadline_unix_s'];

function whole(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function checkService(request: Map<string, Node>, snapshot: Map<string, Node>) {
  const inferenceFields = ['service_id', 'model', 'max_output_tokens'];
  if (request.get('version')?.value === 1 && !snapshot.has('version') &&
      inferenceFields.every(key => !request.has(key) && !snapshot.has(key)) && !request.has('prompt')) return;

  const model = request.get('model')?.value;
  if (request.get('version')?.value === 2 && snapshot.get('version')?.value === 2 &&
      request.get('service_id')?.value === 'text-inference' && !request.has('documents') && !request.has('question') &&
      typeof model === 'string' && ORDER_ID.test(model) && whole(request.get('max_output_tokens')?.value, 1, 256) &&
      inferenceFields.every(key => request.get(key)?.value === snapshot.get(key)?.value)) return;

  throw new InputError('The request service and Rust snapshot disagree.');
}

function readAdmission(text: string) {
  const row = estimateFields(parseEstimateJson(text), ['order_id', 'request', 'snapshot'], 'admission export');
  const request = estimateFields(row.get('request'), REQUEST_FIELDS, 'admitted request');
  const snapshot = estimateFields(row.get('snapshot'), SNAPSHOT_FIELDS, 'Rust snapshot');
  const orderId = row.get('order_id')?.value;
  if (typeof orderId !== 'string' || !ORDER_ID.test(orderId) || request.get('order_id')?.value !== orderId ||
      snapshot.get('order_id')?.value !== orderId || snapshot.get('mission_id')?.value !== `mission-${orderId}`) {
    throw new InputError('The admission and quote order IDs disagree.');
  }
  checkService(request, snapshot);

  const guard = estimateFields(snapshot.get('guard'), ['decision', 'reason'], 'Guard decision');
  if (snapshot.get('status')?.value !== 'quoted' || guard.get('decision')?.value !== 'approved' ||
      guard.get('reason')?.value !== 'within_budget_and_deadline') {
    throw new InputError('The quote was not approved by Guard.');
  }
  const quote = estimateFields(snapshot.get('quote'), QUOTE_FIELDS, 'Guard quote');
  if (quote.get('network')?.value !== 'hedera:mainnet' || quote.get('asset')?.value !== '0.0.0' ||
      request.get('network')?.value !== quote.get('network')?.value || request.get('asset')?.value !== quote.get('asset')?.value) {
    throw new InputError('The request and quote must agree on native HBAR on hedera:mainnet.');
  }
  const price = quote.get('amount_atomic')?.value;
  const budget = request.get('max_amount_atomic')?.value;
  if (!positiveTinybar(price) || !positiveTinybar(budget) || !positiveTinybar(quote.get('estimated_cost_atomic')?.value)) {
    throw new InputError('Invalid tinybar amount in the admission export.');
  }
  if (BigInt(price) > BigInt(budget)) {
    throw new InputError('The approved quote exceeds the admitted buyer budget.');
  }

  const steps = snapshot.get('steps');
  const firstStep = steps?.type === 'array' ? steps.children?.[0] : undefined;
  const initial = estimateFields(firstStep, ['status', 'at_unix_s'], 'initial Guard step');
  const opened = initial.get('at_unix_s')?.value;
  const window = request.get('delivery_window_secs')?.value;
  const deadline = quote.get('deadline_unix_s')?.value;
  const estimatedSeconds = quote.get('estimated_seconds')?.value;
  if (initial.get('status')?.value !== 'quoted' || !whole(opened, 1, Number.MAX_SAFE_INTEGER) || !whole(window, 1, 86400) ||
      !whole(estimatedSeconds, 1, window) || !whole(deadline, 1, Number.MAX_SAFE_INTEGER) ||
      deadline !== opened + window) {
    throw new InputError('The quote deadline disagrees with the admission.');
  }
  return { orderId, price, budget, opened, deadline, estimatedSeconds };
}

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error('Usage: node contribution-quote-preview.ts ADMISSION.json COSTS.json');
  process.exitCode = 2;
} else {
  try {
    const admission = readAdmission(readEstimateFile(args[0]));
    const estimate = estimateQuoteContribution(admission.price, admission.budget, readEstimateFile(args[1]));
    const now = Date.now() / 1000;
    if (admission.opened > now) throw new InputError('The quote deadline disagrees with the admission.');
    if (admission.deadline <= now) throw new InputError('The Guard quote has expired.');
    if (admission.deadline - now < admission.estimatedSeconds) {
      throw new InputError('The Guard quote has less time remaining than its execution estimate.');
    }
    console.log(JSON.stringify({ ...estimate, kind: 'quote_contribution_preview', order_id: admission.orderId,
      deadline_unix_s: admission.deadline }, null, 2));
  } catch (error) {
    console.error(error instanceof InputError ? error.message : 'Could not read the local admission or cost JSON.');
    process.exitCode = 2;
  }
}
