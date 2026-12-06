import {
  createClient,
  getAddress,
  http,
  isAddress,
  labelhash,
  parseAbi,
  zeroAddress,
} from "viem";
import { getBlock, getChainId, getEnsText, readContract } from "viem/actions";
import { normalize } from "viem/ens";

const registry = "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2";
const universal = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const registryAbi = parseAbi([
  "function getState(uint256 id) view returns ((uint8 status,uint64 expiry,address latestOwner,uint256 tokenId,uint256 resource))",
  "function getOwner(uint256 id) view returns (address)",
  "function getSubregistry(string label) view returns (address)",
  "function hasRoles(uint256 id,uint256 mask,address candidate) view returns (bool)",
]);
const setSubregistry = 1n << 20n;
const endpoints = [
  "https://ethereum.publicnode.com",
  "https://ethereum-rpc.publicnode.com",
  "https://eth.drpc.org",
];
const field = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
field("name").value = query.get("name") ?? "nograos.eth";
field("actor").value = query.get("actor") ?? "";
let currentRequest = 0;

async function inspect(rpc, label, name, candidate) {
  const client = createClient({
    ccipRead: false,
    cacheTime: 0,
    transport: http(rpc, {
      timeout: 8500,
      retryCount: 0,
      fetchOptions: { credentials: "omit", referrerPolicy: "no-referrer" },
    }),
  });
  if ((await getChainId(client)) !== 1) throw Error("Unexpected chain");
  const block = await getBlock(client, { blockTag: "latest" });
  const age = Math.floor(Date.now() / 1000) - Number(block.timestamp);
  if (block.number === null || !block.hash || age > 150 || age < -15)
    throw Error("Unconfirmed block");
  const id = BigInt(labelhash(label));
  const read = (functionName, args) =>
    readContract(client, {
      address: registry,
      abi: registryAbi,
      functionName,
      args,
      blockNumber: block.number,
    });
  const [state, owner, target] = await Promise.all([
    read("getState", [id]),
    read("getOwner", [id]),
    read("getSubregistry", [label]),
  ]);
  if (state.status > 2) throw Error("Unknown registration");
  const active =
    state.status === 2 &&
    state.expiry > block.timestamp &&
    owner !== zeroAddress &&
    owner.toLowerCase() === state.latestOwner.toLowerCase();
  if (state.status === 2 && !active) throw Error("Inconsistent registration");
  const actor = candidate || (active ? owner : null);
  const allowed =
    active && actor
      ? await read("hasRoles", [id, setSubregistry, actor])
      : null;
  let endpoint = null;
  if (active) {
    try {
      endpoint =
        (await getEnsText(client, {
          name,
          key: "agent-endpoint[a2a]",
          blockNumber: block.number,
          universalResolverAddress: universal,
          strict: true,
          gatewayUrls: [],
        })) || "";
    } catch {}
  }
  const check = await getBlock(client, { blockNumber: block.number });
  if (check.hash !== block.hash || check.number !== block.number)
    throw Error("Block changed");
  return {
    name,
    owner,
    actor,
    allowed,
    target,
    active,
    status: state.status,
    block,
    endpoint,
  };
}

function show(r) {
  const decision = r.active
    ? r.allowed
      ? "Authorized"
      : "Permission absent"
    : "No active ENSv2 registration";
  field("decision").textContent = decision;
  field("explain").textContent = r.active
    ? r.allowed
      ? "The registry grants this account permission to attach the registry that manages the agent’s subnames."
      : "The registry denies this account permission to attach a registry for the agent’s subnames."
    : "The registry has no active registration for this agent name.";
  field("owner").textContent = r.active ? r.owner : "Unassigned";
  field("checked").textContent = r.actor || "Unassigned";
  field("subregistry").textContent =
    r.target === zeroAddress ? "Unassigned" : r.target;
  field("record").textContent =
    r.endpoint === null ? "Unavailable" : r.endpoint || "No endpoint published";
  field("block").textContent = String(r.block.number);
  field("block").href = "https://etherscan.io/block/" + r.block.number;
  field("hash").textContent = r.block.hash;
  field("stamp").textContent = new Date(
    Number(r.block.timestamp) * 1000,
  ).toISOString();
  const directory = new URL("https://nograos.com/");
  directory.search = new URLSearchParams({
    view: "identity",
    chain: "mainnet",
    name: r.name,
  });
  field("directory").href = directory.href;
  field("result").hidden = false;
}

async function run(e) {
  e?.preventDefault();
  const request = ++currentRequest;
  field("result").hidden = true;
  field("notice").textContent = "";
  let name;
  try {
    name = normalize(field("name").value.trim());
    if (
      name.split(".").length !== 2 ||
      !name.endsWith(".eth") ||
      new TextEncoder().encode(name).length > 67
    )
      throw Error();
  } catch {
    field("notice").textContent =
      "Enter a second-level .eth name, such as nograos.eth.";
    return;
  }
  const raw = field("actor").value.trim();
  if (raw && (!isAddress(raw) || raw.toLowerCase() === zeroAddress)) {
    field("notice").textContent =
      "Enter an Ethereum account address or leave it blank to inspect the registered owner.";
    return;
  }
  const candidate = raw ? getAddress(raw) : null;
  const url = new URL(location.href);
  url.search = new URLSearchParams(
    candidate ? { name, actor: candidate } : { name },
  );
  history.replaceState(null, "", url);
  field("notice").textContent =
    "Reading the ENSv2 registry on Ethereum Mainnet…";
  for (const rpc of endpoints) {
    if (currentRequest !== request) return;
    try {
      const result = await inspect(rpc, name.slice(0, -4), name, candidate);
      if (currentRequest !== request) return;
      show(result);
      field("notice").textContent = "";
      return;
    } catch (error) {
      console.warn(
        "ENS registry read failed",
        new URL(rpc).hostname,
        error.shortMessage ?? error.message,
      );
    }
  }
  if (currentRequest === request)
    field("notice").textContent =
      "The registry could not be verified at a current block. Try again.";
}

field("form").addEventListener("submit", run);
run();
