import { readFileSync } from 'node:fs';
import { isCanonicalAccountId } from './account-key.ts';
import { providerReadiness } from './provider-readiness.ts';

// Usage: node provider-readiness-report.ts (blocky402 EXPECTED_FEE_PAYER | amnt) [--terms FILE] [--evidence FILE] [--supported-file FILE]
// --supported-file replays a saved /supported body instead of calling the provider. The report says so
// (discovery_source: saved_file); use it for QA only.
const usage = 'Usage: node provider-readiness-report.ts (blocky402 EXPECTED_FEE_PAYER | amnt) [--terms FILE] [--evidence FILE] [--supported-file FILE]';
const [provider, ...rest] = process.argv.slice(2);
let expected: string | undefined;
if (provider === 'blocky402') expected = rest.shift();
const files: Record<string, string> = {};
let badFlags = false;
for (let i = 0; i < rest.length; i += 2) {
  if (!['--terms', '--evidence', '--supported-file'].includes(rest[i]) || rest[i + 1] === undefined || rest[i] in files) { badFlags = true; break; }
  files[rest[i]] = rest[i + 1];
}
const ok = !badFlags && (provider === 'amnt' || (provider === 'blocky402' && isCanonicalAccountId(expected)));
if (!ok) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    const load = (path?: string) => path === undefined ? undefined : JSON.parse(readFileSync(path, 'utf8'));
    const saved = files['--supported-file'];
    const report = await providerReadiness({
      provider, expectedFeePayer: expected, terms: load(files['--terms']), evidence: load(files['--evidence']),
      ...(saved === undefined ? {} : {
        discoverySource: 'saved_file' as const,
        read: async () => new Response(readFileSync(saved, 'utf8'), { headers: { 'content-type': 'application/json' } }),
      }),
    });
    console.log(JSON.stringify(report, null, 2));
    // 0 verified, 3 advertised only, 1 unavailable, 2 usage
    process.exitCode = report.state === 'native_hbar_verified' ? 0 : report.state === 'advertised' ? 3 : 1;
  } catch {
    console.error('Unreadable or invalid JSON input file.');
    process.exitCode = 2;
  }
}
