import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { readIdentity } from "./ensIdentity";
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
      {key: "agent-context", status: "Published", value: "Worker <img src=x>"},
      {key: "agent-endpoint[a2a]", status: "Published", value: "https://worker.example/a2a"},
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
  expect(screen.getByRole("button", {name: "Refresh"})).toBeEnabled();
});
