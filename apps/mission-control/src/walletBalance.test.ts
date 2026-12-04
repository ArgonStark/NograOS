import { expect, it, vi } from "vitest";
import { formatAmount } from "./format";
import { readWalletBalance, walletConfig } from "./walletBalance";

// Synthetic identifier; all reads use the injected fetch.
const account = "0.0.987654321012345678";
const config = { kind: "configured", account } as const;
const signal = new AbortController().signal;
const reply = (amount: string, id = account) => `{"account":"${id}","deleted":false,"balance":{"balance":${amount}}}`;

it("requires a numeric owner account and an explicit mainnet deployment", () => {
  expect(walletConfig()).toEqual({kind: "unconfigured"});
  expect(walletConfig(account, "hedera:testnet")).toEqual({kind: "wrong-network"});
  expect(walletConfig(account)).toEqual({kind: "invalid-config"});
  for (const id of ["0.0.0", "0.0.01", "0.0.9223372036854775808", `${account}/transactions`, `${account}\n`]) {
    expect(walletConfig(id, "hedera:mainnet")).toEqual({kind: "invalid-config"});
  }
  expect(walletConfig(account, "hedera:mainnet")).toEqual(config);
});

it.each([["0", "0 HBAR"], ["1", "0.00000001 HBAR"], ["9223372036854775807", "92233720368.54775807 HBAR"]])(
  "reads %s tinybar exactly from the fixed mainnet account endpoint", async (amount, display) => {
    const fetcher = vi.fn().mockResolvedValue(new Response(reply(amount)));
    const result = await readWalletBalance(config, signal, fetcher);
    expect(fetcher).toHaveBeenCalledWith(`https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/${account}?transactions=false`,
      expect.objectContaining({ method: "GET", credentials: "omit", redirect: "error", signal }));
    expect(result).toMatchObject({kind: "ready", tinybar: amount});
    if (result.kind === "ready") {
      expect(formatAmount("0.0.0", result.tinybar)).toContain(`(${display})`);
      expect(Date.parse(result.observedAt)).toBeGreaterThan(0);
    }
  });

it("distinguishes a missing account, an outage and an invalid balance", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, {status: 404})).mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce(new Response(null, {status: 429}));
  for (const kind of ["not-found", "unavailable", "unavailable"]) expect(await readWalletBalance(config, signal, fetcher)).toEqual({kind});
  for (const body of [reply("1", "0.0.987654321012345679"), reply("1").replace("false", "true"), reply("null"), reply("1e2"),
    reply("-1"), reply("9223372036854775808"), reply('1,"balance":2')]) {
    fetcher.mockResolvedValueOnce(new Response(body));
    expect(await readWalletBalance(config, signal, fetcher)).toEqual({kind: "invalid-response"});
  }
});
