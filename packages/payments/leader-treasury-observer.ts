import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isCanonicalAccountId } from './account-key.ts';
import { decideTreasury, explain, sha256, tightenPolicy, verifyEvidence } from './treasury-agent.ts';
import { readPolicy } from './treasury-decision.ts';
import { previousEvents } from './treasury-events-cache.ts';
import { scanMarketEvents } from './treasury-events.ts';
import { observeTreasury } from './treasury-observer.ts';
import example from './examples/treasury-agent-policy.example.json' with { type: 'json' };

function terms(account: string) {
  if (!isCanonicalAccountId(account) || !account.startsWith('0.0.')) throw Error('Invalid public account.');
  return readPolicy(JSON.stringify({ ...example, recipient: account }));
}
const amounts = ['1000000000', '2000000000'];
const target = '1500000';
async function collect(account: string, previous?: string) {
  const policy = terms(account);
  const cached = previous && previousEvents(previous, account, Date.now());
  const events = cached || await scanMarketEvents(Date.now());
  const limits = tightenPolicy(policy, events);
  const observation = await observeTreasury(account, amounts, undefined, fetch, 8000, {
    targetUsdcAtomic: target,
    slippageBps: limits.max_slippage_bps,
    maxNetworkFeeTinybar: policy.max_network_fee_tinybar,
  });
  const value = { version: 1, network: 'hedera:mainnet', account, collected_at: Date.now(), observation, events };
  return { value, sha256: sha256(value) };
}
type Snapshot = Awaited<ReturnType<typeof collect>>;
const safeRead = (path: string, limit: number) => {
  const info = statSync(path);
  if (!info.isFile() || info.size < 2 || info.size > limit) throw Error('Invalid observation file.');
  return JSON.parse(readFileSync(path, 'utf8'));
};
function save(path: string, text: string) {
  const temp = path + '.' + process.pid + '.tmp';
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, path);
}
function review(account: string, input: Snapshot, now: number) {
  const p = terms(account);
  const { value } = input;
  if (
    !value || value.network !== 'hedera:mainnet' || value.version !== 1 || value.account !== account ||
    input.sha256 !== sha256(value) || !Number.isSafeInteger(value.collected_at) ||
    value.collected_at > now + 1500 || now - value.collected_at > 60000
  ) throw Error('Invalid or expired public observations.');
  const o = value.observation;
  if (typeof o.account !== 'object' || o.account.account !== account || !Array.isArray(o.quotes) || !o.quotes.length) {
    throw Error('Confirmed Mainnet account and venue quotes unavailable.');
  }
  const eventsAt = Date.parse(value.events.scanned_at);
  if (!Number.isFinite(eventsAt) || eventsAt > now + 1500 || now - eventsAt > 600000) {
    throw Error('Market events expired.');
  }
  const evidence = decideTreasury(p, account, amounts, o, 'mainnet_read_only', now, { events: value.events });
  const { report } = evidence, block = report.block;
  const age = now - Number(block?.timestamp) * 1000;
  if (
    !verifyEvidence(evidence) || !block || !Number.isSafeInteger(block.number) || block.number <= 0 ||
    !/^0x[0-9a-f]{96}$/.test(block.hash) || !Number.isFinite(age) || age < -1500 ||
    age > 1000 * tightenPolicy(p, value.events).max_quote_age_seconds
  ) throw Error('Confirmed Mainnet block unavailable or expired.');
  const preview = {
    version: 1,
    kind: 'unsigned_treasury_review',
    network: report.network,
    account,
    evidence_sha256: evidence.evidence_sha256,
    snapshot_sha256: input.sha256,
    decision: report.decision,
    block_url: 'https://mainnet-public.mirrornode.hedera.com/api/v1/blocks/' + block.number,
    valid_until_unix_ms: Math.floor(Number(block.timestamp) * 1000) +
      1000 * tightenPolicy(p, value.events).max_quote_age_seconds,
    approval_status: 'observation_only',
    transaction_bytes: null,
    signature: null,
    proposed_limits: report.intent,
    review: explain(evidence),
  };
  return { evidence, preview };
}
const [mode, account, input, out, ...extra] = process.argv.slice(2);
try {
  if (mode === 'collect' && account && out === undefined && !extra.length) {
    console.log(JSON.stringify(await collect(account, input)));
  } else if (mode === 'review' && account && input && out && !extra.length) {
    mkdirSync(out, { mode: 0o700, recursive: true });
    const result = review(account, safeRead(input, 1536 * 1024), Date.now());
    save(join(out, 'last-verified.json'), JSON.stringify(result, null, 2) + '\n');
    save(join(out, 'status.json'), JSON.stringify({ status: 'reviewed', ...result.preview }) + '\n');
    console.log(result.evidence.report.decision, result.evidence.evidence_sha256);
  } else throw Error('Invalid invocation.');
} catch {
  if (mode === 'review' && out && !extra.length) {
    save(
      join(out, 'status.json'),
      JSON.stringify({ status: 'unavailable', reason: 'invalid_or_expired_observations', transaction_bytes: null }) +
        '\n',
    );
  }
  console.error('Fresh verified observations are unavailable.');
  process.exitCode = mode === 'review' && out && !extra.length ? 3 : 1;
}
