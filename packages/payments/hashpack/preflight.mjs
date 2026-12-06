import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { base, collectOne, checkBounds, save, evm } from './review.mjs';
import { buildSwap, createApproval, freshIntent, simulateSwap } from '../treasury-executor.ts';
import { signatureRequest } from './signer.mjs';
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
const { intent } = freshIntent(approval.approval, m.evidence, observation, Date.now(), events);
const { tx, prepared } = buildSwap(
  intent,
  approval.approval_sha256,
  Date.now() - 5000,
  events.posture.avoid_nodes,
);
const sim = await simulateSwap(prepared, evm);
if (!sim.ok) throw Error('Read-only Mirror simulation failed: ' + sim.reason);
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
  mainnet_broadcast: false,
};
save('unsigned-preflight.json', receipt);
console.log(JSON.stringify(receipt));
