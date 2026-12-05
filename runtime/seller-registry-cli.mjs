import { createPrivateKey } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { prepareSellerSubmission, proofLimit, sellerOrigin, submissionPath, verifySellerSubmission } from './seller-manifest.mjs';

function localBytes(path, limit, privateKey = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (privateKey ? constants.O_NOFOLLOW : 0));
  const result = Buffer.alloc(limit + 1);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (privateKey && (stat.uid !== process.getuid?.() || stat.mode & 0o077))) {
      throw new Error(privateKey ? 'The Ed25519 key file must be owner-only.' : 'Expected a local regular file.');
    }
    let size = 0;
    while (size < result.length) {
      const read = readSync(fd, result, size, result.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size > limit) throw new Error('The local input is too large.');
    return result.subarray(0, size);
  } catch (error) {
    result.fill(0);
    throw error;
  } finally { closeSync(fd); }
}

const localJson = path => JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(localBytes(path, proofLimit)));

async function statusResponse(origin, response, expectedId) {
  if (response.redirected || new URL(response.url).origin !== origin || ![200, 201].includes(response.status)) {
    throw new Error(`Registry returned HTTP ${response.status}. Keep the saved draft to resume.`);
  }
  if (!response.body || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    throw new Error('Expected a JSON registry receipt.');
  }
  const header = response.headers.get('content-length');
  if (header && Number(header) > proofLimit) throw new Error('Registry response is too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > proofLimit) throw new Error('Registry response is too large.');
    chunks.push(Buffer.from(chunk));
  }
  const result = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks)));
  if (result?.submission_id !== expectedId || result.review_status !== 'pending_review' ||
      result.purchase_enabled !== false || result.public_invoke_enabled !== false ||
      result.status_url !== origin + submissionPath + '/' + expectedId) throw new Error('Registry receipt did not match.');
  return result;
}

const [command, root, ...args] = process.argv.slice(2);
try {
  const origin = sellerOrigin(root);
  if (command === 'prepare' && args.length === 3) {
    const [manifestPath, privatePath, draftPath] = args;
    const manifest = localJson(manifestPath);
    const keyBytes = localBytes(privatePath, proofLimit, true);
    let proof;
    try {
      proof = prepareSellerSubmission(origin, manifest, createPrivateKey(keyBytes));
    } finally { keyBytes.fill(0); }
    writeFileSync(draftPath, JSON.stringify(proof) + '\n', {mode: 0o600, flag: 'wx'});
    const {submission_id, seller_id} = verifySellerSubmission(proof, origin);
    console.log(JSON.stringify({submission_id, seller_id, status: 'draft'}));
  } else if (command === 'submit' && args.length === 1) {
    const proof = localJson(args[0]);
    const verified = verifySellerSubmission(proof, origin);
    const response = await fetch(origin + submissionPath, {method: 'POST', redirect: 'error', credentials: 'omit',
      headers: {'content-type': 'application/json'}, body: JSON.stringify(proof), signal: AbortSignal.timeout(10000)});
    console.log(JSON.stringify(await statusResponse(origin, response, verified.submission_id)));
  } else if (command === 'status' && args.length === 1 && args[0].length === 64 && /^[0-9a-f]{64}$/.test(args[0])) {
    const response = await fetch(origin + submissionPath + '/' + args[0], {redirect: 'error', credentials: 'omit',
      signal: AbortSignal.timeout(10000)});
    console.log(JSON.stringify(await statusResponse(origin, response, args[0])));
  } else throw new Error('usage');
} catch (error) {
  console.error(error.message === 'usage'
    ? 'Usage: node runtime/seller-registry-cli.mjs (prepare ORIGIN MANIFEST KEY DRAFT | submit ORIGIN DRAFT | status ORIGIN SUBMISSION_ID)'
    : 'Seller operation did not complete. Check the arguments and registry; keep the draft to retry.');
  process.exitCode = error.message === 'usage' ? 2 : 1;
}
