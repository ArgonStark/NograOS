import { readEstimateFile } from './read-estimate-file.ts';
import { evaluateTreasury, readObservation, readPolicy } from './treasury-decision.ts';
import { readMainnetTreasuryQuote } from './treasury-mirror.ts';

const usage = 'Usage: node treasury-quote.ts live POLICY.json [BLOCK_NUMBER] or fixture POLICY.json OBSERVATION.json NOW_MS';
const [mode, policyPath, arg, nowArg, ...extra] = process.argv.slice(2);
try {
  if (!policyPath || extra.length || (mode !== 'live' && mode !== 'fixture')) throw new Error(usage);
  const policy = readPolicy(readEstimateFile(policyPath));
  let report;
  if (mode === 'live') {
    const blockNumber = arg === undefined ? undefined : Number(arg);
    if (nowArg !== undefined || (arg !== undefined &&
        (!/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(blockNumber)))) throw new Error(usage);
    const snapshot = await readMainnetTreasuryQuote(policy.amount_in_tinybar, blockNumber);
    report = evaluateTreasury(policy, snapshot, 'mainnet_read_only', Date.now());
  } else {
    const now = Number(nowArg);
    if (!arg || !/^[1-9]\d{0,12}$/.test(nowArg ?? '') || !Number.isSafeInteger(now)) throw new Error(usage);
    const snapshot = readObservation(readEstimateFile(arg));
    report = evaluateTreasury(policy, snapshot, 'fixture', now);
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.intent ? 0 : 1;
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  console.error(message === usage ? usage : 'Could not read a valid Treasury policy or fixture.');
  process.exitCode = 2;
}
