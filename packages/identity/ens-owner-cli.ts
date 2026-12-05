import { execFile } from 'node:child_process';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { parseArgs } from 'node:util';
import { BlockNotFoundError, ContractFunctionRevertedError, createPublicClient, ExecutionRevertedError,
  getAddress, http, HttpRequestError, isAddress, TimeoutError, type Abi, type Address } from 'viem';
import { mainnet } from 'viem/chains';
import { draftAgentOwnerAction, EnsOwnerError, EnsOwnerRpcError, inspectAgentSubname, operations,
  type EnsOwnerReader } from './ens-owner-actions.ts';
import { NativeEnsSetupError } from './native-ens-setup.ts';

type TransportMode = 'direct' | 'multicall' | 'json_batch';

const curlFetch: typeof fetch = async (input, init) => {
  if ((typeof input !== 'string' && !(input instanceof URL)) || init?.method !== 'POST' ||
      typeof init.body !== 'string' || Buffer.byteLength(init.body) > 65536) throw new Error('invalid_rpc_request');
  const url = new URL(input);
  if (url.protocol !== 'https:') throw new Error('invalid_rpc_request');
  const config = [`url = ${JSON.stringify(url.href)}`, `data-binary = ${JSON.stringify(init.body)}`];
  new Headers(init.headers).forEach((value, name) => config.push(`header = ${JSON.stringify(name + ': ' + value)}`));
  return new Promise((resolve, reject) => {
    // Keep an operator's RPC credentials and the simulated calldata out of argv and diagnostics.
    const child = execFile('/usr/bin/curl', ['-q', '--config', '-', '--proto', '=https', '--silent',
      '--max-time', '8', '--write-out', '\n%{http_code}'], {
      encoding: 'buffer', maxBuffer: 2 * 1024 * 1024, timeout: 8500, signal: init.signal ?? undefined,
    }, (error, stdout) => {
      if (error || stdout.length < 4 || stdout.at(-4) !== 10) return reject(new Error('curl_rpc_unavailable'));
      const status = Number(stdout.subarray(-3).toString());
      if (!Number.isInteger(status) || status < 200 || status > 599 || (status >= 300 && status < 400)) {
        return reject(new Error('curl_rpc_status'));
      }
      resolve(new Response(status === 204 || status === 205 ? null : stdout.subarray(0, -4),
        { status, headers: { 'Content-Type': 'application/json' } }));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(config.join('\n') + '\n');
  });
};

async function reader(url: string, mode: TransportMode, diagnostic: (phase: string, failure: string) => void,
  useCurl: boolean) {
  const client = createPublicClient({ chain: mainnet, cacheTime: 0,
    batch: { multicall: mode === 'multicall' ? { wait: 12 } : false }, transport: http(url, {
    batch: mode === 'json_batch' ? { batchSize: 8, wait: 12 } : false,
    ...(useCurl && { fetchFn: curlFetch }),
    timeout: 8500, retryCount: 0, fetchOptions: { redirect: 'error' },
  }), ccipRead: false });
  const read = async <T>(phase: string, work: () => Promise<T>) => {
    try { return await work(); }
    catch (error) {
      let failure = 'provider_unavailable';
      let nested: unknown = error;
      for (let depth = 0; nested instanceof Error && depth < 8; depth++) {
        if (nested instanceof ExecutionRevertedError || nested instanceof ContractFunctionRevertedError) {
          diagnostic(phase, 'execution_reverted');
          throw error;
        }
        if (nested instanceof HttpRequestError && nested.status === 429) failure = 'rate_limited';
        if (nested instanceof TimeoutError) failure = 'timed_out';
        if (nested instanceof BlockNotFoundError) failure = 'block_not_found';
        nested = nested.cause;
      }
      diagnostic(phase, failure);
      throw new EnsOwnerRpcError('provider_unavailable');
    }
  };
  const block = async (blockNumber?: bigint) => {
    const args = blockNumber === undefined ? { blockTag: 'latest' } as const : { blockNumber };
    const { number, hash, timestamp } = await client.getBlock(args);
    if (number === null || hash === null) throw new Error('incomplete_block');
    return { number, hash, timestamp };
  };
  let firstChainId: number | undefined = await read('chain_id', () => client.getChainId());
  if (firstChainId !== 1) throw new NativeEnsSetupError('wrong_network');
  // Take the initial height and hash in one request. Measure its age after the response
  // arrives so a valid new block mined while the request was in flight is not set in the future.
  let firstBlock: Awaited<ReturnType<typeof block>> | undefined = await read('latest_block', () => block());
  const now = BigInt(Math.floor(Date.now() / 1000));
  const chain: EnsOwnerReader = {
    async getChainId() {
      const observed = firstChainId;
      firstChainId = undefined;
      return observed ?? read('chain_id_recheck', () => client.getChainId());
    },
    async getBlockNumber() {
      return firstBlock?.number ?? (await read('latest_block', () => block())).number;
    },
    async getBlock(args) {
      const observed = firstBlock;
      firstBlock = undefined;
      if (observed?.number === args.blockNumber) return observed;
      // The end-of-plan check always fetches the exact numbered block again.
      return read('pinned_block_recheck', () => block(args.blockNumber));
    },
    getCode: args => read('contract_code', () => client.getCode(args)),
    readContract: args => read('read_' + args.functionName, () => client.readContract({ ...args, abi: args.abi as Abi })),
    simulate: async args => (await read('owner_simulation', () => client.call({ ...args, value: 0n, batch: false }))).data,
  };
  return { client: chain, now };
}

const usage = `Usage: npm run owner-action --prefix packages/identity -- inspect|ACTION SUBNAME [options]

Actions: ${operations.join(', ')}
Drafts require --owner ADDRESS. register-child requires --expiry-unix SECONDS.
grant/revoke require --delegate ADDRESS and --confirm-isolated-resolver.
ENS_RPC_URL may select an HTTPS RPC. Use --diagnose for RPC phases and failure codes without URLs.
Use --rpc-via-curl on systems where Node fetch cannot reach a working RPC and system curl is available.
The CLI only reads or simulates against Ethereum Mainnet.`;

async function run() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    owner: { type: 'string' }, delegate: { type: 'string' }, 'expiry-unix': { type: 'string' },
    'confirm-isolated-resolver': { type: 'boolean' }, help: { type: 'boolean' }, diagnose: { type: 'boolean' },
    'rpc-via-curl': { type: 'boolean' },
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
  const endpoints: Array<{url: string; mode: TransportMode}> = endpoint ? [{ url: endpoint, mode: 'direct' }] : [
    { url: 'https://ethereum-rpc.publicnode.com', mode: 'json_batch' },
    { url: 'https://eth.drpc.org/', mode: 'multicall' },
    { url: 'https://ethereum.publicnode.com', mode: 'direct' },
  ];
  setDefaultAutoSelectFamilyAttemptTimeout(2000);
  for (const [index, { url, mode }] of endpoints.entries()) {
    const diagnostic = (phase: string, failure: string) => {
      if (values.diagnose) console.error(JSON.stringify({ attempt: index + 1, mode, phase, failure }));
    };
    try {
      const { client, now } = await reader(url, mode, diagnostic, values['rpc-via-curl'] === true);
      const options = { now };
      const result = operation && expectedOwner ? await draftAgentOwnerAction(client, {
        operation, name, expectedOwner, delegate, expiry: expiry === undefined ? undefined : BigInt(expiry),
        dedicatedResolverChecked: values['confirm-isolated-resolver'] === true,
      }, options) : await inspectAgentSubname(client, name, options);
      return console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      if (error instanceof EnsOwnerRpcError) continue;
      if (error instanceof NativeEnsSetupError) diagnostic('pinned_observation', error.code);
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
