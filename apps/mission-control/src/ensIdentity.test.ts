import { afterEach, expect, it, vi } from "vitest";
import { getBlock, getChainId, getEnsResolver, getEnsText, readContract } from "viem/actions";
import { NAME, PROPOSED_RECORDS as proposed, RECORD_KEYS, REGISTRY, readIdentity } from "./ensIdentity";

vi.mock("viem/actions", () => ({
  getBlock: vi.fn(), getChainId: vi.fn(), getEnsResolver: vi.fn(), getEnsText: vi.fn(), readContract: vi.fn(),
}));

const block = { number: 42n, hash: `0x${"a".repeat(64)}`, timestamp: 100n } as const;
const owner = "0x0000000000000000000000000000000000000001";
const resolver = "0x0000000000000000000000000000000000000002";
function setup() {
  vi.spyOn(Date, "now").mockReturnValue(100_000);
  vi.mocked(getChainId).mockResolvedValue(1);
  vi.mocked(getBlock, { partial: true }).mockResolvedValue(block);
  vi.mocked(readContract).mockResolvedValueOnce({ status: 2, expiry: 3600n, latestOwner: owner }).mockResolvedValueOnce(owner);
  vi.mocked(getEnsResolver).mockResolvedValue(resolver);
  vi.mocked(getEnsText).mockResolvedValue(null);
}
const read = () => readIdentity(new AbortController().signal);
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

it("pins the registry, owner, resolver and text record reads to a single mainnet height", async () => {
  setup();
  vi.mocked(getEnsText).mockResolvedValueOnce("Worker".repeat(150)).mockRejectedValueOnce(new Error("RPC unavailable"));
  const value = await read();
  expect(value).toMatchObject({ height: "42", hash: block.hash, status: "Registered", owner, resolver });
  expect(value.records[0].value).toBe("Worker".repeat(150).slice(0, 512) + "…");
  expect(value.records.map(record => record.status)).toEqual(["Published", "Unknown", "Empty", "Empty", "Empty"]);
  expect(vi.mocked(readContract).mock.calls.map(([,p]) => [p.address, p.functionName, p.blockNumber])).toEqual([
    [REGISTRY, "getState", 42n], [REGISTRY, "getOwner", 42n],
  ]);
  expect(vi.mocked(getEnsResolver).mock.calls[0][1]).toMatchObject({name: NAME, blockNumber: 42n});
  expect(vi.mocked(getEnsText).mock.calls.map(([,p]) => [p.name, p.key, p.blockNumber, p.strict])).toEqual(
    RECORD_KEYS.map(key => [NAME, key, 42n, true]));
  expect(vi.mocked(getBlock).mock.calls.map(([,p]) => p)).toEqual([{blockTag: "latest"}, {blockNumber: 42n}]);
});

it("rejects a wrong chain before reading a block or a contract", async () => {
  vi.mocked(getChainId).mockResolvedValue(11155111);
  await expect(read()).rejects.toThrow("Unexpected chain");
  expect(getBlock).not.toHaveBeenCalled();
  expect(readContract).not.toHaveBeenCalled();
});

it("discards registry and record reads when the block hash changes", async () => {
  setup();
  vi.mocked(getBlock, { partial: true }).mockResolvedValueOnce(block)
    .mockResolvedValueOnce({...block, hash: `0x${"b".repeat(64)}`});
  await expect(read()).rejects.toThrow("Block changed");
});

it("distinguishes an unreadable resolver from an unassigned resolver", async () => {
  setup();
  vi.mocked(getEnsResolver).mockRejectedValue(new Error("RPC unavailable"));
  expect((await read()).records.every(record => record.status === "Unknown")).toBe(true);
  setup();
  vi.mocked(getEnsResolver).mockResolvedValue("0x0000000000000000000000000000000000000000");
  expect((await read()).records.every(record => record.status === "No resolver")).toBe(true);
  expect(getEnsText).not.toHaveBeenCalled();
});

it.each([
  { status: 2, expiry: 100n, latestOwner: owner },
  { status: 2, expiry: 3600n, latestOwner: resolver },
  { status: 3, expiry: 3600n, latestOwner: owner },
])("rejects inconsistent registration evidence", async state => {
  setup();
  vi.mocked(readContract).mockReset().mockResolvedValueOnce(state).mockResolvedValueOnce(owner);
  await expect(read()).rejects.toThrow("Inconsistent registry state");
});

it("keeps an expired name's previous owner out of the result", async () => {
  setup();
  vi.mocked(readContract).mockReset().mockResolvedValueOnce({ status: 0, expiry: 10n, latestOwner: owner })
    .mockResolvedValueOnce("0x0000000000000000000000000000000000000000");
  expect(await read()).toMatchObject({ status: "Unregistered", owner: null, expiry: null });
});

it("compares raw text only against the proposed value for the same key", async () => {
  setup();
  vi.mocked(getEnsText).mockImplementation(async (_client, query) => {
    if (query.key === "agent-context") return proposed["agent-context"] + "#other";
    if (query.key === "agent-endpoint[a2a]") return proposed["agent-endpoint[a2a]"];
    return proposed["agent-context"];
  });
  const result = await read();
  expect(result.records.map(record => record.matchesProposal)).toEqual([false, true, undefined, undefined, undefined]);
  setup();
  vi.mocked(getEnsText).mockResolvedValueOnce(proposed["agent-context"])
    .mockResolvedValueOnce("https://nograos.com.example.org/a2a/v1");
  expect((await read()).records.slice(0, 2).map(record => record.matchesProposal)).toEqual([true, false]);
});

it("uses the selected Sepolia name for resolver and text calldata without reading Mainnet registration", async () => {
  setup();
  vi.mocked(getChainId).mockResolvedValue(11155111);
  await readIdentity(new AbortController().signal, "Treasury.NograOS.eth", "sepolia");
  expect(getEnsResolver).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: "treasury.nograos.eth" }));
  expect(vi.mocked(getEnsText).mock.calls.every(([, q]) => q.name === "treasury.nograos.eth")).toBe(true);
  expect(readContract).not.toHaveBeenCalled();
});

it("rejects URL input before any network call", async () => {
  await expect(readIdentity(new AbortController().signal, "https://example.com")).rejects.toThrow();
  expect(getChainId).not.toHaveBeenCalled();
});

it("rejects a stale RPC head before publishing a live observation", async () => {
  setup();
  vi.spyOn(Date, "now").mockReturnValue(221_000);
  await expect(read()).rejects.toThrow("live observation window");
  expect(getEnsResolver).not.toHaveBeenCalled();
});
