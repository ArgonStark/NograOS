import { createPublicClient, encodeFunctionData, formatGwei, http, labelhash, parseAbi, toHex } from 'viem';
import { packetToBytes } from 'viem/ens';
import { mainnet } from 'viem/chains';

/**
 * Read-only preflight before the name owner signs ENS record writes. It simulates `setText` with
 * eth_estimateGas from the owner address and reads the fee. It has no wallet, no private key and no
 * send path: nothing is signed or broadcast, and the report says so. The owner signs elsewhere.
 */
// ENSv2 PermissionedResolver: name-based setter, the name is DNS-encoded (https://docs.ens.domains/contracts/ensv2/permissioned-resolver).
const abi = parseAbi(['function setText(bytes name, string key, string value)']);
const registryAbi = parseAbi(['function ownerOf(uint256 id) view returns (address)', 'function getTokenId(uint256 anyId) view returns (uint256)', 'function getResolver(string label) view returns (address)']);
const ethRegistry = '0xf60aba43e1f7f3dab1186ff03b561401c9df85e2';

export interface PlannedRecord { key: string; value: string }

export async function preflight(client: ReturnType<typeof createPublicClient>, name: string, records: PlannedRecord[]) {
  const label = name.replace(/\.eth$/, '');
  const chainId = await client.getChainId();
  if (chainId !== 1) throw new Error('wrong chain');
  const block = await client.getBlock();
  const labelId = BigInt(labelhash(label));
  const tokenId = await client.readContract({ address: ethRegistry, abi: registryAbi, functionName: 'getTokenId', args: [labelId] });
  const owner = await client.readContract({ address: ethRegistry, abi: registryAbi, functionName: 'ownerOf', args: [tokenId] });
  const resolver = await client.readContract({ address: ethRegistry, abi: registryAbi, functionName: 'getResolver', args: [label] });
  const fee = await client.estimateFeesPerGas();
  const dnsName = toHex(packetToBytes(name));
  const estimates = [];
  for (const record of records) {
    const data = encodeFunctionData({ abi, functionName: 'setText', args: [dnsName, record.key, record.value] });
    let gas: string | null = null; let outcome = 'ok'; let reason: string | null = null;
    try { gas = (await client.estimateGas({ account: owner, to: resolver, data })).toString(); }
    catch (error) { outcome = 'reverts_or_unavailable'; reason = String((error as Error).message).split('\n')[0].slice(0, 160); }
    estimates.push({ key: record.key, value: record.value, outcome, gas_units: gas, reason });
  }
  const maxFee = fee.maxFeePerGas ?? 0n;
  const totalGas = estimates.reduce((sum, e) => sum + BigInt(e.gas_units ?? 0), 0n);
  return {
    name, network: 'ethereum-mainnet', chain_id: chainId,
    block: block.number.toString(), block_hash: block.hash,
    owner, resolver, dns_encoded_name: dnsName,
    estimates,
    fees: { max_fee_per_gas_gwei: formatGwei(maxFee), max_priority_fee_gwei: formatGwei(fee.maxPriorityFeePerGas ?? 0n) },
    estimated_total_gas_units: totalGas.toString(),
    upper_bound_eth: (Number(totalGas * maxFee) / 1e18).toFixed(6),
    all_simulations_ok: estimates.length > 0 && estimates.every(e => e.outcome === 'ok'),
    signing: { signed: false, broadcast: false, note: 'Simulation only. The owner signs and sends from their own wallet.' },
    budget: { spent_tinybar: '0', writes: false },
  };
}

if (import.meta.main) {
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
      const report = await preflight(client, name, records);
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.all_simulations_ok ? 0 : 3;
    } catch {
      console.log(JSON.stringify({ status: 'unknown', reason: 'Canonical mainnet evidence unavailable. Check ENS_RPC_URL.' }));
      process.exitCode = 4;
    }
  }
}
