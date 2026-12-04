import { isCanonicalAccountId } from './account-key.ts';
import { amntPreflight, facilitatorPreflight } from './facilitator-discovery.ts';

const [expected] = process.argv.slice(2);
if (process.argv.length !== 3 || (expected !== '--amnt' && !isCanonicalAccountId(expected))) {
  console.error('Usage: node facilitator-preflight.ts (EXPECTED_BLOCKY_FEE_PAYER | --amnt)');
  process.exitCode = 2;
} else {
  const result = await (expected === '--amnt' ? amntPreflight() : facilitatorPreflight(expected));
  console.log(JSON.stringify(result));
  process.exitCode = result.status === 'matched' ? 0 : 1;
}
