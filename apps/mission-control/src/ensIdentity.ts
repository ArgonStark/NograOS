import { createClient, http, keccak256, parseAbi, toHex, zeroAddress } from "viem";
import { getBlock, getChainId, getEnsResolver, getEnsText, readContract } from "viem/actions";

export const NAME = "nograos.eth";
export const REGISTRY = "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2";
const UNIVERSAL_RESOLVER = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const LABEL_ID = BigInt(keccak256(toHex("nograos")));
export const RECORD_KEYS = ["agent-context", "agent-endpoint[a2a]", "agent-endpoint[mcp]", "agent-endpoint[web]"] as const;

const projectOrigin = "https://nograos.com";
export const AGENT_CARD = projectOrigin + "/.well-known/agent-card.json";
export const PROPOSED_RECORDS = {
  "agent-endpoint[a2a]": projectOrigin + "/a2a/v1",
  "agent-context": "https://hol.org/registry/agent/uaid:aid:7Y6WngXKasQKneXgi2XLKWnQ6ipaMxzwatkPeueUb8PQiMi3YoWfApRey3RbAm96RT",
} as const;

const registryAbi = parseAbi([
  "function getState(uint256) view returns ((uint8 status,uint64 expiry,address latestOwner,uint256 tokenId,uint256 resource))",
  "function getOwner(uint256) view returns (address)",
]);


function displayText(value: string) {
  // Bound untrusted text before rendering. Keep line breaks, replace bidi and control characters.
  const text = value.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "�");
  return value.length > 512 ? text + "…" : text;
}

export async function readIdentity(signal: AbortSignal) {
  const client = createClient({
    ccipRead: false,
    cacheTime: 0,
    transport: http("https://ethereum.publicnode.com", {
      timeout: 10_000, retryCount: 0,
      fetchOptions: { signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" },
    }),
  });
  if (await getChainId(client) !== 1) throw new Error("Unexpected chain");
  const block = await getBlock(client, { blockTag: "latest" });
  if (block.number === null || !block.hash || !/^0x[0-9a-f]{64}$/i.test(block.hash) || /^0x0+$/.test(block.hash)) {
    throw new Error("Unconfirmed block");
  }
  const lookup = { name: NAME, blockNumber: block.number, universalResolverAddress: UNIVERSAL_RESOLVER } as const;
  const registry = { address: REGISTRY, abi: registryAbi, args: [LABEL_ID], blockNumber: block.number } as const;
  const [state, owner, resolver] = await Promise.all([
    readContract(client, { ...registry, functionName: "getState" }),
    readContract(client, { ...registry, functionName: "getOwner" }),
    getEnsResolver(client, lookup).catch(() => null),
  ]);
  if (state.status > 2 || (state.status === 2 && (owner === zeroAddress || owner !== state.latestOwner || state.expiry <= block.timestamp))) {
    throw new Error("Inconsistent registry state");
  }
  const records = await Promise.all(RECORD_KEYS.map(async key => {
    if (resolver === null) return { key, status: "Unknown" };
    if (resolver === zeroAddress) return { key, status: "No resolver" };
    try {
      const value = await getEnsText(client, { ...lookup, key, strict: true, gatewayUrls: [] });
      if (!value) return { key, status: "Empty" };
      // Compare the original resolver text, before display truncation or control-character replacement.
      const proposed = key === "agent-context" || key === "agent-endpoint[a2a]" ? PROPOSED_RECORDS[key] : undefined;
      return { key, status: "Published", value: displayText(value),
        matchesProposal: proposed === undefined ? undefined : value === proposed };
    } catch {
      return { key, status: "Unknown" };
    }
  }));
  const canonical = await getBlock(client, { blockNumber: block.number });
  if (canonical.number !== block.number || canonical.hash !== block.hash) throw new Error("Block changed");
  return {
    height: block.number.toString(), hash: block.hash, at: new Date(Number(block.timestamp) * 1000).toISOString(),
    status: ["Unregistered", "Reserved", "Registered"][state.status], owner: state.status === 2 ? owner : null,
    expiry: state.status === 2 ? new Date(Number(state.expiry) * 1000).toISOString() : null,
    resolver: resolver === zeroAddress ? "Unassigned" : resolver ?? "Unknown", records,
  };
}
