import { parseArgs } from 'node:util';
import { EnsDiscoveryError, resolveAgentIdentity } from './index.ts';
import { connectMainnetEns } from './mainnet.ts';

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { block: { type: 'string' }, 'probe-text': { type: 'string' } },
  });
  const [name = process.env.ENS_NAME] = positionals;
  if (!name?.trim() || positionals.length > 1 || (values.block !== undefined && !/^\d+$/.test(values.block))) {
    throw new Error('Usage: node cli.ts [--block NUMBER] [--probe-text KEY] NAME');
  }
  const { provider, evidence } = await connectMainnetEns(
    process.env.ENS_RPC_URL ?? '', values.block === undefined ? undefined : BigInt(values.block),
  );

  if (values['probe-text'] !== undefined) {
    const records = await provider.getResolver(name, evidence.chain_id);
    if (!records) throw new EnsDiscoveryError('missing_name', 'No ENS resolver found');
    const key = values['probe-text'];
    const value = await records.getText(key);
    console.log(JSON.stringify({ name, resolver: records.resolver, key, value, evidence }, null, 2));
  } else {
    const identity = await resolveAgentIdentity(provider, name, evidence.chain_id);
    console.log(JSON.stringify({ ...identity, evidence }, null, 2));
  }
} catch (error) {
  if (error instanceof EnsDiscoveryError) console.error(`${error.code} ${error.message}`);
  else if (error instanceof Error && /^(Usage:|Set ENS_RPC_URL)/.test(error.message)) console.error(error.message);
  else console.error('ENS resolution failed. Check the name, block, and RPC configuration.');
  process.exitCode = 1;
}
