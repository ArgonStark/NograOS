import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { parseArgs } from 'node:util';
import { createPublicClient, getAddress, http, isAddress, type Abi, type Address } from 'viem';
import { mainnet } from 'viem/chains';
import { draftAgentOwnerAction, EnsOwnerError, inspectAgentSubname, operations, type EnsOwnerReader } from './ens-owner-actions.ts';
import { NativeEnsSetupError } from './native-ens-setup.ts';

function reader(url: string): EnsOwnerReader {
  const client = createPublicClient({ chain: mainnet, batch: { multicall: { wait: 12 } }, transport: http(url, {
    timeout: 8500, retryCount: 0, fetchOptions: { redirect: 'error' },
  }), ccipRead: false });
  return {
    getChainId: () => client.getChainId(), getBlockNumber: () => client.getBlockNumber(),
    async getBlock(args) {
      const { number, hash, timestamp } = await client.getBlock(args);
      if (number === null || hash === null) throw new Error('incomplete_block');
      return { number, hash, timestamp };
    },
    getCode: args => client.getCode(args),
    readContract: args => client.readContract({ ...args, abi: args.abi as Abi }),
    simulate: async args => (await client.call({ ...args, value: 0n })).data,
  };
}

const usage = `Usage: npm run owner-action --prefix packages/identity -- inspect|ACTION SUBNAME [options]

Actions: ${operations.join(', ')}
Drafts require --owner ADDRESS. register-child requires --expiry-unix SECONDS.
grant/revoke require --delegate ADDRESS and --confirm-isolated-resolver.
ENS_RPC_URL may select an HTTPS RPC. The CLI only reads or simulates against Ethereum Mainnet.`;

async function run() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    owner: { type: 'string' }, delegate: { type: 'string' }, 'expiry-unix': { type: 'string' },
    'confirm-isolated-resolver': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const [mode, name, extra] = positionals;
  const operation = operations.find(value => value === mode);
  if (extra || !name || (!operation && mode !== 'inspect')) throw new EnsOwnerError('invalid_arguments');
  const checked = (value?: string): Address => {
    if (!value || !isAddress(value)) throw new EnsOwnerError('invalid_address');
    return getAddress(value);
  };
  const expectedOwner = operation ? checked(values.owner) : undefined;
  const delegate = values.delegate === undefined ? undefined : checked(values.delegate);
  const expiry = values['expiry-unix'];
  if (expiry !== undefined && !/^[1-9][0-9]{0,18}$/.test(expiry)) throw new EnsOwnerError('invalid_expiry');
  if (operation === 'register-child' && expiry === undefined) throw new EnsOwnerError('invalid_expiry');
  if ((operation === 'grant' || operation === 'revoke') && (!delegate || !values['confirm-isolated-resolver'])) {
    throw new EnsOwnerError('delegate_and_isolation_confirmation_required');
  }
  const endpoint = process.env.ENS_RPC_URL;
  if (endpoint && (!URL.canParse(endpoint) || new URL(endpoint).protocol !== 'https:')) throw new EnsOwnerError('invalid_rpc_url');
  const endpoints = endpoint ? [endpoint] : ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org/', 'https://ethereum.publicnode.com'];
  setDefaultAutoSelectFamilyAttemptTimeout(2000);
  for (const url of endpoints) {
    try {
      const client = reader(url), options = { now: BigInt(Math.floor(Date.now() / 1000)) };
      const result = operation && expectedOwner ? await draftAgentOwnerAction(client, {
        operation, name, expectedOwner, delegate, expiry: expiry === undefined ? undefined : BigInt(expiry),
        dedicatedResolverChecked: values['confirm-isolated-resolver'] === true,
      }, options) : await inspectAgentSubname(client, name, options);
      return console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      if (error instanceof EnsOwnerError || error instanceof NativeEnsSetupError &&
          !['rpc_unavailable', 'stale_observation', 'block_moved'].includes(error.code)) throw error;
    }
  }
  throw new EnsOwnerError('canonical_mainnet_rpc_unavailable');
}

run().catch(error => {
  const known = error instanceof EnsOwnerError || error instanceof NativeEnsSetupError;
  console.error(JSON.stringify({ error: known ? error.message : 'invalid_arguments', signed: false, broadcast: false }));
  process.exitCode = 2;
});
