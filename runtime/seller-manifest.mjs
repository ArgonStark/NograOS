import { createHash, createPublicKey, sign, verify } from 'node:crypto';

export const submissionPath = '/api/sellers/v1/submissions';
export const catalogPath = '/api/sellers/v1/catalog';
export const manifestLimit = 8192;
export const proofLimit = 16384;
const hash = value => createHash('sha256').update(value).digest('hex');
const capabilities = new Set(['agent-service', 'data', 'inference', 'compute']);
const protocols = new Set(['a2a:1.0', 'http:json']);
const networks = new Set(['hedera:mainnet', 'hedera:testnet']);
const media = new Set(['application/json', 'text/plain', 'text/csv']);
const maxAmount = 9_223_372_036_854_775_807n;

function record(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function literal(value, expression) {
  return typeof value === 'string' && expression.exec(value)?.[0] === value;
}

function safeText(value, max) {
  return typeof value === 'string' && value === value.trim() && value.length > 0 && value.isWellFormed() &&
    Buffer.byteLength(value) <= max && !/\p{Cc}/u.test(value);
}

export function sellerOrigin(input) {
  const url = new URL(input);
  const localHttp = url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port;
  if ((url.protocol !== 'https:' && !localHttp) || input !== url.origin) {
    throw new Error('Expected an HTTPS origin or an explicit local 127.0.0.1 origin.');
  }
  return url.origin;
}

export function sellerManifest(input) {
  if (!record(input, ['version', 'service_id', 'revision', 'name', 'description', 'capability', 'protocol',
    'endpoint', 'input_media_type', 'output_media_type', 'billing']) || input.version !== 1 ||
      !literal(input.service_id, /^[a-z][a-z0-9-]{1,63}$/) || !Number.isSafeInteger(input.revision) ||
      input.revision < 1 || input.revision > 1000000 || !safeText(input.name, 96) ||
      !safeText(input.description, 512) || !capabilities.has(input.capability) || !protocols.has(input.protocol) ||
      !media.has(input.input_media_type) || !media.has(input.output_media_type) || !safeText(input.endpoint, 512)) {
    throw new Error('Invalid seller service manifest.');
  }
  const endpoint = new URL(input.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash || endpoint.search ||
      endpoint.href !== input.endpoint) throw new Error('Expected a canonical HTTPS service endpoint.');
  const bill = input.billing;
  if (!record(bill, ['network', 'asset', 'price_atomic', 'recipient']) || !networks.has(bill.network) ||
      bill.asset !== '0.0.0' || !literal(bill.price_atomic, /^[1-9]\d{0,18}$/) ||
      BigInt(bill.price_atomic) > maxAmount || !literal(bill.recipient, /^0\.0\.[1-9]\d{0,18}$/) ||
      BigInt(bill.recipient.split('.')[2]) > maxAmount) throw new Error('Invalid native HBAR billing declaration.');
  return {
    version: 1, service_id: input.service_id, revision: input.revision, name: input.name, description: input.description,
    capability: input.capability, protocol: input.protocol, endpoint: endpoint.href,
    input_media_type: input.input_media_type, output_media_type: input.output_media_type,
    billing: {network: bill.network, asset: bill.asset, price_atomic: bill.price_atomic, recipient: bill.recipient},
  };
}

function signedBody(audience, key, manifest) {
  return {
    kind: 'nograos.seller_submission.v1',
    audience: sellerOrigin(audience),
    public_key: key,
    manifest: sellerManifest(manifest),
  };
}

export function prepareSellerSubmission(audience, manifest, privateKey) {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Expected a private Ed25519 key.');
  }
  const key = createPublicKey(privateKey).export({format: 'der', type: 'spki'}).toString('base64url');
  const body = signedBody(audience, key, manifest);
  const bytes = Buffer.from(JSON.stringify(body));
  return {payload: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url')};
}

function decode(value, maxBytes) {
  if (!literal(value, /^[A-Za-z0-9_-]+$/) || value.length > Math.ceil(maxBytes * 4 / 3)) {
    throw new Error('Invalid base64url proof.');
  }
  const data = Buffer.from(value, 'base64url');
  if (data.toString('base64url') !== value) throw new Error('Invalid base64url proof.');
  return data;
}

export function verifySellerSubmission(proof, audience) {
  if (!record(proof, ['payload', 'signature'])) throw new Error('Invalid seller proof.');
  const bytes = decode(proof.payload, manifestLimit);
  const signature = decode(proof.signature, 64);
  const payload = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  if (!record(payload, ['kind', 'audience', 'public_key', 'manifest']) || payload.kind !== 'nograos.seller_submission.v1' ||
      payload.audience !== audience) throw new Error('Seller proof belongs to another operation or registry.');
  const rawKey = decode(payload.public_key, 44);
  const key = createPublicKey({key: rawKey, format: 'der', type: 'spki'});
  const canonical = signedBody(audience, payload.public_key, payload.manifest);
  if (key.asymmetricKeyType !== 'ed25519' || !rawKey.equals(key.export({format: 'der', type: 'spki'})) ||
      !bytes.equals(Buffer.from(JSON.stringify(canonical))) || signature.length !== 64 ||
      !verify(null, bytes, key, signature)) throw new Error('Seller signature is invalid.');
  return {
    submission_id: hash(bytes),
    seller_id: 'ed25519:' + hash(rawKey),
    manifest: canonical.manifest,
  };
}
