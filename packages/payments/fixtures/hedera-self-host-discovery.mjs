// Exercise the official SDK's Mainnet registration locally with no signer or network client.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';

const prefix = process.argv[2];
if (!prefix || process.argv.length !== 3) throw Error('Usage: node hedera-self-host-discovery.mjs SDK_PREFIX');
const sdkRoot = resolve(prefix);
const require = createRequire(join(sdkRoot, 'package.json'));
for (const name of ['core', 'hedera']) {
  const metadata = JSON.parse(await readFile(join(sdkRoot, 'node_modules', '@x402', name, 'package.json'), 'utf8'));
  assert.equal(metadata.version, '2.33.0');
}
const { x402Facilitator } = require('@x402/core/facilitator');
const { ExactHederaScheme } = require('@x402/hedera/exact/facilitator');
const { HBAR_ASSET_ID, HEDERA_MAINNET_CAIP2, createHederaVerifyPayerSignature,
  createHederaPreflightTransfer, createHederaSignAndSubmitTransaction } = require('@x402/hedera');
assert.equal(HBAR_ASSET_ID, '0.0.0');
assert.equal(HEDERA_MAINNET_CAIP2, 'hedera:mainnet');
for (const hook of [createHederaVerifyPayerSignature, createHederaPreflightTransfer, createHederaSignAndSubmitTransaction]) {
  assert.equal(typeof hook, 'function');
}

const fixtureFeePayer = '0.0.5001';
const unexpected = [];
const disabled = name => async () => {
  unexpected.push(name);
  throw Error('Fixture callback disabled');
};
const signer = {
  getAddresses: () => [fixtureFeePayer],
  verifyPayerSignature: disabled('signature'),
  preflightTransfer: disabled('preflight'),
  signAndSubmitTransaction: disabled('settlement'),
};
const facilitator = new x402Facilitator().register(HEDERA_MAINNET_CAIP2,
  new ExactHederaScheme(signer, { aliasPolicy: 'reject' }));
const supported = facilitator.getSupported();
assert.deepEqual(supported, {
  kinds: [{ x402Version: 2, scheme: 'exact', network: HEDERA_MAINNET_CAIP2, extra: { feePayer: fixtureFeePayer } }],
  extensions: [],
  signers: { 'hedera:*': [fixtureFeePayer] },
});

const requirements = { scheme: 'exact', network: HEDERA_MAINNET_CAIP2, asset: HBAR_ASSET_ID, amount: '15000',
  payTo: '0.0.5002', maxTimeoutSeconds: 60, extra: { feePayer: fixtureFeePayer, orderId: 'offline-discovery-probe' } };
const result = await facilitator.verify({ x402Version: 2,
  resource: { url: 'https://fixture.invalid/offline' }, accepted: requirements, payload: {},
}, requirements);
assert.equal(result.isValid, false);
assert.deepEqual(unexpected, []);
console.log(JSON.stringify({ scope: 'discovery_metadata_only', official_sdk: '2.33.0', supported,
  native_hbar_asset: HBAR_ASSET_ID, empty_payload_rejected: true, network_calls: 0, settlement_calls: 0 }));
