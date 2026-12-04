import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { amntFeePayer, amntPreflight, facilitatorPreflight } from './facilitator-discovery.ts';

// Body of the 200 response observed on 2026-12-03 at 18:23:14 UTC.
const captured = '{"kinds":[{"x402Version":2,"scheme":"exact","network":"hedera:mainnet","extra":{"feePayer":"0.0.10571514"}}],"extensions":["bazaar"],"signers":{"hedera:*":["0.0.10571514"]}}';
const payer = '0.0.10571514';
const body = (json: string) => new Response(json, {headers: {'content-type': 'application/json'}});
const check = (json: string) => facilitatorPreflight(payer, async () => body(json));

test('captured capability matches via one anonymous GET to the fixed mainnet discovery endpoint', async () => {
  let calls = 0;
  const result = await facilitatorPreflight(payer, async request => {
    calls++;
    assert.equal(request.url, 'https://api.blocky402.com/supported');
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.deepEqual([...request.headers], [['accept', 'application/json']]);
    assert.equal(request.body, null);
    return body(captured);
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, {status: 'matched', expected_fee_payer: payer, advertised_fee_payer: payer});
});

test('requires a unique v2 exact mainnet kind and reports a changed canonical account', async () => {
  const changed = '0.0.123';
  assert.deepEqual(await check(captured.replaceAll(payer, changed)), {
    status: 'fee_payer_changed', expected_fee_payer: payer, advertised_fee_payer: changed,
  });
  for (const json of [captured.replace(':2', ':1'), captured.replace('exact', 'upto'),
    captured.replace('hedera:mainnet', 'hedera:testnet')]) assert.equal((await check(json)).status, 'kind_missing');
  const parsed = JSON.parse(captured);
  parsed.kinds.push({...parsed.kinds[0], network: 'hedera:testnet'});
  assert.equal((await check(JSON.stringify(parsed))).status, 'matched');
  parsed.kinds.push(parsed.kinds[0]);
  assert.equal((await check(JSON.stringify(parsed))).status, 'ambiguous_kind');
});

test('rejects invalid fields, duplicate keys and signer conflicts', async () => {
  for (const json of ['{', '{}', captured.replace(':2', ':"2"'), captured.replace(payer, '0.0.01'),
    captured.replace('"feePayer":', '"feePayer":"0.0.1","feePayer":'),
    captured.replace('"kinds":', '"kinds":[],"kinds":')]) {
    assert.equal((await check(json)).status, 'invalid_response');
  }
  for (const json of [captured.replace('signers', 'other'), captured.replace('["' + payer + '"]', '["0.0.9"]'),
    captured.replace('["' + payer + '"]', '["' + payer + '","0.0.9"]'),
    captured.replace('"hedera:*":', '"hedera:mainnet":[],"hedera:*":')]) {
    assert.equal((await check(json)).status, 'ambiguous_signers');
  }
});

test('invalid pin avoids network, read errors and oversized responses fail closed', async () => {
  let calls = 0;
  const failure = async () => { calls++; throw new Error('offline'); };
  assert.equal((await facilitatorPreflight('0.0.01', failure)).status, 'invalid_expected_fee_payer');
  assert.equal(calls, 0);
  assert.equal((await facilitatorPreflight(payer, failure)).status, 'read_error');
  assert.equal((await facilitatorPreflight(payer, async () => new Response(null, {status: 503}))).status, 'http_error');
  assert.equal((await check(' '.repeat(65536) + captured)).status, 'invalid_response');
});

test('timeout covers both waiting for headers and a stalled JSON body', async () => {
  for (const stallBody of [false, true]) {
    let signal: AbortSignal | undefined;
    const result = await facilitatorPreflight(payer, request => {
      signal = request.signal;
      if (!stallBody) return new Promise<Response>(() => {});
      return Promise.resolve(new Response(new ReadableStream(), {headers: {'content-type':'application/json'}}));
    }, 20);
    assert.equal(result.status, 'timeout');
    assert.equal(signal?.aborted, true);
  }
});

test('public CLI exits 0 only after a match, 1 on mismatch or read error, and 2 before discovery on invalid input', () => {
  const cli = fileURLToPath(new URL('./facilitator-preflight.ts', import.meta.url));
  const preload = `globalThis.fetch = async request => {
    console.error('fetch', request.method, request.url);
    if (process.env.PREFLIGHT_FIXTURE === 'outage') throw new Error('offline');
    return Response.json(${captured});
  };`;
  const cases = [
    { args: [payer], mode: 'captured', exit: 0, status: 'matched' },
    { args: ['0.0.123'], mode: 'captured', exit: 1, status: 'fee_payer_changed' },
    { args: [payer], mode: 'outage', exit: 1, status: 'read_error' },
    { args: [], mode: 'captured', exit: 2 },
    { args: ['0.0.01'], mode: 'captured', exit: 2 },
  ];
  for (const { args, mode, exit, status } of cases) {
    const child = spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(preload), cli, ...args,
    ], { encoding: 'utf8', env: { PREFLIGHT_FIXTURE: mode }, timeout: 8000 });
    assert.ifError(child.error);
    assert.equal(child.status, exit, child.stderr);
    const calls = child.stderr.split('\n').filter(line => line.startsWith('fetch '));
    if (status) {
      assert.deepEqual(calls, ['fetch GET https://api.blocky402.com/supported']);
      assert.equal(JSON.parse(child.stdout).status, status);
    } else {
      assert.deepEqual(calls, []);
      assert.match(child.stderr, /Usage:/);
      assert.equal(child.stdout, '');
    }
  }
});

test('AMNT discovery stays on its public endpoint and fails closed if the signer rotates', async () => {
  const calls: Request[] = [];
  for (const [advertised, expected] of [[amntFeePayer, 'matched'], [payer, 'fee_payer_changed']]) {
    const result = await amntPreflight(async request => {
      calls.push(request);
      return Response.json(JSON.parse(captured.replaceAll(payer, advertised)));
    });
    assert.equal(result.status, expected);
  }
  for (const req of calls) {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, 'https://facilitator.amnt.io/supported');
    assert.equal(req.credentials, 'omit');
    assert.deepEqual([...req.headers.keys()], ['accept']);
  }
});
