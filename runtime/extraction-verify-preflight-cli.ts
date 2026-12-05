import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createMainnetAccountKeyResolver } from '../packages/payments/account-key.ts';
import { createHostedVerifyOnly, createPrivateHederaFacilitator } from '../packages/payments/hosted-facilitator.ts';
import { privateFacilitatorConfig } from '../packages/payments/private-facilitator-config.ts';
import { isQuoteOrderId } from '../packages/payments/quote-admission.ts';
import { checkoutConfig } from './checkout-http.ts';
import { openReadinessDatabase } from './extraction-readiness.ts';
import { recordExtractionVerifyEvidence } from './extraction-verify-preflight.ts';

async function privateSignature(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 65_538) {
      throw new Error('Expected a private signature file');
    }
    const bytes = Buffer.alloc(65_539);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size === bytes.length) throw new Error('Signature file is too large');
    const signature = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)).trim();
    if (signature.length > 65_536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) throw new Error('Invalid signature file');
    return signature;
  } finally { await handle.close(); }
}

const [file, orderId, provider, signatureFile, evidenceFile, optIn] = process.argv.slice(2);
const local = provider === 'self-hosted-hedera';
if (process.argv.length !== 8 || !file || !isQuoteOrderId(orderId) || !signatureFile || !evidenceFile ||
    (provider !== 'blocky402' && provider !== 'amnt' && !local) || optIn !== (local ? '--private-verify' : '--hosted-verify')) {
  console.error('Usage: node runtime/extraction-verify-preflight-cli.ts DATABASE ORDER_ID PROVIDER SIGNATURE_FILE EVIDENCE_FILE (--hosted-verify | --private-verify)');
  process.exitCode = 2;
} else {
  let status = 'preflight_unavailable';
  try {
    const checkout = checkoutConfig(process.env);
    const signature = await privateSignature(signatureFile);
    const resolveKey = createMainnetAccountKeyResolver(fetch);
    const verify = local ? createPrivateHederaFacilitator(privateFacilitatorConfig(process.env, checkout.feePayer), resolveKey, fetch).verifyOnly
      : createHostedVerifyOnly(provider, resolveKey, fetch);
    const db = openReadinessDatabase(file);
    try { status = await recordExtractionVerifyEvidence(db, orderId, checkout, provider, signature, evidenceFile,
      verify, 'hosted_verify_only'); }
    finally { db.close(); }
  } catch { /* Local input and provider setup errors stay private. */ }
  console.log(JSON.stringify({ scope: 'hosted_verify_only', status }));
  process.exitCode = status === 'evidence_saved' ? 0 : 1;
}
