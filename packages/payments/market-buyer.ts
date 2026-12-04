import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { fields, readJsonFields } from './json-response.ts';
import { readBuyerChallenge } from './buyer-challenge.ts';
import { positiveTinybar } from './tinybar.ts';

const MAX_JSON = 256 * 1024;
const idPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const hex64 = /^[a-f0-9]{64}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value);

type Session = { origin: string; orderId: string; requestHash: string; bearer: string; documentIds: string[] };
class ClientError extends Error {}

function originOf(raw: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.origin !== raw || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw new ClientError('invalid_gateway_origin');
  }
  return url.origin;
}

function validDocumentIds(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.length >= 1 && ids.length <= 16 && ids.every(validId) &&
    new Set(ids).size === ids.length;
}

async function readSession(file: string): Promise<Session> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 4096) {
      throw new ClientError('unsafe_session_file');
    }
    const record = JSON.parse(await handle.readFile('utf8'));
    if (!record || !validId(record.orderId) || typeof record.bearer !== 'string' || !hex64.test(record.bearer) ||
        typeof record.requestHash !== 'string' || !hex64.test(record.requestHash) || !validDocumentIds(record.documentIds)) {
      throw new ClientError('invalid_session');
    }
    return { ...record, origin: originOf(record.origin) };
  } finally {
    await handle.close();
  }
}

async function sessionFor(file: string, order: Omit<Session, 'bearer' | 'orderId'>): Promise<Session> {
  const created = { ...order, orderId: 'buyer-' + randomBytes(16).toString('hex'),
    bearer: randomBytes(32).toString('hex') };
  let handle;
  try {
    handle = await open(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const saved = await readSession(file);
    if (saved.origin !== order.origin || saved.requestHash !== order.requestHash) {
      throw new ClientError('session_order_or_origin_conflict');
    }
    return saved;
  }
  try {
    await handle.writeFile(JSON.stringify(created) + '\n');
    await handle.sync();
    return created;
  } finally {
    await handle.close();
  }
}

async function request(session: Session, path: string, method: 'GET' | 'POST', body?: string) {
  try {
    return await fetch(session.origin + path, { method, body, redirect: 'error', credentials: 'omit',
      signal: AbortSignal.timeout(10_000), headers: {
        Authorization: 'Bearer ' + session.bearer,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      } });
  } catch {
    throw new ClientError('gateway_request_failed');
  }
}

function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

function httpError(response: Response, stage: 'quote' | 'checkout' | 'result') {
  discard(response);
  const httpStatus = response.status;
  let error = stage + '_unavailable';
  if (httpStatus === 401 || httpStatus === 403) error = 'unauthorized';
  else if (httpStatus === 409) error = stage === 'checkout' ? 'capacity_conflict' : stage + '_conflict';
  return { status: 'unavailable', error, http_status: httpStatus, checkout_mode: checkoutMode(response) };
}

function checkoutMode(response: Response) {
  const mode = response.headers.get('Nogra-Checkout-Mode');
  return mode === 'challenge-only' || mode === 'disabled' || mode === 'enabled' ? mode : 'unknown';
}

async function jsonFields(response: Response, error: string) {
  try {
    const object = await readJsonFields(response, MAX_JSON);
    if (object) return object;
  } catch { /* Response errors are deliberately not echoed. */ }
  discard(response);
  throw new ClientError(error);
}

async function inquire(origin: string, orderFile: string, sessionFile: string) {
  const bytes = await readFile(orderFile);
  if (bytes.length > MAX_JSON) throw new ClientError('invalid_order');
  let order;
  try {
    order = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch { throw new ClientError('invalid_order'); }
  const budget = order?.max_amount_atomic;
  const documentIds = Array.isArray(order?.documents) ? order.documents.map((doc: { id?: unknown } | null) => doc?.id) : null;
  if (!positiveTinybar(budget) || order.network !== 'hedera:mainnet' || order.asset !== '0.0.0' ||
      !validDocumentIds(documentIds)) throw new ClientError('invalid_order');

  const session = await sessionFor(sessionFile, { origin, documentIds,
    requestHash: createHash('sha256').update(bytes).digest('hex') });
  const orderId = session.orderId;
  const response = await request(session, '/api/quotes', 'POST', JSON.stringify({ ...order, order_id: orderId }));
  if (response.status !== 200) return emit(session, httpError(response, 'quote'));
  const snapshot = await jsonFields(response, 'invalid_quote');
  const terms = fields(snapshot.get('quote'));
  const decision = fields(snapshot.get('guard'))?.get('decision')?.value;
  const status = snapshot.get('status')?.value;
  const amount = terms?.get('amount_atomic')?.value;
  const deadline = terms?.get('deadline_unix_s')?.value;
  if (snapshot.get('order_id')?.value !== orderId || !positiveTinybar(amount) || !Number.isSafeInteger(deadline) || deadline < 1 ||
      terms?.get('network')?.value !== order.network || terms?.get('asset')?.value !== order.asset) {
    throw new ClientError('invalid_quote');
  }
  const quote = { order_id: orderId, amount_atomic: amount, max_amount_atomic: budget, deadline_unix_s: deadline,
    checkout_mode: checkoutMode(response) };
  if (status === 'rejected' && decision === 'denied') return emit(session, { status: 'quote_rejected', quote });
  if (status !== 'quoted' || decision !== 'approved') throw new ClientError('invalid_quote');
  if (BigInt(amount) > BigInt(budget)) return emit(session, { status: 'over_budget', quote });
  if (deadline <= Math.floor(Date.now() / 1000)) return emit(session, { status: 'quote_expired', quote });

  const path = '/api/orders/' + orderId + '/payment';
  const checkout = await request(session, path, 'POST').catch(() => null);
  if (!checkout) return emit(session, { status: 'unavailable', error: 'gateway_request_failed', quote });
  if (checkout.status !== 402) return emit(session, { ...httpError(checkout, 'checkout'), quote });
  discard(checkout);
  try {
    const challenge = readBuyerChallenge(checkout, { resourceUrl: origin + path, orderId, maxTinybar: budget });
    if (challenge.amount !== amount) throw new Error();
    emit(session, { status: 'payment_required', http_status: 402, checkout_mode: checkoutMode(checkout), quote, challenge }, true);
  } catch {
    return emit(session, { status: 'invalid_challenge', http_status: 402, checkout_mode: checkoutMode(checkout), quote });
  }
}

async function result(sessionFile: string) {
  const session = await readSession(sessionFile);
  const response = await request(session, '/api/orders/' + session.orderId + '/result', 'GET');
  if (response.status !== 200) return emit(session, httpError(response, 'result'));
  const body = await jsonFields(response, 'invalid_result');
  const rows = body.get('rows');
  if (body.get('order_id')?.value !== session.orderId || rows?.type !== 'array' ||
      rows.children?.length !== session.documentIds.length) throw new ClientError('invalid_result');
  const confirmedRows = rows.children.map((row, i) => {
    const data = fields(row);
    const id = data?.get('id')?.value;
    const answer = data?.get('answer')?.value;
    const evidence = data?.get('evidence')?.value;
    if (id !== session.documentIds[i] || !((answer === null && evidence === null) ||
        (typeof answer === 'string' && answer.trim() && typeof evidence === 'string' && evidence.trim()))) {
      throw new ClientError('invalid_result');
    }
    return { id, answer, evidence };
  });
  emit(session, { status: 'delivered', checkout_mode: checkoutMode(response),
    result: { order_id: session.orderId, rows: confirmedRows } }, true);
}

function emit(session: Session, output: object, ok = false) {
  const text = JSON.stringify(output);
  if (text.includes(session.bearer)) throw new ClientError('credential_in_response');
  console.log(text);
  process.exitCode = ok ? 0 : 1;
}

const [mode, ...args] = process.argv.slice(2);
try {
  if (mode === 'inquire' && args.length === 3) await inquire(originOf(args[0]), args[1], args[2]);
  else if (mode === 'result' && args.length === 1) await result(args[0]);
  else {
    console.error('Usage: node market-buyer.ts inquire ORIGIN ORDER.json SESSION.json | result SESSION.json');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof ClientError ? error.message : 'local_or_protocol_error' }));
  process.exitCode = 1;
}
