import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const contracts = new URL('../../contracts/', import.meta.url);
const catalogUrl = new URL('services.json', contracts);
const publicFilesUrl = new URL('../../runtime/public-contract-files.json', import.meta.url);
const profileUrl = new URL('./fixtures/text-inference-quote-profile.json', import.meta.url);

function renderCatalog(textInferenceQuotes) {
  const source = readFileSync(catalogUrl, 'utf8');
  const catalog = JSON.parse(source);
  if (catalog.version !== 1 || !Array.isArray(catalog.services)) {
    throw new Error('Expected the checked-in version 1 service catalog.');
  }
  const inferenceRows = catalog.services.filter(service => service.id === 'text-inference');
  const [inference] = inferenceRows;
  if (inferenceRows.length !== 1 || inference.status !== 'local' || inference.purchase_enabled !== false ||
      inference.public_invoke_enabled !== false || 'public_quote' in inference || 'public_quote_v2' in inference) {
    throw new Error('Expected the checked-in local text-inference entry.');
  }
  if (!textInferenceQuotes) return source;

  const extraction = catalog.services.find(service => service.id === 'evidence-extraction');
  const { mode, method, url, authorization, bearer_encoding } = extraction?.public_quote ?? {};
  if (mode !== 'quote-only' || method !== 'POST' || url !== 'https://nograos.com/api/quotes' ||
      authorization !== 'per-order-bearer' || bearer_encoding !== '32 random bytes as 64 lowercase hex characters') {
    throw new Error('Expected the existing buyer quote transport.');
  }

  const { order_version, sample_order, instructions } = JSON.parse(readFileSync(profileUrl, 'utf8'));
  const publicFiles = JSON.parse(readFileSync(publicFilesUrl, 'utf8'));
  if (order_version !== 2 || typeof sample_order !== 'string' || !publicFiles.includes(sample_order) ||
      instructions !== 'order-v1.md#text-inference-quotes' || !publicFiles.includes('order-v1.md')) {
    throw new Error('The inference quote profile must point to staged public contract files.');
  }
  const sample = JSON.parse(readFileSync(new URL(sample_order, contracts), 'utf8'));
  if (sample.version !== order_version || sample.service_id !== inference.id) {
    throw new Error('The inference quote sample does not match the quote profile.');
  }

  inference.public_quote_v2 = { mode, order_version, method, url, authorization, bearer_encoding,
    sample_order, instructions };
  return JSON.stringify(catalog, null, 2) + '\n';
}

try {
  const { values } = parseArgs({ options: {
    'text-inference-quotes': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log(`Usage: node deploy/web/render-service-catalog.mjs [--text-inference-quotes]

The default writes the checked-in catalog to stdout. Use the opt-in flag after
verifying the staged v2 quote-only rollout. Render once and copy the same bytes
to the staged web dist/contracts/services.json after build and the staged A2A
release's contracts/services.json before startup.`);
  } else {
    process.stdout.write(renderCatalog(values['text-inference-quotes']));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
