import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readServices } from '../../apps/mission-control/src/marketCatalog.ts';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('./render-service-catalog.mjs', import.meta.url));
const source = await readFile(new URL('../../contracts/services.json', import.meta.url), 'utf8');
const options = { env: { NODE_NO_WARNINGS: '1' }, timeout: 5000 };

test('default keeps the checked-in bytes and leaves inference local', async () => {
  const { stdout } = await run(process.execPath, [cli], options);
  assert.equal(stdout, source);
  const inference = readServices(JSON.parse(stdout)).find(service => service.id === 'text-inference');
  assert.equal(inference.status, 'local');
  assert.equal(inference.public_quote_v2, undefined);
});

test('explicit opt-in adds only the v2 quote descriptor to the compatible catalog', async () => {
  const { stdout } = await run(process.execPath, [cli, '--text-inference-quotes'], options);
  const catalog = JSON.parse(stdout);
  assert.equal(readServices(catalog).length, 3);
  const inference = catalog.services.find(service => service.id === 'text-inference');
  const descriptor = inference.public_quote_v2;
  assert.deepEqual(descriptor, {
    mode: 'quote-only', order_version: 2, method: 'POST', url: 'https://nograos.com/api/quotes',
    authorization: 'per-order-bearer', bearer_encoding: '32 random bytes as 64 lowercase hex characters',
    sample_order: 'examples/text-inference-quote.json', instructions: 'order-v1.md#text-inference-quotes',
  });
  assert.equal(inference.purchase_enabled, false);
  assert.equal(inference.public_invoke_enabled, false);
  assert.equal(inference.public_quote, undefined);
  const sample = JSON.parse(await readFile(new URL('../../contracts/' + descriptor.sample_order, import.meta.url), 'utf8'));
  assert.deepEqual([sample.version, sample.service_id], [descriptor.order_version, inference.id]);
  delete inference.public_quote_v2;
  assert.deepEqual(catalog, JSON.parse(source));
  const repeated = await run(process.execPath, [cli, '--text-inference-quotes'], options);
  assert.equal(repeated.stdout, stdout);
});

test('the dedicated pilot publishes exactly the policy consumed by Rust', async () => {
  const { stdout } = await run(process.execPath, [cli, '--dedicated-inference-pilot'], options);
  const inference = readServices(JSON.parse(stdout)).find(service => service.id === 'text-inference');
  const source = JSON.parse(await readFile(new URL('../../contracts/text-inference-pilot.json', import.meta.url), 'utf8'));
  assert.equal(inference.public_quote_v2.mode, 'quote-only');
  assert.deepEqual(inference.inference_quote_limits, source);
  assert.equal(inference.purchase_enabled, false);
  assert.equal(inference.public_invoke_enabled, false);
});
