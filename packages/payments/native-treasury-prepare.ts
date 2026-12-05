import { createHash } from 'node:crypto';
import type { decideTreasury } from './treasury-agent.ts';
import { buildSwap, createApproval, ExecutorError, freshIntent, simulateSwap } from './treasury-executor.ts';
import { observeTreasury } from './treasury-observer.ts';

type Evidence = ReturnType<typeof decideTreasury>;
type Dependencies = { observe?: typeof observeTreasury; simulate?: typeof simulateSwap; now?: () => number };

export async function prepareNativeTreasury(evidence: Evidence, confirmation: string, deps: Dependencies = {}) {
  const { observe = observeTreasury, simulate = simulateSwap, now = Date.now } = deps;
  const approval = createApproval(evidence, confirmation, Math.floor(now() / 1000));
  const terms = approval.approval;
  const observation = await observe(terms.payer_account, [terms.amount_in_tinybar]);
  const preparedAt = now();
  const { intent } = freshIntent(terms, evidence, observation, preparedAt);
  const { tx, prepared } = buildSwap(intent, approval.approval_sha256, preparedAt - 5_000);
  const simulation = await simulate(prepared, terms.recipient_evm);
  if (!simulation.ok) throw new ExecutorError(simulation.reason);
  if (now() >= prepared.deadline_unix_s * 1000) throw new ExecutorError('swap_deadline_passed');
  const bytes = Buffer.from(tx.toBytes());
  return {
    ...approval, prepared, simulation, prepared_at_ms: preparedAt,
    unsigned_b64: bytes.toString('base64'),
    unsigned_sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
