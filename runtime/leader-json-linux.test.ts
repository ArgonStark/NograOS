import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { leaderJsonChannel } from './leader-json-channel.ts';
import { createMarketServer } from './market-http.ts';

test('a live private loopback channel returns the Linux sandbox output from the enrolled worker', {
  skip: process.platform !== 'linux',
}, async () => {
  const credential = randomBytes(32).toString('hex');
  const channel = leaderJsonChannel(credential);
  const path = '/worker/testnet-json/next';
  const config = { origin: 'http://127.0.0.1' };
  // Isolate concurrent rehearsals on ephemeral ports, keeping the production channel path and headers.
  const server = createMarketServer(
    config,
    async (request) =>
      channel.handle(
        new Request('http://127.0.0.1:18987' + path, {
          method: request.method,
          headers: request.headers,
          body: await request.text(),
        }),
      ),
    path,
    true,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    config.origin = 'http://127.0.0.1:' + address.port;
    const script = `
import os,sys,time
sys.path.insert(0,sys.argv[1])
from leader_json_worker import work_once
from worker_channel import post
from json_private_delivery import execute_json
assert execute_json(b"{}")["valid"]
def exchange(_, endpoint, token, body):
    return post(int(sys.argv[2]),endpoint,token,body)
for i in range(35):
    work_once(os.environ["NOGRA_TESTNET_WORKER_TOKEN"],exchange=exchange)
    time.sleep(.04)
`;
    const work = promisify(execFile)('python3', [
      '-I',
      '-B',
      '-c',
      script,
      fileURLToPath(new URL('./', import.meta.url)),
      String(address.port),
    ], { timeout: 8000, env: { PATH: process.env.PATH, NOGRA_TESTNET_WORKER_TOKEN: credential } });
    const cutoff = Date.now() + 4500;
    while (!channel.available() && Date.now() < cutoff) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(channel.available());
    const report = await channel.execute('{"b":2,"a":1}');
    assert.equal(report.canonical_json, '{"a":1,"b":2}');
    assert.equal(report.canonical_sha256, '43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777');
    await work;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
