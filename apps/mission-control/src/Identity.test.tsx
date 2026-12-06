import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_CARD, PROPOSED_RECORDS, readIdentity } from "./ensIdentity";
import Identity from "./Identity";

vi.mock("./ensIdentity", async importOriginal => ({
  ...await importOriginal<typeof import("./ensIdentity")>(), readIdentity: vi.fn(),
}));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); window.history.replaceState(null, "", "/"); });

it("retains the pinned snapshot as a previous read when refresh fails", async () => {
  const blockHash = `0x${"1".repeat(64)}` as const;
  vi.mocked(readIdentity).mockResolvedValueOnce({
    height: "42", hash: blockHash, at: "2026-12-04T13:29:35.000Z", status: "Registered",
    owner: "0x0000000000000000000000000000000000000001", expiry: "2027-12-04T13:29:35.000Z",
    resolver: "Unknown", records: [
      {key: "agent-context", status: "Published", value: "Worker <img src=x>", matchesProposal: false},
      {key: "agent-endpoint[a2a]", status: "Published", value: "https://worker.example/a2a", matchesProposal: false},
    ],
  }).mockRejectedValueOnce(new Error("unavailable"));
  render(<Identity />);
  expect(screen.getByRole("link", { name: "Mission Control" })).toHaveAttribute("href", "?view=mission");
  expect(await screen.findByRole("link", {name: "42"})).toHaveAttribute("href", "https://etherscan.io/block/42");
  expect(screen.getByText(blockHash)).toBeVisible();
  expect(screen.getByText("Worker <img src=x>")).toBeVisible();
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(screen.getByText("https://worker.example/a2a")).toBeVisible();
  expect(screen.queryByRole("link", {name: "https://worker.example/a2a"})).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name: "Refresh"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("Showing the last successful read");
  expect(screen.getByText(/Previous read at block/)).toBeVisible();
});

it("offers refresh without displaying invented ownership when the first read fails", async () => {
  vi.mocked(readIdentity).mockRejectedValueOnce(new Error("unavailable"));
  render(<Identity />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Live identity unavailable");
  expect(screen.queryByText("Owner")).not.toBeInTheDocument();
  expect(screen.getByRole("link", {name: "NograOS A2A Agent Card"})).toHaveAttribute("href", AGENT_CARD);
  expect(screen.getByRole("link", {name: "NograOS HOL profile"})).toHaveAttribute("href", PROPOSED_RECORDS["agent-context"]);
  expect(screen.getAllByText("No confirmed read")).toHaveLength(2);
  expect(screen.queryByText("Exact text match")).not.toBeInTheDocument();
  expect(screen.getByRole("button", {name: "Refresh"})).toBeEnabled();
});

it.each([
  ["Registered", "Published", "Exact text match"],
  ["Registered", "Empty", "Empty"],
  ["Unregistered", "Published", "Name unregistered"],
  ["Reserved", "Published", "Name reserved"],
] as const)("shows comparisons for %s with %s records", async (registration, status, expected) => {
  vi.mocked(readIdentity).mockResolvedValue({
    status: registration, height: "43", hash: `0x${"a".repeat(64)}`, at: "2026-12-04T16:10:59.000Z",
    owner: registration === "Registered" ? "0x0000000000000000000000000000000000000001" : null,
    expiry: null, resolver: "0x0000000000000000000000000000000000000002",
    records: [
      status === "Published" ? {key: "agent-context", status, value: PROPOSED_RECORDS["agent-context"], matchesProposal: true}
        : {key: "agent-context", status},
      {key: "agent-endpoint[a2a]", status: "Unknown"},
    ],
  });
  render(<Identity />);
  const region = screen.getByRole("region", {name: "Public directory links"});
  expect(await screen.findByText(/Compared with nograos.eth at Ethereum block 43/)).toBeVisible();
  expect(region).toHaveTextContent(expected);
  if (registration === "Registered") expect(region).toHaveTextContent("Record unreadable");
  if (expected !== "Exact text match") expect(region).not.toHaveTextContent("Exact text match");
});

it("follows a newly published endpoint only when the live Agent Card lists the same interface", async () => {
  const snapshot = { status: "Registered", owner: "0x0000000000000000000000000000000000000001", expiry: null,
    height: "50", hash: `0x${"a".repeat(64)}`, at: "2026-12-06T09:00:00Z", resolver: "0x0000000000000000000000000000000000000002" } as const;
  const endpoint = PROPOSED_RECORDS["agent-endpoint[a2a]"];
  vi.mocked(readIdentity).mockResolvedValueOnce({ ...snapshot, records: [{ key: "agent-endpoint[a2a]", status: "Empty" }] })
    .mockResolvedValueOnce({ ...snapshot, height: "51", records: [{ key: "agent-endpoint[a2a]", status: "Published", value: endpoint, matchesProposal: true }] });
  const reply = (url: string) => new Response(JSON.stringify({ name: "Directory", version: "1.2", supportedInterfaces: [{ url, protocolBinding: "JSONRPC" }] }));
  const fetchCard = vi.fn().mockResolvedValueOnce(reply("https://elsewhere.example")).mockResolvedValueOnce(reply(endpoint));
  vi.stubGlobal("fetch", fetchCard);
  render(<Identity />);
  expect(await screen.findByText(/No A2A endpoint is published/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Follow endpoint/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  const follow = await screen.findByRole("button", { name: /Follow endpoint/ });
  fireEvent.click(follow);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not verify");
  fireEvent.click(follow);
  expect(await screen.findByRole("link", { name: "Directory" })).toHaveAttribute("href", AGENT_CARD);
  expect(fetchCard).toHaveBeenCalledWith(AGENT_CARD, expect.objectContaining({ credentials: "omit", redirect: "error", cache: "no-store" }));
});

it("switches chain and name, clears previous evidence and reports a missing child resolver", async () => {
  const snapshot = { status: "Unregistered", owner: null, expiry: null, height: "44", hash: `0x${"a".repeat(64)}`,
    at: "2026-12-06T09:00:00Z", resolver: "Unassigned", records: [{ key: "agent-endpoint[a2a]", status: "No resolver" }] } as const;
  vi.mocked(readIdentity).mockResolvedValue({ ...snapshot, records: [...snapshot.records] });
  render(<Identity />);
  await screen.findByRole("link", { name: "44" });
  fireEvent.change(screen.getByLabelText("ENS name"), { target: { value: "compute.nograos.eth" } });
  fireEvent.change(screen.getByLabelText("Network"), { target: { value: "sepolia" } });
  fireEvent.click(screen.getByRole("button", { name: "Resolve name" }));
  expect(await screen.findByText("No resolver was found for compute.nograos.eth on Sepolia.")).toBeVisible();
  expect(screen.getByRole("link", { name: "44" })).toHaveAttribute("href", "https://sepolia.etherscan.io/block/44");
  expect(screen.queryByText("Proposed ENS text records")).not.toBeInTheDocument();
  expect(readIdentity).toHaveBeenLastCalledWith(expect.any(AbortSignal), "compute.nograos.eth", "sepolia");
});
