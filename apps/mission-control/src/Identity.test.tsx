import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_CARD, PROPOSED_RECORDS, readIdentity } from "./ensIdentity";
import Identity from "./Identity";

vi.mock("./ensIdentity", async importOriginal => ({
  ...await importOriginal<typeof import("./ensIdentity")>(), readIdentity: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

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
