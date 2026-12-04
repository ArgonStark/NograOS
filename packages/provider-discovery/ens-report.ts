import { readEnsDiscovery } from './ens-discovery.ts';
import { defaultRpc, viemEnsReader, type EnsNetwork } from './ens-viem.ts';

// Usage: node ens-report.ts NAME.eth [--network mainnet|sepolia] [--rpc URL] [--a2a URL] [--mcp URL] [--web URL] [--address 0x..]
const [name, ...rest] = process.argv.slice(2);
const flags: Record<string, string> = {};
let bad = !name || name.startsWith('--');
for (let i = 0; i < rest.length && !bad; i += 2) {
  if (!['--network', '--rpc', '--a2a', '--mcp', '--web', '--address'].includes(rest[i]) || rest[i + 1] === undefined) bad = true;
  else flags[rest[i].slice(2)] = rest[i + 1];
}
const network = (flags.network ?? 'mainnet') as EnsNetwork;
if (bad || !(network in defaultRpc)) {
  console.error('Usage: node ens-report.ts NAME.eth [--network mainnet|sepolia] [--rpc URL] [--a2a URL] [--mcp URL] [--web URL] [--address 0x..]');
  process.exitCode = 2;
} else {
  const { reader, deployment } = viemEnsReader(network, flags.rpc);
  const report = await readEnsDiscovery({
    name, reader, deployment, expect: { a2a: flags.a2a, mcp: flags.mcp, web: flags.web, address: flags.address },
  });
  console.log(JSON.stringify(report, null, 2));
  // 0 consistent, 1 inconsistent, 3 nothing discoverable (no_records or address_only), 4 partial (some lookups unreadable), 2 usage
  process.exitCode = ({ consistent: 0, inconsistent: 1, address_only: 3, no_records: 3, partial: 4 } as const)[report.summary];
}
