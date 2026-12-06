import { isCanonicalAccountId } from './account-key.ts';
import { decideTreasury } from './treasury-agent.ts';
import { readPolicy } from './treasury-decision.ts';
import { observeTreasury } from './treasury-observer.ts';
import { positiveTinybar } from './tinybar.ts';
import examplePolicy from './examples/treasury-agent-policy.example.json' with { type: 'json' };

export async function treasuryPreview(account: string, maximumDebit: string, observe = observeTreasury) {
  if (!isCanonicalAccountId(account) || !account.startsWith('0.0.') || !positiveTinybar(maximumDebit)) {
    throw new RangeError('invalid_treasury_request');
  }
  const availableForSwap = BigInt(maximumDebit) - BigInt(examplePolicy.max_network_fee_tinybar);
  if (availableForSwap < 1n) throw new RangeError('budget_below_fee_cap');
  const amounts = [...new Set([availableForSwap / 4n, availableForSwap / 2n, availableForSwap])]
    .filter(amount => amount > 0n)
    .map(String);
  const policy = readPolicy(JSON.stringify({ ...examplePolicy, amount_in_tinybar: amounts[0],
    max_total_debit_tinybar: maximumDebit, recipient: account }));
  const observation = await observe(account, amounts);
  return decideTreasury(policy, account, amounts, observation, 'mainnet_read_only', Date.now());
}
