import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { HostedCheckout } from "./HostedCheckout";
import {
  checkedSignatureHeader,
  newOrder,
  quoteOrder,
  readOffers,
  readResult,
  type Channel,
  type Offer,
} from "./hostedCheckoutData";

const outputHash = "fdc4207fb8ce334fb3698e3e5c0516c77842893b1c93114e8f47ff7f96769eac";
const clock = () => Math.floor(Date.now() / 1000);
const base = "/api/mainnet/inference";
const buyer = "0.0.52";
const tx = buyer + "@1700000000.000000001";
function offer(channel: Channel = "hedera_native_transfer"): Offer {
  return {
    model: "acme/chat",
    channel,
    recipient: "0.0.50",
    feePayer: channel === "x402" ? "0.0.51" : null,
    amount: "100000",
    maxBytes: 128,
    maxOutput: 32,
    until: clock() + 600,
  };
}
function basis(o: Offer) {
  return {
    exchange_rate_url: "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate",
    cent_equivalent: 147540, hbar_equivalent: 30000, rate_expiration_unix_s: o.until,
    fee_policy: "buyer_pays_network_fee_separately",
  };
}
function envelope(o: Offer) {
  return {
    version: 1,
    seller: "NograOS",
    network: "hedera:mainnet",
    asset: "0.0.0",
    service_id: "text-inference",
    prompt_processing: "external",
    quote_url: location.origin + base + (o.channel === "x402" ? "/quotes" : "/direct/quotes"),
    payment_channel: o.channel,
    models: [
      {
        model: o.model,
        amount_atomic: o.amount,
        fee_payer: o.feePayer,
        recipient: o.recipient,
        available: true,
        ...(o.channel === "hedera_native_transfer" ? { price_basis: basis(o) } : {}),
        max_prompt_bytes: o.maxBytes,
        max_output_tokens: o.maxOutput,
        price_valid_until_unix_s: o.until,
        payment_channel: o.channel,
      },
    ],
  };
}
function quote(o: Offer, id: string) {
  const endpoint = location.origin + base + "/orders/" + id;
  return {
    version: 2,
    service_id: "text-inference",
    network: "hedera:mainnet",
    asset: "0.0.0",
    model: o.model,
    order_id: id,
    recipient: o.recipient,
    fee_payer: o.feePayer ?? buyer,
    amount_atomic: o.amount,
    payment_channel: o.channel,
    expires_at_unix_s: clock() + 110,
    result_url: endpoint + "/result",
    ...(o.channel === "x402"
      ? { payment_url: endpoint + "/payment" }
      : { price_basis: basis(o), buyer_account: buyer, memo: id, claim_url: endpoint + "/claim", claim_by_unix_s: clock() + 1900 }),
  };
}
async function delivery(o: Offer, id: string, transaction = tx) {
  const text = "Private answer.";
  const hash = outputHash;
  return {
    network: "hedera:mainnet",
    order_id: id,
    result: {
      version: 2,
      service_id: "text-inference",
      model: o.model,
      order_id: id,
      output_text: text,
      output_sha256: hash,
    },
    receipt: {
      order_id: id,
      status: "settled",
      network: "hedera:mainnet",
      asset: "0.0.0",
      amount_atomic: o.amount,
      recipient: o.recipient,
      transaction_id: transaction,
      payment_channel: o.channel,
    },
  };
}
function fill() {
  fireEvent.change(screen.getByLabelText("Buyer Mainnet account"), { target: { value: buyer } });
  fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Private prompt." } });
  fireEvent.click(screen.getByRole("button", { name: "Request hosted quote" }));
}
beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal("crypto", {
    getRandomValues: crypto.getRandomValues.bind(crypto),
    subtle: {
      digest: async (_: string, data: Uint8Array) => {
        expect(new TextDecoder().decode(data)).toBe("Private answer.");
        return Uint8Array.from(outputHash.match(/../g)!, (pair) => parseInt(pair, 16)).buffer;
      },
    },
  });
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it("recovers a native invoice in the same tab, claims the buyer transfer, and verifies the private receipt", async () => {
  const terms = offer();
  let id = "",
    auth = "";
  const seen: string[] = [];
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const token = headers.get("Authorization")!;
    if (auth) expect(token).toBe(auth);
    else auth = token;
    expect(token).toMatch(/^Bearer [a-f0-9]{64}$/);
    expect(init.credentials).toBe("omit");
    seen.push(path);
    if (path.endsWith("/direct/quotes")) {
      const data = JSON.parse(String(init.body));
      expect(data.buyer_account).toBe(buyer);
      expect(data.prompt).toBe("Private prompt.");
      if (id) expect(data.order_id).toBe(id);
      id = data.order_id;
      return Response.json(quote(terms, id));
    }
    if (path.endsWith("/claim")) {
      expect(JSON.parse(String(init.body))).toEqual({ transaction_id: tx });
      return new Response("{}", { status: 202 });
    }
    if (path.endsWith("/result")) return Response.json(await delivery(terms, id));
    throw Error();
  });
  vi.stubGlobal("fetch", fetcher);
  const mounted = render(<HostedCheckout offer={terms} />);
  fill();
  expect(await screen.findByText(/In your Mainnet wallet/)).toBeVisible();
  expect(screen.getByText(terms.recipient)).toBeVisible();
  mounted.unmount();
  render(<HostedCheckout />);
  expect(screen.queryByText(/In your Mainnet wallet/)).toBeNull();
  fireEvent.click(screen.getByText("Verify saved quote with NograOS"));
  expect(await screen.findByText(/In your Mainnet wallet/)).toBeVisible();
  const transactionInput = screen.getByLabelText("Original Mainnet transaction ID");
  const dashed = tx.replace("@", "-").replace(/\.([0-9]{9})$/, "-$1");
  fireEvent.change(transactionInput, { target: { value: dashed.replace(buyer, "0.0.999") } });
  fireEvent.click(screen.getByRole("button", { name: "Submit transfer claim" }));
  expect(await screen.findByText(/original transaction ID from the quoted buyer/)).toBeVisible();
  expect(seen).toHaveLength(2);
  fireEvent.change(transactionInput, { target: { value: dashed } });
  fireEvent.click(screen.getByRole("button", { name: "Submit transfer claim" }));
  expect(await screen.findByText(/Claim submitted/)).toBeVisible();
  fireEvent.click(screen.getByText("Check private result"));
  expect(await screen.findByText("Private answer.")).toBeVisible();
  expect(seen).toEqual([
    base + "/direct/quotes",
    base + "/direct/quotes",
    base + "/orders/" + id + "/claim",
    base + "/orders/" + id + "/result",
  ]);
});

it("handles an unpriced admitted row independently while rejecting unusable native prices", () => {
  const valid = offer();
  const data = envelope(valid);
  const ready = data.models[0];
  const paused = { ...ready, model: "vendor/paused", available: false, price_valid_until_unix_s: 0, price_basis: undefined };
  const discover = (rows: unknown[]) => readOffers({ ...data, ...paused, models: rows });
  expect(discover([paused])).toEqual({ admitted: new Set([paused.model]), offers: [] });
  for (const rows of [[paused, ready], [ready, paused]]) {
    expect(discover(rows).offers).toEqual([valid]);
  }
  expect(discover([{ ...paused, price_valid_until_unix_s: valid.until, price_basis: basis(valid) }]).offers).toEqual([]);
  expect(discover([{ ...ready, price_valid_until_unix_s: clock() }]).offers).toEqual([]);
  expect(discover([{ ...ready, price_basis: { ...basis(valid), rate_expiration_unix_s: clock() } }]).offers).toEqual([]);
  expect(() => discover([paused, paused])).toThrow();
  expect(() => discover([{ ...paused, price_valid_until_unix_s: -1 }])).toThrow();
  expect(() => newOrder({ ...valid, until: clock() }, buyer, valid.amount, "p", 1)).toThrow();
});

it("rejects missing admission, substituted route, account, model, memo, amount, fee owner and private output", async () => {
  const terms = offer(),
    advertised = envelope(terms);
  expect(readOffers(advertised).offers).toEqual([terms]);
  expect(() => readOffers({ ...advertised, quote_url: "https://other.invalid" })).toThrow();
  expect(readOffers({ ...advertised, models: [{ ...advertised.models[0], available: false }] }).offers).toEqual([]);
  expect(() => newOrder(terms, buyer, "1", "p", 1)).toThrow();
  const o = newOrder(terms, buyer, terms.amount, "p", 1);
  for (const patch of [
    { recipient: "0.0.91" },
    { amount_atomic: "1" },
    { fee_payer: "0.0.53" },
    { memo: "wrong" },
    { expires_at_unix_s: clock() - 1 },
    { price_basis: { ...basis(terms), rate_expiration_unix_s: clock() - 1 } },
    { buyer_account: "0.0.51" },
    { model: "other/model" },
    { claim_url: "https://other.invalid" },
    { claim_by_unix_s: clock() - 1 },
  ]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...quote(terms, o.id), ...patch })));
    await expect(quoteOrder(o)).rejects.toThrow();
  }
  const d = await delivery(terms, o.id);
  await expect(readResult(o, { ...d, result: { ...d.result, output_sha256: "0".repeat(64) } })).rejects.toThrow();
  await expect(
    readResult(o, { ...d, receipt: { ...d.receipt, transaction_id: "0.0.51@1700000000.000000001" } }),
  ).rejects.toThrow();
});

it("binds the x402 challenge and signed envelope to the same merchant, fee payer, invoice and amount", async () => {
  const terms = offer("x402");
  const o = newOrder(terms, buyer, terms.amount, "p", 1);
  const resource = { url: location.origin + base + "/orders/" + o.id + "/payment" };
  const accepted = {
    scheme: "exact",
    asset: "0.0.0",
    network: "hedera:mainnet",
    amount: terms.amount,
    payTo: terms.recipient,
    maxTimeoutSeconds: 120,
    extra: { orderId: o.id, feePayer: terms.feePayer },
  };
  const enc = (payload: unknown) => btoa(JSON.stringify(payload));
  expect(() => checkedSignatureHeader(enc({ x402Version: 2, resource, accepts: [accepted] }), o, false)).not.toThrow();
  expect(() =>
    checkedSignatureHeader(enc({ x402Version: 2, resource, accepted, payload: { transaction: "fixture" } }), o, true),
  ).not.toThrow();
  expect(() =>
    checkedSignatureHeader(
      enc({
        x402Version: 2,
        resource,
        accepted: { ...accepted, payTo: "0.0.90" },
        payload: { transaction: "fixture" },
      }),
      o,
      true,
    ),
  ).toThrow();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(quote(terms, o.id))));
  expect((await quoteOrder(o)).expiry).toBeGreaterThan(clock());
});

it("uses the identical bearer and invoice after a lost quote response and excludes secrets from URLs", async () => {
  const terms = offer();
  const fetcher = vi
    .fn(async (_url: string, init: RequestInit) => Response.json(quote(terms, JSON.parse(String(init.body)).order_id)))
    .mockRejectedValueOnce(new TypeError("Offline"));
  vi.stubGlobal("fetch", fetcher);
  render(<HostedCheckout offer={terms} />);
  fill();
  expect(await screen.findByText("Offline")).toBeVisible();
  fireEvent.click(screen.getByText("Retry original quote"));
  expect(await screen.findByText(/In your Mainnet wallet/)).toBeVisible();
  const [[urlA, a], [urlB, b]] = fetcher.mock.calls;
  expect(urlA).toBe(base + "/direct/quotes");
  expect(urlB).toBe(urlA);
  expect(a.body).toBe(b.body);
  expect(a.headers).toEqual(b.headers);
  expect(a).toMatchObject({ redirect: "error", referrerPolicy: "no-referrer", credentials: "omit", cache: "no-store" });
});
