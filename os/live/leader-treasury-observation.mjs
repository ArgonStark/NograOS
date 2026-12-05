// Display-only reader for the physical Leader observer's local last-verified.json contract.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const limit = 256 * 1024;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (ok) => {
  if (!ok) throw Error();
};
const asTime = (value) => {
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value);
  return ms;
};

function readPacket() {
  const home = realpathSync(homedir());
  const base = join(home, '.local/share/nograos/defi-observer');
  const dir = join(base, 'state');
  for (const name of [base, dir]) {
    const s = lstatSync(name);
    check(s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077) && realpathSync(name) === name);
  }
  const fd = openSync(
    join(dir, 'last-verified.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = fstatSync(fd);
    check(
      s.isFile() && s.nlink === 1 && s.uid === process.getuid() && !(s.mode & 0o077) && s.size > 0 && s.size <= limit,
    );
    const bytes = Buffer.alloc(s.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) break;
      offset += n;
    }
    check(offset === s.size);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)));
  } finally {
    closeSync(fd);
  }
}

try {
  const { evidence, preview: p } = readPacket();
  const r = evidence.report, account = r.account.account, block = r.block;
  const digest = hash(r), now = Date.now();
  check(r.kind === 'treasury_agent_decision_v1' && r.source === 'mainnet_read_only' && r.network === 'hedera:mainnet');
  check(
    p.version === 1 && p.kind === 'unsigned_treasury_review' && p.network === r.network &&
      p.approval_status === 'observation_only' && p.transaction_bytes === null && p.signature === null,
  );
  check(
    typeof account === 'string' && /^0\.0\.[1-9]\d{0,18}$/.test(account) && p.account === account &&
      evidence.evidence_sha256 === digest && p.evidence_sha256 === digest && /^[a-f0-9]{64}$/.test(p.snapshot_sha256),
  );
  check(p.decision === r.decision && JSON.stringify(p.proposed_limits) === JSON.stringify(r.intent));
  if (r.decision === 'hold') check(r.intent === null && r.intent_sha256 === null);
  else {check(
      r.decision === 'proposal' && r.intent?.recipient === account && r.intent.payer_account === account &&
        r.intent.network === r.network && r.intent_sha256 === hash(r.intent),
    );}
  check(
    Number.isSafeInteger(block.number) && block.number > 0 && /^0x[a-f0-9]{96}$/.test(block.hash) &&
      /^[1-9]\d{9}\.\d{9}$/.test(block.timestamp) &&
      p.block_url === 'https://mainnet-public.mirrornode.hedera.com/api/v1/blocks/' + block.number,
  );
  const age = (r.effective_policy ?? r.operator_policy).max_quote_age_seconds;
  const blockMs = Math.floor(Number(block.timestamp) * 1000), evaluated = asTime(r.evaluated_at);
  check(
    Number.isSafeInteger(age) && age >= 1 && age <= 120 && p.valid_until_unix_ms === blockMs + age * 1000 &&
      blockMs <= evaluated + 1500 && evaluated <= p.valid_until_unix_ms && evaluated <= now + 1500,
  );
  const reasons = {
    hbar_reserve_floor: 'HBAR reserve floor',
    usdc_not_associated: 'USDC is not associated',
    usdc_frozen_for_account: 'USDC is frozen',
    net_below_floor: 'Net output below minimum',
    market_event_halt: 'Market event halt',
    usdc_target_met: 'USDC target met',
    venue_quote_unavailable: 'Venue quote unavailable',
    owner_approval_required: 'Owner approval required',
  };
  check(Array.isArray(r.reasons));
  console.log(
    JSON.stringify({
      state: 'verified',
      account,
      decision: r.decision,
      block: block.number,
      as_of: r.evaluated_at,
      expires: p.valid_until_unix_ms,
      digest,
      reasons: r.reasons.filter((x) => Object.hasOwn(reasons, x)).slice(0, 3).map((x) => reasons[x]),
    }),
  );
} catch (error) {
  console.log(JSON.stringify({ state: error?.code === 'ENOENT' ? 'missing' : 'invalid' }));
}
