import { readFileSync } from 'node:fs';
import { isCanonicalAccountId } from './account-key.ts';
import { providerReadiness } from './provider-readiness.ts';

// Usage: node provider-readiness-report.ts (blocky402 EXPECTED_FEE_PAYER | amnt) [--terms FILE] [--evidence FILE]
const [provider, ...rest] = process.argv.slice(2);
const usage = 'Usage: node provider-readiness-report.ts (blocky402 EXPECTED_FEE_PAYER | amnt) [--terms FILE] [--evidence FILE]';
let expected: string | undefined;
let badFlags = false;
if (provider === 'blocky402') expected = rest.shift();
const files: Record<string, string> = {};
for (let i = 0; i < rest.length; i += 2) {
  if (!['--terms', '--evidence'].includes(rest[i]) || rest[i + 1] === undefined) { badFlags = true; break; }
  files[rest[i]] = rest[i + 1];
}
const ok = !badFlags && (provider === 'amnt' || (provider === 'blocky402' && isCanonicalAccountId(expected)));
if (!ok) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const load = (path?: string) => path === undefined ? undefined : JSON.parse(readFileSync(path, 'utf8'));
  const report = await providerReadiness({
    provider, expectedFeePayer: expected, terms: load(files['--terms']), evidence: load(files['--evidence']),
  });
  console.log(JSON.stringify(report, null, 2));
  // 0 verified, 3 advertised only, 1 unavailable, 2 usage
  process.exitCode = report.state === 'native_hbar_verified' ? 0 : report.state === 'advertised' ? 3 : 1;
}
