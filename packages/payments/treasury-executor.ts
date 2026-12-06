import { randomBytes } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AccountId, Client, ContractExecuteTransaction, ContractId, Hbar, PrivateKey, PublicKey, Timestamp, Transaction,
  TransactionId,
} from '@hiero-ledger/sdk';
import { fields, readBoundedText, readJsonFields } from './json-response.ts';
import { mainnetMirror } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';
import { decideTreasury, sha256, tightenPolicy, verifyEvidence } from './treasury-agent.ts';
import { readPolicy, route } from './treasury-decision.ts';
import { scanMarketEvents } from './treasury-events.ts';
import type { MarketEvents } from './treasury-events.ts';
import { observeTreasury, readTreasuryAccount } from './treasury-observer.ts';
import type { AccountState } from './treasury-observer.ts';
import { v2AmountOut, v2SwapCalldata, VENUES } from './treasury-venues.ts';
import type { Venue } from './treasury-venues.ts';
import type { TreasuryObservation } from './treasury-observer.ts';

export const MAX_APPROVAL_SECONDS = 900;
const SWAP_SELECTOR = '7ff36ab5';
const NODES = ['0.0.3', '0.0.4', '0.0.5', '0.0.6', '0.0.7', '0.0.8'];

// Three submission nodes, skipping any the status page reports degraded or in maintenance.
export function submissionNodes(avoid: readonly string[] = []) {
  const nodes = NODES.filter(node => !avoid.includes(node)).slice(0, 3);
  return nodes.length ? nodes : fail('no_healthy_nodes');
}

type Evidence = { report: ReturnType<typeof decideTreasury>['report']; evidence_sha256: string };
type Intent = NonNullable<Evidence['report']['intent']>;
export type Approval = ReturnType<typeof createApproval>['approval'];

export class ExecutorError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
const fail = (code: string): never => { throw new ExecutorError(code); };

// The owner approves bounds, not a quote: execution re-quotes and must stay inside them.
export function createApproval(evidence: Evidence, confirm: string, nowS: number, ttlS = 600,
  nonce = randomBytes(16).toString('hex')) {
  if (!verifyEvidence(evidence)) fail('evidence_hash_mismatch');
  const { report } = evidence;
  const intent = report.intent ?? fail('evidence_is_hold');
  if (report.source !== 'mainnet_read_only') fail('evidence_not_live');
  if (!/^[0-9a-f]{12}$/.test(confirm) || !report.intent_sha256!.startsWith(confirm)) fail('confirmation_mismatch');
  if (!Number.isSafeInteger(ttlS) || ttlS < 30 || ttlS > MAX_APPROVAL_SECONDS) fail('approval_ttl_invalid');
  const approval = {
    kind: 'treasury_owner_approval_v1',
    evidence_sha256: evidence.evidence_sha256,
    intent_sha256: report.intent_sha256!,
    action: intent.action,
    venue: intent.venue,
    network: intent.network,
    router: intent.router,
    payer_account: intent.payer_account,
    recipient_evm: intent.recipient_evm,
    amount_in_tinybar: intent.amount_in_tinybar,
    minimum_out_usdc_atomic: intent.minimum_out_usdc_atomic,
    maximum_network_fee_tinybar: intent.maximum_network_fee_tinybar,
    maximum_total_debit_tinybar: intent.maximum_total_debit_tinybar,
    approved_at_unix_s: nowS,
    expires_at_unix_s: nowS + ttlS,
    nonce,
  };
  return { approval, approval_sha256: sha256(approval) };
}

const BOUND_FIELDS = ['action', 'venue', 'network', 'router', 'payer_account', 'recipient_evm', 'amount_in_tinybar',
  'minimum_out_usdc_atomic', 'maximum_network_fee_tinybar', 'maximum_total_debit_tinybar'] as const;

// Every bound must still equal the evidence intent; a recomputed hash alone proves nothing.
export function readApproval(value: unknown, evidence: Evidence) {
  const { approval, approval_sha256, owner_signature } =
    (value ?? {}) as { approval?: Approval; approval_sha256?: string; owner_signature?: unknown };
  if (!approval || approval.kind !== 'treasury_owner_approval_v1' || approval_sha256 !== sha256(approval)) {
    fail('approval_hash_mismatch');
  }
  const intent = evidence.report?.intent;
  if (!verifyEvidence(evidence) || !intent || approval!.evidence_sha256 !== evidence.evidence_sha256 ||
      approval!.intent_sha256 !== evidence.report.intent_sha256 ||
      BOUND_FIELDS.some(field => approval![field] !== intent[field])) fail('approval_evidence_mismatch');
  const lifetime = approval!.expires_at_unix_s - approval!.approved_at_unix_s;
  if (!Number.isSafeInteger(approval!.approved_at_unix_s) || !Number.isSafeInteger(approval!.expires_at_unix_s) ||
      !Number.isSafeInteger(approval!.expires_at_unix_s * 1000) || !Number.isSafeInteger(lifetime) ||
      lifetime < 30 || lifetime > MAX_APPROVAL_SECONDS || !/^[0-9a-f]{32}$/.test(approval!.nonce)) {
    fail('approval_lifetime_invalid');
  }
  if (owner_signature !== undefined && (typeof owner_signature !== 'string' || !/^[0-9a-f]{128}$/.test(owner_signature))) {
    fail('approval_signature_invalid');
  }
  return { approval: approval!, approval_sha256: approval_sha256!, owner_signature: owner_signature as string | undefined };
}

// The owner's key signs the approval hash, so an edited approval cannot drive the automatic signer.
export function signApproval(approvalSha256: string, key: PrivateKey) {
  return Buffer.from(key.sign(Buffer.from(approvalSha256, 'hex'))).toString('hex');
}

function approvedTarget(evidence: Evidence): string | undefined {
  const objective = evidence.report.objective;
  if (objective == null) return undefined;
  const target = objective.target_usdc_atomic;
  if (typeof target !== 'string' || !/^(?:0|[1-9]\d{0,17})$/.test(target)) fail('invalid_approved_usdc_target');
  return target;
}

function checkTarget(target: string | undefined, account: AccountState | string) {
  if (target === undefined) return;
  if (typeof account === 'string') return fail('usdc_target_recheck_unavailable');
  if (BigInt(account.usdc_atomic) >= BigInt(target)) fail('usdc_target_met');
}

function checkCalendar(previous: MarketEvents | null | undefined, current: MarketEvents | null) {
  const digest = previous?.operator_calendar_sha256;
  if (digest === undefined) {
    if (previous?.signals.some(signal => signal.source === 'operator_calendar')) fail('operator_calendar_reapproval_required');
    return;
  }
  if (!current?.operator_calendar_sha256) fail('operator_calendar_required');
  if (current!.operator_calendar_sha256 !== digest) fail('operator_calendar_changed');
}

async function currentMarket(evidence: Evidence, calendar?: string) {
  if (calendar === undefined) checkCalendar(evidence.report.market_events, null);
  const events = await scanMarketEvents(Date.now(), { calendar });
  checkCalendar(evidence.report.market_events, events);
  if (events.posture.level === 'halt') fail('market_event_halt');
  return events;
}

// Re-decide with the approved policy and size; the fresh quote may only tighten the approved minimum.
export function freshIntent(approval: Approval, evidence: Evidence, observation: TreasuryObservation, nowMs: number,
  events: MarketEvents | null = null, retainApprovedMinimum = false) {
  if (nowMs >= approval.expires_at_unix_s * 1000) fail('approval_expired');
  checkCalendar(evidence.report.market_events, events);
  const target = approvedTarget(evidence);
  checkTarget(target, observation.account);
  const need = observation.need;
  if (target !== undefined && need?.target_usdc_atomic !== target) fail('usdc_target_recheck_unavailable');
  const policy = readPolicy(JSON.stringify(evidence.report.operator_policy));
  const venue = approval.venue ?? 'saucerswap-v1';
  const fixedSize = { ...observation, need: need ? { ...need, amount_in_tinybar: null } : need };
  const { report } = decideTreasury(policy, approval.payer_account, [approval.amount_in_tinybar], fixedSize,
    'mainnet_read_only', nowMs, { venues: [venue], events, ownerApproved: true });
  const intent = report.intent;
  if (!intent) throw Object.assign(new ExecutorError('fresh_decision_hold'), { reasons: report.reasons });
  if (intent.recipient_evm !== approval.recipient_evm || intent.router !== approval.router ||
      intent.amount_in_tinybar !== approval.amount_in_tinybar) fail('route_changed');
  if (BigInt(intent.maximum_total_debit_tinybar) > BigInt(approval.maximum_total_debit_tinybar)) fail('spend_above_approval');
  let protectedMinimum = intent.minimum_out_usdc_atomic;
  if (BigInt(protectedMinimum) < BigInt(approval.minimum_out_usdc_atomic)) {
    const candidate = report.options.find(option => 'venue' in option && option.venue === venue &&
      'amount_in_tinybar' in option && option.amount_in_tinybar === approval.amount_in_tinybar);
    const estimate = candidate && 'estimate' in candidate ? candidate.estimate : null;
    if (!retainApprovedMinimum || !estimate || BigInt(estimate.quoted_out_usdc_atomic) < BigInt(approval.minimum_out_usdc_atomic)) {
      fail('price_below_approval');
    }
    // A wallet path may keep the full original financial floor and simulate the exact stricter calldata.
    protectedMinimum = approval.minimum_out_usdc_atomic;
  }
  const eventDeadline = events?.posture.execute_before?.starts_at;
  const deadline = Math.min(intent.deadline_unix_s, approval.expires_at_unix_s,
    eventDeadline ? Math.floor(Date.parse(eventDeadline) / 1000) : Infinity);
  if (!Number.isSafeInteger(deadline) || nowMs >= deadline * 1000) fail('swap_deadline_passed');
  return { intent: { ...intent, minimum_out_usdc_atomic: protectedMinimum, deadline_unix_s: deadline }, report };
}

const word = (value: bigint | string) => BigInt(value).toString(16).padStart(64, '0');
const entity = (id: string) => BigInt(id.split('.')[2]);

// swapExactETHForTokens(amountOutMin, [WHBAR, USDC], to, deadline) on the V1 router.
export function swapCalldata(intent: Pick<Intent, 'minimum_out_usdc_atomic' | 'recipient_evm' | 'deadline_unix_s'>) {
  const [whbar, usdc] = route.token_path.map(entity);
  return SWAP_SELECTOR + word(intent.minimum_out_usdc_atomic) + word(0x80n) + word(intent.recipient_evm) +
    word(BigInt(intent.deadline_unix_s)) + word(2n) + word(whbar) + word(usdc);
}

export function venueCalldata(intent: Intent) {
  return intent.venue === 'saucerswap-v2' ? v2SwapCalldata(intent) : swapCalldata(intent);
}

export function buildSwap(intent: Intent, approvalSha256: string, validStartMs: number, avoidNodes: readonly string[] = []) {
  const venue = VENUES[intent.venue as Venue] ?? fail('unknown_venue');
  if (venue.router !== intent.router) fail('route_changed');
  const calldata = venueCalldata(intent);
  const transactionId = TransactionId.withValidStart(AccountId.fromString(intent.payer_account),
    Timestamp.fromDate(new Date(validStartMs)));
  const memo = `NograOS treasury ${approvalSha256.slice(0, 16)}`;
  const tx = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(venue.router))
    .setGas(venue.gas)
    .setPayableAmount(Hbar.fromTinybars(intent.amount_in_tinybar))
    .setFunctionParameters(Buffer.from(calldata, 'hex'))
    .setMaxTransactionFee(Hbar.fromTinybars(intent.maximum_network_fee_tinybar))
    .setTransactionId(transactionId)
    .setTransactionMemo(memo)
    .setNodeAccountIds(submissionNodes(avoidNodes).map(id => AccountId.fromString(id)))
    .freeze();
  return { tx, prepared: {
    transaction_id: transactionId.toString(), memo, venue: intent.venue as Venue, calldata, contract: venue.router,
    gas: venue.gas, payable_tinybar: intent.amount_in_tinybar, max_fee_tinybar: intent.maximum_network_fee_tinybar,
    minimum_out_usdc_atomic: intent.minimum_out_usdc_atomic, deadline_unix_s: intent.deadline_unix_s,
  } };
}

// V1 returns uint[] amounts [in, out]; V2 returns multicall bytes[] whose first element is amountOut.
export function routerAmountOut(venue: Venue, result: string, amountIn: string) {
  if (venue === 'saucerswap-v2') return v2AmountOut(result);
  if (!/^0x[0-9a-f]{256}$/i.test(result)) return null;
  const [offset, length, spent, out] = (result.slice(2).match(/.{64}/g) ?? []).map(value => BigInt('0x' + value));
  return offset === 32n && length === 2n && spent === BigInt(amountIn) ? out : null;
}
export type Prepared = ReturnType<typeof buildSwap>['prepared'];

// Mirror runs the exact calldata, value and sender against current state; nothing is signed or spent.
export async function simulateSwap(prepared: Prepared, fromEvm: string, read: MirrorNodeReader = fetch, timeoutMs = 8_000) {
  const url = mainnetMirror + '/api/v1/contracts/call';
  try {
    const response = await read(new Request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ from: fromEvm, to: '0x' + entity(prepared.contract).toString(16).padStart(40, '0'),
        value: Number(prepared.payable_tinybar), gas: prepared.gas, data: '0x' + prepared.calldata,
        estimate: false, block: 'latest' }),
    }));
    const text = response.body && !response.redirected ? await readBoundedText(response.body, 16 * 1024) : null;
    const body = text === null ? null : JSON.parse(text);
    if (response.status === 200 && typeof body?.result === 'string') {
      const amountOut = routerAmountOut(prepared.venue, body.result, prepared.payable_tinybar);
      if (amountOut === null) return { ok: false as const, reason: 'unexpected_result' };
      return amountOut >= BigInt(prepared.minimum_out_usdc_atomic)
        ? { ok: true as const, amount_out_usdc_atomic: amountOut.toString() }
        : { ok: false as const, reason: 'below_minimum' };
    }
    const detail = body?._status?.messages?.[0]?.detail;
    return { ok: false as const, reason: response.status === 400 && typeof detail === 'string' &&
      /^[A-Za-z0-9:_ ]{1,80}$/.test(detail) ? 'revert: ' + detail : 'simulation_unavailable' };
  } catch {
    return { ok: false as const, reason: 'simulation_unavailable' };
  }
}

// The payer account must have one Mirror-published ED25519 or ECDSA key; key lists are refused.
export async function payerKey(payer: string, read: MirrorNodeReader = fetch, timeoutMs = 8_000) {
  const url = `${mainnetMirror}/api/v1/accounts/${payer}?transactions=false&limit=1`;
  try {
    const response = await read(new Request(url, { method: 'GET', credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs) }));
    const account = await readJsonFields(response, 64 * 1024);
    const key = fields(account?.get('key'));
    const [type, hex] = [key?.get('_type')?.value, key?.get('key')?.value];
    if (account?.get('account')?.value !== payer || typeof hex !== 'string') return null;
    return type === 'ED25519' && /^[0-9a-f]{64}$/i.test(hex) ? PublicKey.fromStringED25519(hex)
      : type === 'ECDSA_SECP256K1' && /^0[23][0-9a-f]{64}$/i.test(hex) ? PublicKey.fromStringECDSA(hex) : null;
  } catch {
    return null;
  }
}

export async function payerSigned(tx: Transaction, payer: string, read: MirrorNodeReader = fetch) {
  const key = await payerKey(payer, read);
  try { return key !== null && key.verifyTransaction(tx); } catch { return false; }
}

export async function ownerApproved(approvalSha256: string, signature: string | undefined, payer: string,
  read: MirrorNodeReader = fetch) {
  const key = signature ? await payerKey(payer, read) : null;
  try {
    return key !== null && key.verify(Buffer.from(approvalSha256, 'hex'), Buffer.from(signature!, 'hex'));
  } catch {
    return false;
  }
}

// A signed transaction is accepted only if every field the owner approved is unchanged.
export function matchesPrepared(tx: Transaction, prepared: Prepared) {
  return tx instanceof ContractExecuteTransaction &&
    tx.contractId?.toString() === prepared.contract &&
    tx.gas?.toString() === String(prepared.gas) &&
    tx.payableAmount?.toTinybars().toString() === prepared.payable_tinybar &&
    Buffer.from(tx.functionParameters ?? []).toString('hex') === prepared.calldata &&
    tx.maxTransactionFee?.toTinybars().toString() === prepared.max_fee_tinybar &&
    tx.transactionId?.toString() === prepared.transaction_id &&
    tx.transactionMemo === prepared.memo;
}

export const defaultClaimDir = () =>
  process.env.NOGRAOS_TREASURY_STATE ?? join(homedir(), '.nograos', 'treasury-claims');

// Append-only journal plus a claim marker per approval in one fixed directory. The marker is never
// removed, so a second journal file, a deleted journal or a rerun cannot submit the same approval again.
export function journal(path: string, claimDir = defaultClaimDir()) {
  const marker = (approvalSha256: string) => join(claimDir, approvalSha256);
  const entries = () => existsSync(path)
    ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return {
    entries,
    used: (approvalSha256: string) => existsSync(marker(approvalSha256)) || entries().some(entry =>
      entry.approval_sha256 === approvalSha256 && entry.stage !== 'prepared'),
    // Only a transaction whose simulation succeeded can be submitted later from signed bytes.
    prepared: (approvalSha256: string) => entries().filter(entry => entry.approval_sha256 === approvalSha256 &&
      entry.stage === 'prepared' && entry.simulation?.ok === true).at(-1)?.prepared as Prepared | undefined,
    // The lock file makes the used-check and the submitting record one step across processes.
    claim(approvalSha256: string, prepared: Prepared, nowMs: number) {
      let lock: number;
      try { lock = openSync(path + '.lock', 'wx'); } catch { return fail('journal_locked'); }
      try {
        if (this.used(approvalSha256)) fail('approval_already_used');
        mkdirSync(claimDir, { recursive: true });
        try {
          closeSync(openSync(marker(approvalSha256), 'wx'));
        } catch {
          fail('approval_already_used');
        }
        appendFileSync(path, JSON.stringify({ stage: 'submitting', approval_sha256: approvalSha256,
          transaction_id: prepared.transaction_id, at: new Date(nowMs).toISOString() }) + '\n');
      } finally {
        closeSync(lock);
        unlinkSync(path + '.lock');
      }
    },
    append: (entry: object) => appendFileSync(path, JSON.stringify(entry) + '\n'),
  };
}

export type Submitter = (tx: Transaction) => Promise<{ status: string }>;

export const mainnetSubmitter: Submitter = async tx => {
  const client = Client.forMainnet();
  try {
    const response = await tx.execute(client);
    const receipt = await response.getReceipt(client).catch(error => ({ status: error?.status ?? 'UNKNOWN' }));
    return { status: String(receipt.status) };
  } finally {
    client.close();
  }
};

function checkSubmissionWindow(approvalExpiresAt: number, swapDeadline: number, nowMs: number) {
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(approvalExpiresAt) ||
      !Number.isSafeInteger(approvalExpiresAt * 1000) ||
      nowMs >= approvalExpiresAt * 1000) fail('approval_expired');
  if (!Number.isSafeInteger(swapDeadline) || !Number.isSafeInteger(swapDeadline * 1000) ||
      nowMs >= swapDeadline * 1000) fail('swap_deadline_passed');
}

export async function submitSigned(tx: Transaction, approvalSha256: string, prepared: Prepared,
  log: ReturnType<typeof journal>, submit: Submitter, signed: (tx: Transaction) => Promise<boolean>,
  { approvalExpiresAt, now = Date.now, recheck }: {
    approvalExpiresAt: number; now?: () => number; recheck?: () => Promise<void>;
  }) {
  if (!matchesPrepared(tx, prepared)) fail('signed_transaction_mismatch');
  const checkWindow = () => checkSubmissionWindow(approvalExpiresAt, prepared.deadline_unix_s, now());
  checkWindow();
  if (!await signed(tx)) fail('payer_signature_missing');
  checkWindow();
  if (recheck) await recheck();
  checkWindow();
  log.claim(approvalSha256, prepared, now());
  // An exclusive claim might wait on local I/O. Never submit an expired swap after claiming.
  checkWindow();
  let status = 'UNKNOWN';
  try {
    status = (await submit(tx)).status;
  } catch {
    fail('submission_failed');
  } finally {
    log.append({ stage: 'submitted', approval_sha256: approvalSha256, transaction_id: prepared.transaction_id,
      status, at: new Date(now()).toISOString() });
  }
  return { transaction_id: prepared.transaction_id, status };
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const usage = `Usage:
  node treasury-executor.ts approve EVIDENCE.json CONFIRM_12_HEX [TTL_SECONDS]
  node treasury-executor.ts prepare EVIDENCE.json APPROVAL.json JOURNAL.jsonl UNSIGNED.b64 [--calendar EVENTS.json]
  node treasury-executor.ts submit EVIDENCE.json APPROVAL.json JOURNAL.jsonl SIGNED.b64 [--calendar EVENTS.json]
  node treasury-executor.ts execute EVIDENCE.json APPROVAL.json JOURNAL.jsonl [--calendar EVENTS.json]   (key in HEDERA_TREASURY_KEY)`;

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    const calendarIndex = args.indexOf('--calendar');
    let calendar: string | undefined;
    if (calendarIndex >= 0) {
      if (command === 'approve' || args.length !== calendarIndex + 2 || !args[calendarIndex + 1]) fail('usage');
      calendar = args[calendarIndex + 1];
      args.splice(calendarIndex, 2);
    }
    const [evidencePath, second, journalPath, bytesPath, ...extra] = args;
    if (!evidencePath || extra.length) fail('usage');
    const evidence = readJson(evidencePath) as Evidence;
    if (command === 'approve') {
      if (journalPath && !/^\d+$/.test(journalPath)) fail('usage');
      const result = createApproval(evidence, second, Math.floor(Date.now() / 1000),
        journalPath ? Number(journalPath) : undefined);
      const key = process.env.HEDERA_TREASURY_KEY;
      console.log(JSON.stringify(key ? { ...result, owner_signature: signApproval(result.approval_sha256,
        PrivateKey.fromString(key)) } : result, null, 2));
    } else if (command === 'prepare' || command === 'execute' || command === 'submit') {
      if (!second || !journalPath || (command !== 'execute' && !bytesPath) || (command === 'execute' && bytesPath)) {
        fail('usage');
      }
      const { approval, approval_sha256, owner_signature } = readApproval(readJson(second), evidence);
      // The automatic signer only acts on an approval signed by the payer key itself.
      if (command === 'execute' && !await ownerApproved(approval_sha256, owner_signature, approval.payer_account)) {
        fail('owner_signature_required');
      }
      const log = journal(journalPath);
      if (log.used(approval_sha256)) fail('approval_already_used');
      let tx: Transaction;
      let prepared: Prepared;
      if (command === 'submit') {
        prepared = log.prepared(approval_sha256) ?? fail('not_prepared');
        tx = Transaction.fromBytes(Buffer.from(readFileSync(bytesPath, 'utf8').trim(), 'base64'));
      } else {
        // The market is re-read just before signing: a halt stops the swap, a cautious posture tightens it.
        const events = await currentMarket(evidence, calendar);
        const limits = tightenPolicy(evidence.report.operator_policy, events);
        const observation = await observeTreasury(approval.payer_account, [approval.amount_in_tinybar], undefined, fetch,
          8_000, { targetUsdcAtomic: approvedTarget(evidence), quoteTargetSize: false,
            slippageBps: limits.max_slippage_bps, maxNetworkFeeTinybar: approval.maximum_network_fee_tinybar });
        const now = Date.now();
        const { intent } = freshIntent(approval, evidence, observation, now, events);
        ({ tx, prepared } = buildSwap(intent, approval_sha256, now - 5_000, events.posture.avoid_nodes));
        const simulation = await simulateSwap(prepared, approval.recipient_evm);
        log.append({ stage: 'prepared', approval_sha256, prepared, simulation, at: new Date(now).toISOString() });
        if (!simulation.ok) throw Object.assign(new ExecutorError('simulation_failed'), { reasons: [simulation.reason] });
        checkSubmissionWindow(approval.expires_at_unix_s, prepared.deadline_unix_s, Date.now());
      }
      if (command === 'prepare') {
        writeFileSync(bytesPath, Buffer.from(tx.toBytes()).toString('base64') + '\n', { flag: 'wx' });
        console.log(JSON.stringify({ approval_sha256, prepared, simulation: log.entries().at(-1).simulation }, null, 2));
      } else {
        if (command === 'execute') {
          const key = process.env.HEDERA_TREASURY_KEY ?? fail('key_missing');
          tx = await tx.sign(PrivateKey.fromString(key));
        }
        const recheck = command !== 'submit' ? undefined : async () => {
          const events = await currentMarket(evidence, calendar);
          const next = events.posture.execute_before?.starts_at;
          if (next && prepared.deadline_unix_s * 1000 > Date.parse(next)) fail('market_event_deadline_changed');
          const target = approvedTarget(evidence);
          if (target !== undefined) checkTarget(target, await readTreasuryAccount(approval.payer_account));
        };
        const result = await submitSigned(tx, approval_sha256, prepared!, log, mainnetSubmitter,
          signedTx => payerSigned(signedTx, approval.payer_account),
          { approvalExpiresAt: approval.expires_at_unix_s, recheck });
        console.log(JSON.stringify({ approval_sha256, ...result }, null, 2));
        process.exitCode = result.status === 'SUCCESS' ? 0 : 1;
      }
    } else fail('usage');
  } catch (error) {
    const code = error instanceof ExecutorError ? error.code : 'invalid_input';
    if (code === 'usage') console.error(usage);
    else console.error(JSON.stringify({ error: code, reasons: (error as { reasons?: string[] }).reasons }));
    process.exitCode = code === 'usage' ? 2 : 3;
  }
}
