import { expect, it, vi } from "vitest";
import { formatAmount } from "./format";
import { readWalletBalance, walletConfig } from "./walletBalance";

// Synthetic identifier; all reads use the injected fetch.
const account = "0.0.987654321012345678";
const config = { kind: "configured", account } as const;
const signal = new AbortController().signal;
const reply = (amount: string, id = account) => `{"account":"${id}","deleted":false,"balance":{"balance":${amount},"timestamp":null}}`;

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

const limit = 256 * 1024;
function mirrorStream(size: number, declaredLength?: number) {
  // Split both the UTF-8 BOM and the two-byte memo character between reads.
  const json = new TextEncoder().encode('\uFEFF{"memo":"é",' + reply("42").slice(1));
  const bytes = new Uint8Array(size).fill(0x20);
  bytes.set(json);
  const split = json.indexOf(0xc3) + 1;
  const chunks = [bytes.subarray(0, 1), bytes.subarray(1, split), bytes.subarray(split, limit)];
  if (size > limit) chunks.push(bytes.subarray(limit));
  const cancel = vi.fn();
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    const chunk = chunks.shift();
    if (chunk) controller.enqueue(chunk);
    else controller.close();
  });
  const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  const headers = declaredLength === undefined ? undefined : { "Content-Length": String(declaredLength) };
  return { response: new Response(stream, { headers }), pull, cancel };
}

it.each([limit, undefined])("accepts exactly 256 KiB of split UTF-8 with declared length %s", async length => {
  const { response } = mirrorStream(limit, length);
  const result = await readWalletBalance(config, signal, vi.fn().mockResolvedValue(response));
  expect(result).toMatchObject({ kind: "ready", tinybar: "42" });
});

it("rejects a declared length one byte over the cap before pulling the body", async () => {
  const { response, pull, cancel } = mirrorStream(limit + 1, limit + 1);
  expect(await readWalletBalance(config, signal, vi.fn().mockResolvedValue(response))).toEqual({ kind: "invalid-response" });
  expect(pull).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([undefined, limit])("cancels on the first excess byte even with declared length %s", async length => {
  const { response, cancel } = mirrorStream(limit + 1, length);
  expect(await readWalletBalance(config, signal, vi.fn().mockResolvedValue(response))).toEqual({ kind: "invalid-response" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.body?.locked).toBe(false);
});

it("keeps a timeout during the body read unavailable", async () => {
  const deadline = new AbortController();
  const stream = new ReadableStream({
    start(controller) {
      deadline.signal.addEventListener("abort", () => controller.error(deadline.signal.reason));
    },
    pull() { deadline.abort(); },
  }, { highWaterMark: 0 });
  const fetcher = vi.fn().mockResolvedValue(new Response(stream));
  expect(await readWalletBalance(config, deadline.signal, fetcher)).toEqual({ kind: "unavailable" });
  expect(stream.locked).toBe(false);
});

it.each([
  ["1800000000", "2027-01-15T08:00:00.000000000Z"],
  ["1800000000.1", "2027-01-15T08:00:00.100000000Z"],
  ["1800000000.000001", "2027-01-15T08:00:00.000001000Z"],
  ["1800000000.000000001", "2027-01-15T08:00:00.000000001Z"],
  [null, undefined],
])("keeps the balance and reads Mirror timestamp %s exactly", async (timestamp, balanceAt) => {
  const body = JSON.stringify({ account, deleted: false, balance: { balance: 42, timestamp } });
  const result = await readWalletBalance(config, signal, vi.fn().mockResolvedValue(new Response(body)));
  expect(result).toMatchObject({ kind: "ready", tinybar: "42", balanceAt, observedAt: expect.any(String) });
});

it.each([
  '{"balance":42}',
  '{"balance":42,"timestamp":null,"timestamp":"1800000000.1"}',
  '{"balance":42,"timestamp":"1800000000","timestamp":null}',
  '{"balance":42,"timestamp":"1800000000","timestamp":"1800000000.1"}',
  '{"balance":42,"timestamp":{}}', '{"balance":42,"timestamp":1800000000}',
  '{"balance":42,"timestamp":"1800000000."}', '{"balance":42,"timestamp":"1800000000.1234567890"}',
])("rejects a missing, repeated or malformed Mirror timestamp in %s", async balance => {
  const body = `{"account":"${account}","deleted":false,"balance":${balance}}`;
  expect(await readWalletBalance(config, signal, vi.fn().mockResolvedValue(new Response(body))))
    .toEqual({ kind: "invalid-response" });
});
