import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildExplorerProof, replayDifferences, defaultCardUrl, type CardResponse, type ExplorerSession } from './explorer-proof.ts';

// Synthetic fixtures. The block, hashes and account are made up for QA, not read from Ethereum.
const hash = '0x' + 'ab'.repeat(32);
const account = '0xdC848f8Ce25BFAdD7105DD902BcB162f656Cf044';
const resolverAddress = '0x1111111111111111111111111111111111111111';
const evidence = {universal_resolver: '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe', implementation: '0x2222222222222222222222222222222222222222', universal_resolver_version: 'v2'};
const cardJson = JSON.stringify({name: 'NograOS service directory', version: '1.1.0', supportedInterfaces: [{url: 'https://nograos.com/a2a/v1'}], skills: [{id: 'list-available-services'}]});
const cardBytes = new TextEncoder().encode(cardJson);
const goodCard = async (): Promise<CardResponse> => ({status: 200, contentType: 'application/json', body: cardBytes});
const instant = async () => {};

function session(text: Record<string, string | null> = {}, over: Partial<ExplorerSession> & {addr?: string | null; resolver?: string | null} = {}): ExplorerSession {
  const {addr = account, resolver = resolverAddress, ...rest} = over;
  return {
    chain_id: 1, block: {number: 21_000_000n, hash, timestamp: 1_796_400_000n}, evidence,
    readAddress: async () => addr,
    getResolver: async () => resolver ? {resolver, getText: async key => text[key] ?? null} : null,
    readCanonicalBlockHash: async () => hash,
    ...rest,
  };
}
const build = (s: ExplorerSession, extra = {}) =>
  buildExplorerProof({name: 'nograos.eth', session: s, fetchCard: goodCard, sleep: instant, ...extra});

const full = {'agent-context': 'NograOS provider (QA fixture)', 'agent-endpoint[a2a]': defaultCardUrl};

test('a complete proof records block, hash, UTC time, resolver and the endpoint-to-card match', async () => {
  const proof = await build(session(full), {now: () => 1_796_400_100_000});
  assert.equal(proof.status, 'complete');
  assert.deepEqual(proof.onchain.block, {number: '21000000', hash, timestamp_unix_s: 1796400000, timestamp_utc: '2026-12-04T16:00:00.000Z', still_canonical: true});
  assert.equal(proof.onchain.resolver.address, resolverAddress);
  assert.equal(proof.onchain.resolver.universal_resolver_version, 'v2');
  assert.equal(proof.onchain.address.state, 'present');
  assert.equal(proof.onchain.endpoints.a2a.value, defaultCardUrl);
  assert.deepEqual(proof.offchain.endpoint_card_match, {state: 'matches_card_url', matched: defaultCardUrl});
  assert.equal(proof.offchain.agent_card.sha256, createHash('sha256').update(cardBytes).digest('hex'));
  assert.equal(proof.offchain.agent_card.fetched_at, '2026-12-04T16:01:40.000Z');
  assert.deepEqual(proof.offchain.agent_card.summary?.skills, ['list-available-services']);
  assert.deepEqual(proof.budget, {spent_tinybar: '0', writes: false});
});

test('absent fields are listed, never invented: no ENSIP-25 input, mcp and web absent', async () => {
  const proof = await build(session(full));
  assert.deepEqual(proof.missing_fields, ['agent-endpoint[mcp]', 'agent-endpoint[web]', 'ensip-25']);
  assert.equal(proof.onchain.ensip25.state, 'missing');
  assert.equal(proof.onchain.endpoints.mcp.state, 'absent');
});

test('an endpoint equal to a declared card interface also matches', async () => {
  const proof = await build(session({...full, 'agent-endpoint[a2a]': 'https://nograos.com/a2a/v1'}));
  assert.deepEqual(proof.offchain.endpoint_card_match, {state: 'matches_interface', matched: 'https://nograos.com/a2a/v1'});
  assert.equal(proof.status, 'complete');
});

test('an endpoint that is neither the card nor one of its interfaces is a conflict', async () => {
  const proof = await build(session({...full, 'agent-endpoint[a2a]': 'https://example.org/agent-card.json'}));
  assert.equal(proof.offchain.endpoint_card_match.state, 'mismatch');
  assert.equal(proof.status, 'conflict');
  assert.ok(proof.missing_fields.includes('endpoint_card_match'));
});

test('the live shape of nograos.eth (address only) is incomplete and names the missing endpoint', async () => {
  const proof = await build(session({}));
  assert.equal(proof.status, 'incomplete');
  assert.equal(proof.offchain.endpoint_card_match.state, 'no_record');
  for (const field of ['agent-context', 'agent-endpoint[a2a]', 'endpoint_card_match', 'ensip-25']) assert.ok(proof.missing_fields.includes(field), field);
});

test('a name without a resolver is incomplete with the resolver missing', async () => {
  const proof = await build(session({}, {resolver: null, addr: null}));
  assert.equal(proof.onchain.resolver.state, 'absent');
  assert.equal(proof.status, 'incomplete');
  assert.ok(proof.missing_fields.includes('resolver'));
});

test('upstream down: unreadable records make the proof unknown, never complete', async () => {
  const down = session(full, {readAddress: async () => { throw new Error('rpc down'); }});
  const proof = await build(down);
  assert.equal(proof.onchain.address.state, 'unreadable');
  assert.equal(proof.status, 'unknown');
  const noResolver = await build(session(full, {getResolver: async () => { throw new Error('rpc down'); }}));
  assert.equal(noResolver.status, 'unknown');
  assert.equal(noResolver.onchain.resolver.state, 'unreadable');
});

test('a wrong chain reads no record', async () => {
  let reads = 0;
  const other = session(full, {chain_id: 5, readAddress: async () => { reads++; return account; }});
  const proof = await build(other);
  assert.equal(reads, 0);
  assert.equal(proof.status, 'unknown');
});

test('the card is a separate observation: unavailable, oversized or invalid leave the chain section untouched', async () => {
  const base = await build(session(full));
  for (const [response, state] of [
    [{status: 503, contentType: null, body: null}, 'unavailable'],
    [{status: 0, contentType: null, body: null, error: 'request failed'}, 'unavailable'],
    [{status: 200, contentType: 'text/html', body: new TextEncoder().encode('<html>')}, 'invalid'],
  ] as Array<[CardResponse, string]>) {
    const proof = await build(session(full), {fetchCard: async () => response});
    assert.equal(proof.offchain.agent_card.state, state);
    assert.deepEqual(replayDifferences(base, proof), []);
    assert.equal(proof.offchain.endpoint_card_match.state, 'card_' + state);
    assert.equal(proof.status, 'incomplete');
  }
  const thrown = await build(session(full), {fetchCard: async () => { throw new Error('boom'); }});
  assert.equal(thrown.offchain.agent_card.http_status, 0);
});

test('a block that stops being canonical during the reads makes the proof unknown', async () => {
  const changed = await build(session(full, {readCanonicalBlockHash: async () => '0x' + 'cd'.repeat(32)}));
  assert.equal(changed.onchain.block.still_canonical, false);
  assert.equal(changed.status, 'unknown');
  const failing = await build(session(full, {readCanonicalBlockHash: async () => { throw new Error('x'); }}));
  assert.equal(failing.status, 'unknown');
});

test('ENSIP-25 is recorded only from the independent registry verifier', async () => {
  const registration = (status: 'verified' | 'mismatch' | 'unknown') => async () => ({status, registry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432', record_key: 'agent-registration[0x00…][7]', agent_id: '7'});
  const verified = await build(session(full), {agentId: '7', inspectRegistration: registration('verified')});
  assert.equal(verified.onchain.ensip25.state, 'verified');
  assert.ok(!verified.missing_fields.includes('ensip-25'));
  const mismatch = await build(session(full), {agentId: '7', inspectRegistration: registration('mismatch')});
  assert.equal(mismatch.status, 'conflict');
  const unknown = await build(session(full), {agentId: '7', inspectRegistration: registration('unknown')});
  assert.equal(unknown.onchain.ensip25.state, 'unknown');
  assert.ok(unknown.missing_fields.includes('ensip-25'));
  const thrown = await build(session(full), {agentId: '7', inspectRegistration: async () => { throw new Error('x'); }});
  assert.equal(thrown.onchain.ensip25.state, 'unknown');
  const none = await build(session(full), {agentId: '7'});
  assert.equal(none.onchain.ensip25.state, 'missing');
});

test('replay: the same block gives the same chain section even when the clock and the card differ', async () => {
  const first = await build(session(full), {now: () => 1_000});
  const again = await build(session(full), {now: () => 9_999_000, fetchCard: async () => ({status: 503, contentType: null, body: null})});
  assert.deepEqual(replayDifferences(first, again), []);
  const moved = await build(session({...full, 'agent-context': 'changed'}));
  assert.deepEqual(replayDifferences(first, moved), ['onchain.agent_context']);
  const otherBlock = await build({...session(full), block: {number: 21_000_001n, hash: '0x' + 'ee'.repeat(32), timestamp: 1_796_400_012n}});
  assert.deepEqual(replayDifferences(first, otherBlock).sort(), ['onchain.block.hash', 'onchain.block.number', 'onchain.block.timestamp_unix_s']);
});

test('inputs are validated and the proof holds no endpoint URL of the RPC', async () => {
  await assert.rejects(build(session(full), {cardUrl: 'http://nograos.com/card.json'}), RangeError);
  await assert.rejects(build({...session(full), block: {number: 1n, hash: '0x12', timestamp: 1n}}), RangeError);
  const text = JSON.stringify(await build(session(full)));
  assert.ok(!/rpc|api[_-]?key|http:\/\//i.test(text.replace('Universal Resolver', '')));
});

// ---- the real command, fed saved files so it needs no network ----
const script = fileURLToPath(new URL('./explorer-cli.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'explorer-'));
const save = (name: string, value: unknown) => { const path = join(dir, name); writeFileSync(path, JSON.stringify(value)); return path; };
const chain = (text: Record<string, string>, extra = {}) => save('chain-' + Math.random().toString(36).slice(2) + '.json', {
  chain_id: 1, block: {number: '21000000', hash, timestamp: 1_796_400_000}, evidence, address: account, resolver: resolverAddress, text, ...extra,
});
const cardFile = save('card.json', {status: 200, content_type: 'application/json', body: cardJson});
const cli = (...args: string[]) => {
  const result = spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', env: {...process.env, ENS_RPC_URL: ''}});
  return {status: result.status, stdout: result.stdout, json: result.stdout.trim().startsWith('{') ? JSON.parse(result.stdout) : null, stderr: result.stderr};
};

test('the real command: complete proof exits 0, an incomplete name exits 3, a conflict exits 1', () => {
  const ok = cli('nograos.eth', '--chain-file', chain(full), '--card-file', cardFile);
  assert.equal(ok.status, 0);
  assert.equal(ok.json.schema, 'nograos.ens-explorer-proof/v1');
  assert.equal(ok.json.input, 'saved_files');
  assert.equal(ok.json.onchain.block.hash, hash);
  assert.equal(ok.json.offchain.endpoint_card_match.state, 'matches_card_url');

  const incomplete = cli('nograos.eth', '--chain-file', chain({}), '--card-file', cardFile);
  assert.equal(incomplete.status, 3);
  assert.ok(incomplete.json.missing_fields.includes('agent-endpoint[a2a]'));

  const conflict = cli('nograos.eth', '--chain-file', chain({...full, 'agent-endpoint[a2a]': 'https://example.org/c.json'}), '--card-file', cardFile);
  assert.equal(conflict.status, 1);

  const wrongChain = cli('nograos.eth', '--chain-file', chain(full, {chain_id: 5}), '--card-file', cardFile);
  assert.equal(wrongChain.status, 4);
});

test('the real command: --out writes the proof and --replay matches it, then differs once the chain data changes', () => {
  const out = join(dir, 'proof.json');
  const files = ['--chain-file', chain(full), '--card-file', cardFile];
  assert.equal(cli('nograos.eth', ...files, '--out', out).status, 0);
  const again = cli('--replay', out, ...files);
  assert.equal(again.status, 0);
  assert.equal(again.json.replay, 'match');
  assert.equal(again.json.block, '21000000');
  const changed = cli('--replay', out, '--chain-file', chain({...full, 'agent-context': 'edited'}), '--card-file', cardFile);
  assert.equal(changed.status, 1);
  assert.deepEqual(changed.json.differences, ['onchain.agent_context']);
});

test('the real command: an unreachable RPC exits 4 without echoing the RPC address', () => {
  const result = spawnSync(process.execPath, [script, 'nograos.eth', '--block', '21000000'], {
    encoding: 'utf8', env: {...process.env, ENS_RPC_URL: 'http://127.0.0.1:1/secret-key'}, timeout: 60_000,
  });
  assert.equal(result.status, 4);
  assert.equal(JSON.parse(result.stdout).status, 'unknown');
  assert.ok(!/127\.0\.0\.1|secret-key/.test(result.stdout + result.stderr));
});

test('the real command rejects bad arguments', () => {
  for (const args of [[], ['nograos.eth', '--block', 'x'], ['nograos.eth', '--agent-id', '01'], ['nograos.eth', '--chain-file', 'a.json'],
    ['--replay', 'x.json', '--block', '1'], ['a.eth', 'b.eth'], ['nograos.eth', '--bogus']]) {
    const result = cli(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Usage/);
  }
});
