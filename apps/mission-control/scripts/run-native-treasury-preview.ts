import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { treasuryPreview } from '../../../packages/payments/native-treasury-preview.ts';

const [account, maximumDebit, ...extra] = process.argv.slice(2);
try {
  if (extra.length) throw new RangeError();
  setDefaultAutoSelectFamilyAttemptTimeout(2000);
  const result = await treasuryPreview(account ?? '', maximumDebit ?? '');
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  const known = error instanceof RangeError && error.message === 'budget_below_fee_cap';
  process.stderr.write(known ? 'Budget must exceed the configured network fee ceiling.\n' : 'Treasury preview unavailable.\n');
  process.exitCode = 2;
}
