import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assessShortlist } from './assessment.ts';

const fixtureFile = fileURLToPath(new URL('./fixtures/supplier-shortlist.json', import.meta.url));
const fixture = JSON.parse(readFileSync(fixtureFile, 'utf8'));
const reported = (value: string | number) => ({ status: 'advertised', value });

test('reports incompatible network and token with the zero USDC price intact', () => {
  const report = assessShortlist(fixture);
  const [supplier] = report.candidates;
  assert.deepEqual(supplier.advertised_price, { amount: 0, unit: 'USDC' });
  assert.deepEqual(supplier.settlement_network, { advertised: 'base', fit: 'incompatible' });
  assert.deepEqual(supplier.settlement_asset, { advertised: 'USDC', fit: 'incompatible' });
  assert.deepEqual(supplier.relevant_advertised_capabilities, ['document-extraction']);
  assert.deepEqual(supplier.advertised_endpoints, ['https://worker.example.com/a2a']);
  assert.equal(supplier.response_time_ms, null);
  assert.equal(supplier.status, 'incompatible_advertised_terms');
  assert.equal(report.decision.worker, 'local');
});

test('missing terms, names and registry metadata do not establish supplier capability or settlement', () => {
  const row = { ...fixture.shortlist[1], verified: true, nativeNetwork: 'hedera:mainnet' };
  const [supplier] = assessShortlist({ shortlist: [row] }).candidates;
  assert.deepEqual(supplier.relevant_advertised_capabilities, []);
  assert.deepEqual(supplier.advertised_endpoints, []);
  assert.equal(supplier.advertised_price, null);
  assert.deepEqual(supplier.settlement_asset, { advertised: null, fit: 'needs_review' });
  assert.deepEqual(supplier.settlement_network, { advertised: null, fit: 'needs_review' });
  assert.equal(supplier.response_time_ms, null);
  assert.equal(supplier.status, 'needs_review');
  assert.deepEqual(supplier.incompatible, []);
});

test('a USDC price and a generic Hedera label do not identify the settlement token or chain', () => {
  const row = { ...fixture.shortlist[0], payment: { price_usdc: reported(0), network: reported('Hedera') } };
  const [supplier] = assessShortlist({ shortlist: [row] }).candidates;
  assert.deepEqual(supplier.settlement_network, { advertised: 'Hedera', fit: 'needs_review' });
  assert.deepEqual(supplier.settlement_asset, { advertised: null, fit: 'needs_review' });
  assert.deepEqual(supplier.advertised_price, { amount: 0, unit: 'USDC' });
});

test('even explicitly matching settlement claims still select the local worker', () => {
  const row = { ...fixture.shortlist[0], payment: { network: reported('hedera:mainnet'), asset: reported('0.0.0') } };
  const report = assessShortlist({ shortlist: [row] });
  const [supplier] = report.candidates;
  assert.equal(supplier.settlement_network.fit, 'advertised_match');
  assert.equal(supplier.settlement_asset.fit, 'advertised_match');
  assert.equal(supplier.status, 'needs_review');
  assert.equal(report.decision.worker, 'local');
});

test('empty shortlists select the local worker and malformed input is refused', () => {
  const empty = assessShortlist({ shortlist: [] });
  assert.equal(empty.decision.worker, 'local');
  assert.deepEqual(empty.candidates, []);
  assert.throws(() => assessShortlist({ hits: [] }), /shortlist/);
  assert.throws(() => assessShortlist({ shortlist: [{}] }), /UAID/);
});

test('offline CLI reads the saved shortlist and prints the assessment', () => {
  const cli = fileURLToPath(new URL('./assess-cli.ts', import.meta.url));
  const output = execFileSync(process.execPath, [cli, fixtureFile], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), assessShortlist(fixture));
});
