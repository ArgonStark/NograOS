import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MissionControlRouter } from "./MissionControlRouter";
import Wallet from "./Wallet";
import { walletConfig } from "./walletBalance";

const account = "0.0.987654321012345678"; // Synthetic; the Mirror transport is mocked.
afterEach(() => {
  vi.unstubAllGlobals(); window.history.replaceState({}, "", "/");
});

it("opens the wallet route", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, {status: 404})));
  window.history.replaceState({}, "", "/?view=wallet");
  render(<MissionControlRouter />);
  expect(await screen.findByRole("heading", {name: "Wallet"})).toBeVisible();
  expect(screen.getByRole("link", { name: "Mission Control" })).toHaveAttribute("href", "?view=mission");
  expect(screen.getByRole("link", {name: "Market"})).toHaveAttribute("href", "?view=market");
});

it("shows an unconfigured wallet without querying Mirror or displaying a balance", () => {
  const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
  render(<Wallet config={walletConfig()} />);
  expect(screen.getByRole("heading", {name: "Wallet unconfigured"})).toBeVisible();
  expect(screen.queryByText(/HBAR/)).not.toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(fetcher).not.toHaveBeenCalled();
});

it("reports a wrong deployment network without requesting the account", async () => {
  const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
  render(<Wallet config={walletConfig(account, "hedera:testnet")} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Wrong network");
  expect(fetcher).not.toHaveBeenCalled();
});

it("shows the configured account and exact HBAR, then reports a missing account or outage on refresh", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(
    `{"account":"${account}","deleted":false,"balance":{"balance":9007199254740993,"timestamp":"1800000000.000000123"}}`))
    .mockResolvedValueOnce(new Response(null, {status: 404})).mockRejectedValueOnce(new Error()));
  render(<Wallet config={walletConfig(account, "hedera:mainnet")} />);
  expect(await screen.findByText(/90071992\.54740993 HBAR/)).toBeVisible();
  expect(screen.getByText(account)).toBeVisible();
  expect(screen.getByText("Observed at")).toBeVisible();
  expect(screen.getByText(/\.000000123Z$/)).toBeVisible();
  expect(screen.getByRole("link", {name: "View on HashScan"})).toHaveAttribute("href", `https://hashscan.io/mainnet/account/${account}`);
  fireEvent.click(screen.getByRole("button", {name: "Refresh balance"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("Account not found");
  expect(screen.queryByText(/HBAR/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name: "Refresh balance"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("mainnet Mirror Node");
});
