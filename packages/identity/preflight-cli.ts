import { parseArgs } from 'node:util';
import { connectMainnetEns } from './mainnet.ts';
import { inspectDelegation, preflightInput } from './preflight.ts';

const usage = 'Usage: node preflight-cli.ts --resolver ADDRESS --service ADDRESS --state before-grant|after-grant|after-revoke [--block NUMBER] [SUBNAME]';

function parseInput() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      resolver: { type: 'string' }, service: { type: 'string' },
      state: { type: 'string' }, block: { type: 'string' },
    },
  });
  const [name = process.env.ENS_NAME] = positionals;
  if (!name || positionals.length > 1 || !values.resolver || !values.service || !values.state
    || (values.block !== undefined && !/^\d+$/.test(values.block))) throw new Error(usage);
  return {
    input: preflightInput(name, values.resolver, values.service, values.state),
    block: values.block === undefined ? undefined : BigInt(values.block),
  };
}

async function run() {
  let config: ReturnType<typeof parseInput>;
  try {
    config = parseInput();
  } catch (error) {
    console.error(error instanceof Error ? error.message : usage);
    process.exitCode = 2;
    return;
  }

  try {
    const session = await connectMainnetEns(process.env.ENS_RPC_URL ?? '', config.block);
    const result = await inspectDelegation(session, config.input);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'verified' ? 0 : result.status === 'mismatch' ? 1 : 2;
  } catch {
    console.log(JSON.stringify({
      status: 'unknown',
      reason: 'Could not verify the Ethereum mainnet RPC and selected ENS deployment. Check ENS_RPC_URL and block.',
    }, null, 2));
    process.exitCode = 2;
  }
}

await run();
