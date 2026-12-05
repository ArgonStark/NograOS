import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { buildExplorerProof, defaultCardUrl, replayDifferences, type CardResponse, type ExplorerProof, type ExplorerSession } from './explorer-proof.ts';

const usage = `Usage: node explorer-cli.ts NAME.eth [--block NUMBER] [--agent-id ID] [--card-url URL] [--out FILE]
       node explorer-cli.ts --replay PROOF.json
       (QA, no network) add --chain-file FILE --card-file FILE to either form
Reads Ethereum mainnet at one fixed block through ENS_RPC_URL (default: a public RPC). Read-only, budget 0.
Exit: 0 complete, 3 incomplete, 1 conflict or replay differs, 4 unknown or unavailable, 2 usage.`;
const publicRpc = 'https://ethereum-rpc.publicnode.com';

function sessionFromFile(path: string): ExplorerSession {
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  return {
    chain_id: saved.chain_id,
    block: { number: BigInt(saved.block.number), hash: saved.block.hash, timestamp: BigInt(saved.block.timestamp) },
    evidence: saved.evidence,
    readAddress: async () => saved.address ?? null,
    getResolver: async () => saved.resolver ? { resolver: saved.resolver, getText: async (key: string) => saved.text?.[key] ?? null } : null,
    readCanonicalBlockHash: async () => saved.canonical_hash ?? saved.block.hash,
  };
}

function cardFromFile(path: string) {
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  return async (): Promise<CardResponse> => ({
    status: saved.status, contentType: saved.content_type ?? null, body: saved.body === undefined ? null : new TextEncoder().encode(saved.body),
  });
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      block: { type: 'string' }, 'agent-id': { type: 'string' }, 'card-url': { type: 'string' }, out: { type: 'string' },
      replay: { type: 'string' }, 'chain-file': { type: 'string' }, 'card-file': { type: 'string' },
    },
  });
} catch { parsed = null; }

const { positionals = [], values = {} as Record<string, string | undefined> } = parsed ?? {};
const replayMode = values.replay !== undefined;
const valid = parsed !== null && (replayMode ? positionals.length === 0 : positionals.length === 1)
  && (values.block === undefined || /^\d+$/.test(values.block))
  && (values['agent-id'] === undefined || /^(?:0|[1-9][0-9]{0,77})$/.test(values['agent-id']))
  && (values['chain-file'] === undefined) === (values['card-file'] === undefined)
  && !(replayMode && (values.block !== undefined || values['agent-id'] !== undefined));

if (!valid) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    let name = positionals[0];
    let blockNumber = values.block === undefined ? undefined : BigInt(values.block);
    let agentId = values['agent-id'];
    let cardUrl = values['card-url'] ?? defaultCardUrl;
    let saved: ExplorerProof | undefined;
    if (replayMode) {
      saved = JSON.parse(readFileSync(values.replay!, 'utf8'));
      if (saved?.schema !== 'nograos.ens-explorer-proof/v1') throw new Error('not a proof');
      name = saved.name;
      blockNumber = BigInt(saved.onchain.block.number);
      agentId = saved.onchain.ensip25.agent_id ?? undefined;
      cardUrl = saved.offchain.agent_card.url;
    }

    let session: ExplorerSession;
    let inspect: ((id: string) => Promise<any>) | undefined;
    let input: 'live' | 'saved_files' = 'live';
    if (values['chain-file'] !== undefined) {
      session = sessionFromFile(values['chain-file']);
      input = 'saved_files';
      if (agentId !== undefined) inspect = async () => { throw new Error('registration is not replayable from files'); };
    } else {
      const { connectExplorerSession } = await import('./explorer-chain.ts');
      const live = await connectExplorerSession(process.env.ENS_RPC_URL || publicRpc, blockNumber);
      session = live.session;
      inspect = id => live.inspectRegistration(name, id);
    }
    const fetchCard = values['card-file'] !== undefined ? cardFromFile(values['card-file'])
      : replayMode ? async () => ({ status: 0, contentType: null, body: null, error: 'not fetched in replay' } as CardResponse)
      : (await import('./explorer-chain.ts')).fetchCardOverHttp;

    const proof = await buildExplorerProof({ name, session, cardUrl, fetchCard, agentId, inspectRegistration: inspect });
    if (replayMode) {
      const differences = replayDifferences(saved!, proof);
      // Unknown evidence is not a match and not a plain difference: exit 4 like a build that cannot be proven.
      const result = differences.length === 0 ? 'match' : differences.includes('replay.proof_unknown') ? 'unknown' : 'differs';
      console.log(JSON.stringify({ replay: result, block: proof.onchain.block.number, block_hash: proof.onchain.block.hash, differences }, null, 2));
      process.exitCode = result === 'match' ? 0 : result === 'unknown' ? 4 : 1;
    } else {
      const output = { ...proof, input };
      const text = JSON.stringify(output, null, 2);
      if (values.out !== undefined) writeFileSync(values.out, text + '\n');
      console.log(text);
      process.exitCode = ({ complete: 0, incomplete: 3, conflict: 1, unknown: 4 } as const)[proof.status];
    }
  } catch {
    // Transport errors can carry the RPC URL and credentials, so none of the error text is printed.
    console.log(JSON.stringify({ status: 'unknown', reason: 'Canonical mainnet evidence unavailable. Check ENS_RPC_URL and block availability, or the input files.' }));
    process.exitCode = 4;
  }
}
