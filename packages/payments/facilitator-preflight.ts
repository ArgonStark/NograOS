import { isCanonicalAccountId } from './account-key.ts';
import { facilitatorPreflight } from './facilitator-discovery.ts';

const [expected] = process.argv.slice(2);
if (process.argv.length !== 3 || !isCanonicalAccountId(expected)) {
  console.error('Usage: node facilitator-preflight.ts EXPECTED_CANONICAL_FEE_PAYER');
  process.exitCode = 2;
} else {
  const result = await facilitatorPreflight(expected);
  console.log(JSON.stringify(result));
  process.exitCode = result.status === 'matched' ? 0 : 1;
}
