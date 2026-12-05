import { constants } from 'node:fs';
import { lstat, open, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isCanonicalAccountId } from './account-key.ts';
import { positiveTinybar } from './tinybar.ts';
import { route } from './treasury-decision.ts';

/**
 * Local spending policy for the native owner wallet.
 * The policy is owner-configured and is never derived from model output. Callers pass an
 * untrusted Treasury request; it is parsed strictly, validated purely, then reserved in an
 * O_EXCL journal. Any duplicate, malformed or ambiguous journal state fails closed.
 * Signing and submission are intentionally out of scope.
 */

const NETWORK = 'hedera:mainnet';
const KIND = 'nograos_treasury_swap_v1';
const ASSET = 'HBAR';
const MAX_REQUEST_WINDOW_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const NONCE_RE = /^[0-9a-f]{64}$/;
const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_JOURNAL_BYTES = 4096;
const MAX_JOURNAL_ENTRIES = 10_000;

export type SpendPolicy = {
  readonly network: typeof NETWORK;
  readonly accountId: string;
  readonly agentId: string;
  readonly missionIds: readonly string[];
  readonly recipients: readonly string[];
  readonly maxPerTxTinybar: string;   // amount + max fee
  readonly maxPerMissionTinybar: string;
  readonly maxFeeTinybar: string;
  readonly maxPerAgentDayTinybar: string; // cumulative amount + max fee per UTC day
};

export type TreasuryRequest = {
  readonly kind: typeof KIND;
  readonly network: typeof NETWORK;
  readonly asset: typeof ASSET;
  readonly router: typeof route.router;
  readonly transactionSha256: string;
  readonly accountId: string;
  readonly agentId: string;
  readonly missionId: string;
  readonly recipient: string;
  readonly amountTinybar: string;
  readonly maxFeeTinybar: string;
  readonly nonce: string;
  readonly expiresAtMs: number;
};

export type SpendDecision =
  | { readonly ok: true; readonly totalTinybar: string; readonly day: string }
  | { readonly ok: false; readonly reason: string };

const requestKeys = ['accountId', 'agentId', 'amountTinybar', 'asset', 'expiresAtMs', 'kind', 'maxFeeTinybar',
  'missionId', 'network', 'nonce', 'recipient', 'router', 'transactionSha256'];
const journalKeys = ['accountId', 'agentId', 'day', 'missionId', 'nonce', 'totalTinybar', 'transactionSha256'];

export class SpendPolicyError extends Error {
  constructor(message: string) { super(message); this.name = 'SpendPolicyError'; }
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((k, i) => k === keys[i]);
}

/** Owner-side constructor: validates and freezes a policy. Throws on any invalid field. */
export function createSpendPolicy(input: SpendPolicy): SpendPolicy {
  const ok = input && input.network === NETWORK && isCanonicalAccountId(input.accountId) &&
    typeof input.agentId === 'string' && ID_RE.test(input.agentId) && Array.isArray(input.missionIds) && input.missionIds.length > 0 &&
    input.missionIds.every(m => typeof m === 'string' && ID_RE.test(m)) &&
    Array.isArray(input.recipients) && input.recipients.length > 0 &&
    input.recipients.every(r => typeof r === 'string' && EVM_ADDRESS_RE.test(r)) &&
    positiveTinybar(input.maxPerTxTinybar) && positiveTinybar(input.maxFeeTinybar) && positiveTinybar(input.maxPerMissionTinybar) &&
    positiveTinybar(input.maxPerAgentDayTinybar) &&
    BigInt(input.maxPerTxTinybar) <= BigInt(input.maxPerMissionTinybar) &&
    BigInt(input.maxPerMissionTinybar) <= BigInt(input.maxPerAgentDayTinybar);
  if (!ok) throw new SpendPolicyError('Spend policy is invalid.');
  return Object.freeze({
    network: NETWORK, accountId: input.accountId, agentId: input.agentId,
    missionIds: Object.freeze([...input.missionIds]), recipients: Object.freeze([...input.recipients]),
    maxPerTxTinybar: input.maxPerTxTinybar, maxPerMissionTinybar: input.maxPerMissionTinybar, maxFeeTinybar: input.maxFeeTinybar,
    maxPerAgentDayTinybar: input.maxPerAgentDayTinybar,
  });
}

/** Strictly parse an untrusted request (e.g. from the agent/model layer). */
export function parseTreasuryRequest(value: unknown): TreasuryRequest | null {
  if (!exactKeys(value, requestKeys)) return null;
  const v = value;
  if (v.kind !== KIND || v.network !== NETWORK || v.asset !== ASSET || v.router !== route.router ||
      typeof v.transactionSha256 !== 'string' || !NONCE_RE.test(v.transactionSha256) || !isCanonicalAccountId(v.accountId) ||
      typeof v.agentId !== 'string' || !ID_RE.test(v.agentId) ||
      typeof v.missionId !== 'string' || !ID_RE.test(v.missionId) ||
      typeof v.recipient !== 'string' || !EVM_ADDRESS_RE.test(v.recipient) || !positiveTinybar(v.amountTinybar) ||
      !positiveTinybar(v.maxFeeTinybar) || typeof v.nonce !== 'string' || !NONCE_RE.test(v.nonce) ||
      typeof v.expiresAtMs !== 'number' || !Number.isSafeInteger(v.expiresAtMs)) return null;
  return Object.freeze({ ...(v as TreasuryRequest) });
}

function utcDay(nowMs: number) {
  return new Date(Math.floor(nowMs / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}

/** Pure per-request validation. Cumulative/day and replay checks need the journal. */
export function validateSpend(policy: SpendPolicy, raw: unknown, nowMs: number): SpendDecision {
  const deny = (reason: string): SpendDecision => Object.freeze({ ok: false, reason });
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs >= Date.UTC(10000, 0, 1)) return deny('clock_invalid');
  const r = parseTreasuryRequest(raw);
  if (!r) return deny('request_malformed');
  if (r.network !== policy.network) return deny('network_mismatch');
  if (r.accountId !== policy.accountId) return deny('account_mismatch');
  if (r.agentId !== policy.agentId) return deny('agent_mismatch');
  if (!policy.missionIds.includes(r.missionId)) return deny('mission_not_allowed');
  if (!policy.recipients.includes(r.recipient)) return deny('recipient_not_allowed');
  if (nowMs >= r.expiresAtMs) return deny('expired');
  if (r.expiresAtMs - nowMs > MAX_REQUEST_WINDOW_MS) return deny('expiry_too_far');
  if (BigInt(r.maxFeeTinybar) > BigInt(policy.maxFeeTinybar)) return deny('fee_over_limit');
  const total = BigInt(r.amountTinybar) + BigInt(r.maxFeeTinybar);
  if (total > BigInt(policy.maxPerTxTinybar)) return deny('amount_over_limit');
  return Object.freeze({ ok: true, totalTinybar: total.toString(), day: utcDay(nowMs) });
}

async function checkJournalDir(dir: string, uid: number) {
  let info;
  try { info = await lstat(dir); } catch { throw new SpendPolicyError('Spend journal is unavailable.'); }
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new SpendPolicyError('Spend journal must be an owner-only directory.');
  }
}

async function readEntry(path: string, uid: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0 || info.nlink !== 1 || info.size > MAX_JOURNAL_BYTES) throw new Error();
    const value: unknown = JSON.parse((await handle.readFile()).toString('utf8'));
    if (!exactKeys(value, journalKeys) || !isCanonicalAccountId(value.accountId) ||
        typeof value.agentId !== 'string' || !ID_RE.test(value.agentId) ||
        typeof value.missionId !== 'string' || !ID_RE.test(value.missionId) ||
        typeof value.day !== 'string' || !DAY_RE.test(value.day) || !positiveTinybar(value.totalTinybar) ||
        typeof value.nonce !== 'string' || !NONCE_RE.test(value.nonce) ||
        typeof value.transactionSha256 !== 'string' || !NONCE_RE.test(value.transactionSha256)) throw new Error();
    return value as {
      accountId: string; agentId: string; missionId: string; day: string;
      nonce: string; totalTinybar: string; transactionSha256: string;
    };
  } finally { await handle.close(); }
}

async function writeExclusive(path: string, bytes: Buffer) {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}

async function syncDir(dir: string) {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

export type SpendJournal = {
  reserve(raw: unknown): Promise<SpendDecision>;
};

/**
 * Durable reservation journal. One O_EXCL file per nonce (replay guard) plus an O_EXCL
 * lock serializing cumulative checks. A leftover lock or unreadable entry is treated as
 * ambiguous and blocks spending until an owner inspects the journal.
 */
export function createSpendJournal(directory: string, policy: SpendPolicy,
  deps: { readonly now: () => number; readonly uid?: number }): SpendJournal {
  const dir = resolve(directory);
  const frozen = createSpendPolicy(policy);
  const uid = deps.uid ?? process.geteuid?.() ?? -1;
  const lockPath = join(dir, 'reserve.lock');

  return Object.freeze({
    async reserve(raw: unknown): Promise<SpendDecision> {
      const decision = validateSpend(frozen, raw, deps.now());
      if (!decision.ok) return decision;
      const request = parseTreasuryRequest(raw)!;
      await checkJournalDir(dir, uid);
      try {
        await writeExclusive(lockPath, Buffer.from(String(process.pid)));
      } catch {
        throw new SpendPolicyError('Spend journal is locked or ambiguous; refusing to reserve.');
      }
      let committed = false;
      try {
        const names = await readdir(dir);
        if (names.length > MAX_JOURNAL_ENTRIES) throw new SpendPolicyError('Spend journal is full.');
        let daySpend = 0n;
        let missionSpend = 0n;
        for (const name of names) {
          if (name === 'reserve.lock') continue;
          const match = /^n-([0-9a-f]{64})\.json$/.exec(name);
          if (!match) throw new SpendPolicyError('Spend journal contains an unexpected entry.');
          let entry;
          try { entry = await readEntry(join(dir, name), uid); } catch {
            throw new SpendPolicyError('Spend journal entry is unreadable.');
          }
          if (entry.nonce !== match[1]) throw new SpendPolicyError('Spend journal entry is inconsistent.');
          if (entry.nonce === request.nonce || entry.transactionSha256 === request.transactionSha256) {
            return Object.freeze({ ok: false, reason: 'nonce_replayed' });
          }
          if (entry.accountId !== request.accountId || entry.agentId !== request.agentId) continue;
          if (entry.missionId === request.missionId) missionSpend += BigInt(entry.totalTinybar);
          if (entry.day === decision.day) daySpend += BigInt(entry.totalTinybar);
        }
        if (daySpend + BigInt(decision.totalTinybar) > BigInt(frozen.maxPerAgentDayTinybar)) {
          return Object.freeze({ ok: false, reason: 'daily_limit_exceeded' });
        }
        if (missionSpend + BigInt(decision.totalTinybar) > BigInt(frozen.maxPerMissionTinybar)) {
          return Object.freeze({ ok: false, reason: 'mission_limit_exceeded' });
        }
        // Re-check after I/O so a slow journal cannot extend a request or post it on the wrong day.
        const current = validateSpend(frozen, request, deps.now());
        if (!current.ok) return current;
        if (current.day !== decision.day) return Object.freeze({ ok: false, reason: 'utc_day_changed' });
        const record = {
          accountId: request.accountId, agentId: request.agentId, missionId: request.missionId,
          day: decision.day, nonce: request.nonce, transactionSha256: request.transactionSha256,
          totalTinybar: decision.totalTinybar,
        };
        try {
          await writeExclusive(join(dir, `n-${request.nonce}.json`), Buffer.from(JSON.stringify(record)));
          await syncDir(dir);
        } catch {
          throw new SpendPolicyError('Reservation failed or duplicate nonce; not reserved.');
        }
        committed = true;
        return decision;
      } finally {
        try { await unlink(lockPath); await syncDir(dir); } catch {
          // Leaving the lock behind blocks further spends (fail closed).
          if (committed) throw new SpendPolicyError('Reserved, but journal lock could not be released.');
        }
      }
    },
  });
}
