import { createPublicClient, encodeFunctionData, formatGwei, http, labelhash, parseAbi, toHex, type Address, type Hex } from 'viem';
import { packetToBytes } from 'viem/ens';
import { mainnet } from 'viem/chains';

/**
 * Read-only preflight before the name owner signs ENS record writes. Every read and every simulation is pinned
 * to ONE block, and that block's hash is checked again at the end. The preflight simulates `setText` from the
 * owner address with eth_estimateGas and prepares the exact calldata. It has no wallet, no private key and no
 * send path: nothing is signed or broadcast. The owner signs and publishes elsewhere.
 *
 * Failures carry a fixed code, never the raw RPC text, so an RPC address or credential cannot leak.
 */
// ENSv2 PermissionedResolver: name-based setter, the name is DNS-encoded (https://docs.ens.domains/contracts/ensv2/permissioned-resolver).
const abi = parseAbi(['function setText(bytes name, string key, string value)']);
const registryAbi = parseAbi([
  'function ownerOf(uint256 id) view returns (address)', 'function getTokenId(uint256 anyId) view returns (uint256)',
  'function getExpiry(uint256 anyId) view returns (uint256)', 'function getResolver(string label) view returns (address)',
]);
export const ethRegistry = '0xf60aba43e1f7f3dab1186ff03b561401c9df85e2' as Address;
const zero = '0x0000000000000000000000000000000000000000';

export type Code = 'wrong_chain' | 'rpc_unavailable' | 'block_moved' | 'name_not_registered' | 'name_expired' | 'resolver_missing' | 'resolver_has_no_code' | 'simulation_reverted';
export class PreflightError extends Error {
  code: Code;
  constructor(code: Code) { super(code); this.code = code; }
}

export interface PlannedRecord { key: string; value: string }
export interface Client {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getBlock(args: { blockNumber: bigint }): Promise<{ number: bigint; hash: Hex; timestamp: bigint; baseFeePerGas?: bigint | null }>;
  readContract(args: any): Promise<unknown>;
  getCode(args: { address: Address; blockNumber: bigint }): Promise<Hex | undefined>;
  estimateGas(args: any): Promise<bigint>;
  estimateMaxPriorityFeePerGas(): Promise<bigint>;
}

export async function preflight(client: Client, name: string, records: PlannedRecord[]) {
  const label = name.replace(/\.eth$/, '');
  const unavailable = async <T>(run: () => Promise<T>): Promise<T> => {
    try { return await run(); } catch (error) { throw error instanceof PreflightError ? error : new PreflightError('rpc_unavailable'); }
  };
  if (await unavailable(() => client.getChainId()) !== 1) throw new PreflightError('wrong_chain');
  const blockNumber = await unavailable(() => client.getBlockNumber());
  const block = await unavailable(() => client.getBlock({ blockNumber }));
  const read = <T>(address: Address, functionName: string, args: unknown[]) =>
    unavailable(async () => (await client.readContract({ address, abi: registryAbi, functionName, args, blockNumber })) as T);

  const labelId = BigInt(labelhash(label));
  const tokenId = await read<bigint>(ethRegistry, 'getTokenId', [labelId]);
  const owner = await read<Address>(ethRegistry, 'ownerOf', [tokenId]);
  if (owner.toLowerCase() === zero) throw new PreflightError('name_not_registered');
  const expiry = await read<bigint>(ethRegistry, 'getExpiry', [labelId]);
  if (expiry <= block.timestamp) throw new PreflightError('name_expired');
  const resolver = await read<Address>(ethRegistry, 'getResolver', [label]);
  if (resolver.toLowerCase() === zero) throw new PreflightError('resolver_missing');
  const code = await unavailable(() => client.getCode({ address: resolver, blockNumber }));
  if (!code || code === '0x') throw new PreflightError('resolver_has_no_code');

  const dnsName = toHex(packetToBytes(name));
  const priority = await unavailable(() => client.estimateMaxPriorityFeePerGas());
  const maxFee = (block.baseFeePerGas ?? 0n) * 2n + priority;
  const estimates = [];
  const payload = [];
  for (const record of records) {
    const data = encodeFunctionData({ abi, functionName: 'setText', args: [dnsName, record.key, record.value] });
    let gas: string | null = null; let outcome: 'ok' | Code = 'ok';
    try { gas = (await client.estimateGas({ account: owner, to: resolver, data, blockNumber })).toString(); }
    catch { outcome = 'simulation_reverted'; }
    estimates.push({ key: record.key, value: record.value, outcome, gas_units: gas });
    payload.push({ key: record.key, value: record.value, from: owner, to: resolver, value_wei: '0', data });
  }
  // The pinned block must still be the canonical block after every read and simulation.
  const after = await unavailable(() => client.getBlock({ blockNumber }));
  if (after.hash !== block.hash) throw new PreflightError('block_moved');

  const totalGas = estimates.reduce((sum, e) => sum + BigInt(e.gas_units ?? 0), 0n);
  return {
    name, network: 'ethereum-mainnet', chain_id: 1,
    block: blockNumber.toString(), block_hash: block.hash, block_timestamp_utc: new Date(Number(block.timestamp) * 1000).toISOString(),
    owner, resolver, resolver_has_code: true, name_expires_utc: new Date(Number(expiry) * 1000).toISOString(),
    dns_encoded_name: dnsName,
    estimates,
    fees: { max_fee_per_gas_gwei: formatGwei(maxFee), max_priority_fee_gwei: formatGwei(priority), basis: 'twice the pinned block base fee plus the node priority suggestion' },
    estimated_total_gas_units: totalGas.toString(),
    upper_bound_eth: (Number(totalGas * maxFee) / 1e18).toFixed(6),
    all_simulations_ok: estimates.length > 0 && estimates.every(e => e.outcome === 'ok'),
    // Exact transaction fields for the owner to sign and publish. Nothing here was signed or sent.
    payload,
    readback: records.map(r => ({ key: r.key, expected: r.value, command: r.key === 'agent-endpoint[a2a]'
      ? `node packages/provider-discovery/ens-report.ts ${name} --a2a ${r.value}` : `node packages/provider-discovery/explorer-cli.ts ${name}` })),
    signing: { signed: false, broadcast: false, note: 'Simulation only. The owner signs and sends from their own wallet.' },
    budget: { spent_tinybar: '0', writes: false },
  };
}

if (import.meta.main) {
  // Exit: 0 every simulation ok, 3 a precondition failed or a simulation reverted, 4 unavailable or unstable, 2 usage.
  const [name, ...pairs] = process.argv.slice(2);
  const records: PlannedRecord[] = [];
  let bad = !name || !/^[a-z0-9-]+\.eth$/.test(name) || pairs.length === 0 || pairs.length % 2 !== 0;
  for (let i = 0; i < pairs.length && !bad; i += 2) {
    if (!/^[A-Za-z0-9._\[\]-]{1,64}$/.test(pairs[i]) || pairs[i + 1].length === 0 || pairs[i + 1].length > 512) bad = true;
    else records.push({ key: pairs[i], value: pairs[i + 1] });
  }
  if (bad) {
    console.error('Usage: node ens-records-preflight.ts NAME.eth KEY VALUE [KEY VALUE ...]   (RPC: ENS_RPC_URL)');
    process.exitCode = 2;
  } else {
    try {
      const client = createPublicClient({ chain: mainnet, transport: http(process.env.ENS_RPC_URL || 'https://ethereum-rpc.publicnode.com', { timeout: 12_000, retryCount: 0 }) });
      const report = await preflight(client as unknown as Client, name, records);
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.all_simulations_ok ? 0 : 3;
    } catch (error) {
      const code = error instanceof PreflightError ? error.code : 'rpc_unavailable';
      console.log(JSON.stringify({ status: code === 'rpc_unavailable' || code === 'block_moved' || code === 'wrong_chain' ? 'unknown' : 'rejected', code }));
      process.exitCode = code === 'rpc_unavailable' || code === 'block_moved' || code === 'wrong_chain' ? 4 : 3;
    }
  }
}
