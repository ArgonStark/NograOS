import { readFileSync } from 'node:fs';
import { readEnsDiscovery, type EnsReader } from './ens-discovery.ts';
import { defaultRpc, viemEnsReader, type EnsNetwork } from './ens-viem.ts';

const usage = 'Usage: node ens-report.ts NAME.eth [--network mainnet|sepolia] [--rpc URL] [--a2a URL] [--mcp URL] [--web URL] [--address 0x..] [--records-file FILE] [--registry 0x.. --agent-id ID]';
// --a2a, --mcp, --web and --address make that record required: if it is absent the report lists it under
// `missing` and the command exits non-zero, even when other records are present.
// --registry with --agent-id requires that ENSIP-25 attestation; the registry must be a valid ERC-7930 address.
// --records-file replays saved records (QA only, marked in the report) and makes no network call.
const [name, ...rest] = process.argv.slice(2);
const flags: Record<string, string> = {};
let bad = !name || name.startsWith('--');
for (let i = 0; i < rest.length && !bad; i += 2) {
  if (!['--network', '--rpc', '--a2a', '--mcp', '--web', '--address', '--records-file', '--registry', '--agent-id'].includes(rest[i]) ||
      rest[i + 1] === undefined || rest[i].slice(2) in flags) bad = true;
  else flags[rest[i].slice(2)] = rest[i + 1];
}
if ((flags.registry === undefined) !== (flags['agent-id'] === undefined)) bad = true;
const network = (flags.network ?? 'mainnet') as EnsNetwork;
if (bad || !(network in defaultRpc)) {
  console.error(usage);
  process.exitCode = 2;
} else {
  let source: { reader: EnsReader; deployment: Parameters<typeof readEnsDiscovery>[0]['deployment'] };
  try {
    if (flags['records-file'] !== undefined) {
      const saved = JSON.parse(readFileSync(flags['records-file'], 'utf8'));
      const live = viemEnsReader(network, flags.rpc);
      source = {
        deployment: { ...live.deployment, source: 'saved records file (QA replay, not a live read)' },
        reader: {
          chainId: async () => saved.chainId, address: async () => saved.address ?? null,
          text: async (_name, key) => saved.text?.[key] ?? null,
        },
      };
    } else {
      source = viemEnsReader(network, flags.rpc);
    }
  } catch {
    console.error('Unreadable or invalid input.');
    process.exitCode = 2;
    source = undefined as never;
  }
  if (source) {
    const report = await readEnsDiscovery({
      name, reader: source.reader, deployment: source.deployment,
      expect: { a2a: flags.a2a, mcp: flags.mcp, web: flags.web, address: flags.address,
        registrations: flags.registry === undefined ? undefined : [{ registry: flags.registry, agentId: flags['agent-id'] }] },
    });
    console.log(JSON.stringify(report, null, 2));
    // 0 consistent, 1 inconsistent, 3 nothing discoverable (no_records or address_only), 4 partial (unreadable),
    // 5 a requested record is missing, 6 wrong network, 2 usage
    process.exitCode = ({ consistent: 0, inconsistent: 1, address_only: 3, no_records: 3, partial: 4, missing: 5, wrong_network: 6 } as const)[report.summary];
  }
}
