import { advertisedEndpoint, maxLimit, object } from './search.ts';

const otherNetworks = new Set([
  'hedera:testnet', 'hedera:previewnet', 'base', 'base:mainnet', 'base:sepolia',
  'ethereum', 'ethereum:mainnet', 'ethereum:sepolia', 'solana', 'solana:mainnet',
  'eip155:1', 'eip155:8453', 'eip155:84532',
]);
const otherTokens = new Set(['USDC', 'USDT', 'DAI', 'ETH', 'WETH', 'WHBAR', 'SOL']);

function declared(field: unknown) {
  const entry = object(field);
  return entry?.status === 'advertised' ? entry.value : null;
}

function declaredText(field: unknown) {
  const value = declared(field);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function networkFit(network: string | null) {
  const label = network?.toLowerCase().replace(/[ _-]+/g, ':');
  if (label === 'hedera:mainnet') return 'advertised_match';
  if (label && otherNetworks.has(label)) return 'incompatible';
  return 'needs_review';
}

function assetFit(asset: string | null) {
  const label = asset?.toUpperCase();
  if (label === '0.0.0' || label === 'HBAR' || label === 'NATIVE HBAR') return 'advertised_match';
  if (label && (otherTokens.has(label) || /^\d+\.\d+\.\d+$/.test(label))) return 'incompatible';
  return 'needs_review';
}

function assessListing(raw: unknown) {
  const row = object(raw);
  if (!row || typeof row.uaid !== 'string' || !/^uaid:[^\s]+$/u.test(row.uaid)) {
    throw new Error('Each shortlist entry must contain a UAID.');
  }
  const endpoints = Array.isArray(row.endpoints)
    ? row.endpoints.flatMap((entry) => advertisedEndpoint(object(entry)?.url) ?? []) : [];
  const capabilities: string[] = Array.isArray(row.capabilities)
    ? row.capabilities.filter((value): value is string => typeof value === 'string') : [];
  const relevant = capabilities.filter((label) => /^(document|evidence)[ _-]extraction$/i.test(label.trim()));

  const payment = object(row.payment);
  const amount = declared(payment?.price_usdc);
  const price = typeof amount === 'number' && Number.isFinite(amount) && amount >= 0
    ? { amount, unit: 'USDC' } : null;
  const network = declaredText(payment?.network);
  const asset = declaredText(payment?.asset);
  const networkMatch = networkFit(network);
  const assetMatch = assetFit(asset);
  const incompatible: string[] = [];
  const review = ['Verify response time against the requested delivery window.'];
  if (!endpoints.length) review.push('Obtain a service endpoint.');
  if (!relevant.length) review.push('Confirm evidence extraction capability.');
  if (price) incompatible.push('The advertised USDC price uses a different unit from the required native-HBAR quote in tinybar.');
  else review.push('Obtain a native-HBAR quote in tinybar.');
  if (networkMatch === 'incompatible') incompatible.push('The advertised settlement network differs from Hedera Mainnet.');
  if (assetMatch === 'incompatible') incompatible.push('The advertised settlement asset differs from native HBAR.');
  if (networkMatch === 'needs_review') review.push('Establish the exact settlement network.');
  if (assetMatch === 'needs_review') review.push('Establish the settlement asset.');

  return {
    uaid: row.uaid,
    status: incompatible.length ? 'incompatible_advertised_terms' : 'needs_review',
    advertised_endpoints: endpoints,
    relevant_advertised_capabilities: relevant,
    advertised_price: price,
    settlement_network: { advertised: network, fit: networkMatch },
    settlement_asset: { advertised: asset, fit: assetMatch },
    response_time_ms: null,
    incompatible,
    review,
  };
}

export function assessShortlist(input: unknown) {
  const rows = object(input)?.shortlist;
  if (!Array.isArray(rows) || rows.length > maxLimit) throw new Error(`Expected a HOL shortlist of up to ${maxLimit} entries.`);
  return {
    decision: { worker: 'local', reason: 'No independently verified supplier in this discovery report.' },
    candidates: rows.map(assessListing),
  };
}
