import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { base, collectOne, checkBounds, save, evm } from './review.mjs';
import { buildSwap, createApproval, freshIntent, simulateSwap } from '../treasury-executor.ts';
import { signatureRequest, walletReviewTerms, checkAtBroadcast } from './signer.mjs';
const m = JSON.parse(readFileSync(join(base, 'latest-model-review.json')));
checkBounds(m.evidence);
if (!m.canSign || m.ai.choice.choice !== 'ALLOCATE_' + m.evidence.report.intent.amount_in_tinybar)
  throw Error('Model/guard mismatch');
const approval = createApproval(
  m.evidence,
  m.evidence.report.intent_sha256.slice(0, 12),
  Math.floor(Date.now() / 1000),
);
const { events, observation } = await collectOne(approval.approval.amount_in_tinybar);
const { intent, report } = freshIntent(approval.approval, m.evidence, observation, Date.now(), events, true);
const at = Date.now();
const { tx, prepared } = buildSwap(
  walletReviewTerms(intent, report, approval.approval, at, events),
  approval.approval_sha256,
  at - 5000,
  events.posture.avoid_nodes,
);
const sim = await simulateSwap(prepared, evm);
if (!sim.ok) throw Error('Read-only Mirror simulation failed: ' + sim.reason);
const later = await collectOne(approval.approval.amount_in_tinybar);
const fresh = freshIntent(approval.approval, m.evidence, later.observation, Date.now(), later.events, true);
const again = await simulateSwap(prepared, evm);
checkAtBroadcast(prepared, fresh.intent, again, later.events, Date.now());
const request = signatureRequest(tx.toBytes(), prepared, intent.payer_account);
const receipt = {
  kind: 'unsigned_read_only_preflight',
  model_block: m.evidence.report.block.number,
  block: observation.quotes[0].block_number,
  method: request.request.method,
  account: request.request.params.signerAccountId,
  simulation: sim,
  minimum_atomic: prepared.minimum_out_usdc_atomic,
  router: prepared.contract,
  wallet_review_seconds: 95,
  broadcast_guard_block: fresh.report.block.number,
  broadcast_guard_floor: fresh.intent.minimum_out_usdc_atomic,
  broadcast_guard_simulation: again,
  mainnet_broadcast: false,
};
save('unsigned-preflight.json', receipt);
console.log(JSON.stringify(receipt));
