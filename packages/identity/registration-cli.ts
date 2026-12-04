import { parseArgs } from 'node:util';
import { connectMainnetEns } from './mainnet.ts';
import { inspectRegistration, registrationInput } from './registration.ts';

const usage = 'Usage: node registration-cli.ts [--block NUMBER] NAME AGENT_ID';
let parsed = false;
try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { block: {type: 'string'} } });
  if (positionals.length !== 2 || (values.block !== undefined && !/^\d+$/.test(values.block))) throw new Error(usage);
  const input = registrationInput(positionals[0], positionals[1]);
  parsed = true;
  const session = await connectMainnetEns(process.env.ENS_RPC_URL ?? '', values.block === undefined ? undefined : BigInt(values.block), true);
  const result = await inspectRegistration(session, input);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === 'verified' ? 0 : result.status === 'mismatch' ? 1 : 2;
} catch {
  if (!parsed) console.error(usage);
  const reason = parsed ? 'Canonical mainnet evidence unavailable. Check ENS_RPC_URL and block availability.' : 'Invalid input.';
  console.log(JSON.stringify({status: 'unknown', reason}));
  process.exitCode = 2;
}
