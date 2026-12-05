import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./ens-records-preflight.ts', import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', env: {...process.env, ENS_RPC_URL: 'http://127.0.0.1:9'}});

test('the preflight rejects bad arguments before any network call', () => {
  for (const args of [[], ['nograos.eth'], ['nograos.eth', 'agent-endpoint[a2a]'], ['nograos.com', 'k', 'v'], ['nograos.eth', 'bad key!', 'v'], ['nograos.eth', 'k', '']]) {
    assert.equal(run(...args).status, 2, args.join(' '));
  }
});

test('an unreachable RPC fails closed with exit 4 and never prints the RPC address', () => {
  const result = run('nograos.eth', 'agent-endpoint[a2a]', 'https://nograos.com/a2a/v1');
  assert.equal(result.status, 4);
  assert.ok(!result.stdout.includes('127.0.0.1'));
  assert.equal(JSON.parse(result.stdout).status, 'unknown');
});

test('the preflight has no signing or sending path', async () => {
  const source = await (await import('node:fs/promises')).readFile(script, 'utf8');
  for (const forbidden of ['privateKey', 'sendTransaction', 'writeContract', 'signMessage', 'createWalletClient', 'privateKeyToAccount']) {
    assert.ok(!source.includes(forbidden), forbidden);
  }
});
