import { boundedJson, record } from "./inferenceMarketData";

export const hostedBase = "/api/mainnet/inference";
export const hostedOfferPath = hostedBase + "/offer";
export const accountPattern = /^0\.0\.[1-9][0-9]{0,18}$/;
export const txPattern = /^(0\.0\.[1-9][0-9]{0,18})@[1-9][0-9]{0,18}\.[0-9]{9}$/;
const idPattern = /^mn_[a-zA-Z0-9_-]{1,61}$/;
const modelPattern = /^[a-zA-Z0-9._+~-]+\/[a-zA-Z0-9._:+~-]+$/;
export const atomic = (v: unknown): v is string =>
  typeof v === "string" && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n;
export type Channel = "x402" | "hedera_native_transfer";
export interface Offer {
  model: string;
  channel: Channel;
  amount: string;
  recipient: string;
  feePayer: string | null;
  maxBytes: number;
  maxOutput: number;
  until: number;
}
export interface Order {
  offer: Offer;
  id: string;
  bearer: string;
  buyer: string;
  ceiling: string;
  prompt: string;
  output: number;
  expiry?: number;
  claimBy?: number;
  claimTx?: string;
  attempted?: boolean;
}
const whole = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
export const quotePath = (channel: Channel) => hostedBase + (channel === "x402" ? "/quotes" : "/direct/quotes");
export const orderPath = (id: string, operation: "payment" | "claim" | "result") =>
  `${hostedBase}/orders/${id}/${operation}`;
const now = () => Math.floor(Date.now() / 1000);
const abs = (path: string) => location.origin + path;
function invalid(): never {
  throw new Error("The response differs from the accepted Mainnet terms.");
}
function isOffer(value: unknown, minUntil = 1): value is Offer {
  const row = record(value);
  return (
    !!row &&
    typeof row.model === "string" &&
    row.model.length <= 169 &&
    modelPattern.test(row.model) &&
    atomic(row.amount) &&
    typeof row.recipient === "string" &&
    accountPattern.test(row.recipient) &&
    ((row.channel === "x402" &&
      typeof row.feePayer === "string" &&
      accountPattern.test(row.feePayer) &&
      row.recipient !== row.feePayer) ||
      (row.channel === "hedera_native_transfer" && row.feePayer === null)) &&
    whole(row.maxBytes, 1, 8192) &&
    whole(row.maxOutput, 1, 256) &&
    whole(row.until, minUntil, Number.MAX_SAFE_INTEGER)
  );
}
function hasCurrentBasis(value: unknown, until: number) {
  const basis = record(value);
  return !!basis && basis.exchange_rate_url === "https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate" &&
    basis.fee_policy === "buyer_pays_network_fee_separately" &&
    whole(basis.cent_equivalent, 1, 2147483647) && whole(basis.hbar_equivalent, 1, 2147483647) &&
    whole(basis.rate_expiration_unix_s, until, Number.MAX_SAFE_INTEGER);
}
export function readOffers(value: unknown) {
  const data = record(value);
  if (
    !data ||
    data.version !== 1 ||
    data.seller !== "NograOS" ||
    data.service_id !== "text-inference" ||
    data.network !== "hedera:mainnet" ||
    data.asset !== "0.0.0" ||
    data.prompt_processing !== "external" ||
    !Array.isArray(data.models) ||
    data.models.length > 1024
  )
    return invalid();
  const channel = data.payment_channel ?? "x402";
  if ((channel !== "x402" && channel !== "hedera_native_transfer") || data.quote_url !== abs(quotePath(channel)))
    return invalid();
  const offers: Offer[] = [];
  const seen = new Set<string>();
  const at = now();
  for (const raw of data.models) {
    const row = record(raw);
    if (!row || typeof row.available !== "boolean" || (row.payment_channel ?? channel) !== channel) return invalid();
    const offer = {
      channel,
      model: row.model,
      amount: row.amount_atomic,
      recipient: row.recipient,
      feePayer: row.fee_payer,
      maxBytes: row.max_prompt_bytes,
      maxOutput: row.max_output_tokens,
      until: row.price_valid_until_unix_s,
    };
    if (!isOffer(offer, row.available ? 1 : 0) || seen.has(offer.model)) return invalid();
    seen.add(offer.model);
    if (row.available && offer.until > at && offer.until <= at + 900 &&
      (channel === "x402" || hasCurrentBasis(row.price_basis, offer.until))) offers.push(offer);
  }
  return { offers, admitted: seen };
}
export function isOrder(value: unknown): value is Order {
  const o = record(value);
  return (
    !!o &&
    isOffer(o.offer) &&
    typeof o.id === "string" &&
    idPattern.test(o.id) &&
    typeof o.bearer === "string" &&
    /^[a-f0-9]{64}$/.test(o.bearer) &&
    typeof o.buyer === "string" &&
    accountPattern.test(o.buyer) &&
    o.buyer !== o.offer.recipient &&
    o.buyer !== o.offer.feePayer &&
    atomic(o.ceiling) &&
    BigInt(o.ceiling) >= BigInt(o.offer.amount) &&
    typeof o.prompt === "string" &&
    !!o.prompt.trim() &&
    new TextEncoder().encode(o.prompt).length <= o.offer.maxBytes &&
    whole(o.output, 1, o.offer.maxOutput) &&
    (o.expiry === undefined || whole(o.expiry, 1, Number.MAX_SAFE_INTEGER)) &&
    (o.claimBy === undefined || whole(o.claimBy, 1, Number.MAX_SAFE_INTEGER)) &&
    (o.attempted === undefined || typeof o.attempted === "boolean") &&
    (o.claimTx === undefined || (typeof o.claimTx === "string" && txPattern.exec(o.claimTx)?.[1] === o.buyer))
  );
}
function randomHex(bytes: number) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (n) => n.toString(16).padStart(2, "0")).join("");
}
export function newOrder(offer: Offer, buyer: string, ceiling: string, prompt: string, output: number): Order {
  const o = { offer, buyer, ceiling, prompt, output, id: "mn_" + randomHex(16), bearer: randomHex(32) };
  if (!isOrder(o) || offer.until <= now())
    throw new Error("Check the buyer account, current offer, prompt limits and spending ceiling.");
  return o;
}
export function request(path: string, method: "POST" | "GET", o: Order, body?: unknown, signature?: string) {
  return fetch(path, {
    method,
    mode: "same-origin",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(20000),
    headers: {
      Authorization: `Bearer ${o.bearer}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(signature ? { "Payment-Signature": signature } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
export async function quoteOrder(o: Order) {
  const { offer } = o;
  const response = await request(quotePath(offer.channel), "POST", o, {
    version: 2,
    service_id: "text-inference",
    model: offer.model,
    order_id: o.id,
    network: "hedera:mainnet",
    asset: "0.0.0",
    buyer_account: o.buyer,
    max_amount_atomic: o.ceiling,
    prompt: o.prompt,
    max_output_tokens: o.output,
  });
  const q = record(await boundedJson(response, 32768));
  const direct = offer.channel === "hedera_native_transfer";
  if (
    !q ||
    q.version !== 2 ||
    q.service_id !== "text-inference" ||
    q.model !== offer.model ||
    q.order_id !== o.id ||
    q.network !== "hedera:mainnet" ||
    q.asset !== "0.0.0" ||
    q.amount_atomic !== offer.amount ||
    q.recipient !== offer.recipient ||
    q.fee_payer !== (direct ? o.buyer : offer.feePayer) ||
    (q.payment_channel ?? "x402") !== offer.channel ||
    q.result_url !== abs(orderPath(o.id, "result")) ||
    !whole(q.expires_at_unix_s, now() + 1, Math.min(offer.until, now() + 125)) ||
    (direct
      ? !hasCurrentBasis(q.price_basis, q.expires_at_unix_s) || q.memo !== o.id || q.buyer_account !== o.buyer || q.claim_url !== abs(orderPath(o.id, "claim"))
      : q.payment_url !== abs(orderPath(o.id, "payment")))
  )
    return invalid();
  if (direct && !whole(q.claim_by_unix_s, q.expires_at_unix_s, q.expires_at_unix_s + 86400)) return invalid();
  return { expiry: q.expires_at_unix_s, claimBy: direct ? (q.claim_by_unix_s as number) : undefined };
}
export function checkedSignatureHeader(base64: string, o: Order, signed: boolean) {
  if (base64.length > 65536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || btoa(atob(base64)) !== base64)
    return invalid();
  const data = record(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)))),
  );
  const terms = record(
    signed ? data?.accepted : Array.isArray(data?.accepts) && data.accepts.length === 1 ? data.accepts[0] : null,
  );
  const extra = record(terms?.extra);
  if (
    data?.x402Version !== 2 ||
    record(data.resource)?.url !== abs(orderPath(o.id, "payment")) ||
    !terms ||
    Object.keys(terms).some(
      (k) => !["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds", "extra"].includes(k),
    ) ||
    terms.scheme !== "exact" ||
    terms.network !== "hedera:mainnet" ||
    terms.asset !== "0.0.0" ||
    terms.amount !== o.offer.amount ||
    terms.payTo !== o.offer.recipient ||
    extra?.feePayer !== o.offer.feePayer ||
    extra.orderId !== o.id ||
    Object.keys(extra).some((k) => !["feePayer", "orderId", "assetTransferMethod"].includes(k)) ||
    !whole(terms.maxTimeoutSeconds, 1, 120) ||
    (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== "cryptoTransfer") ||
    (signed && typeof record(data.payload)?.transaction !== "string")
  )
    return invalid();
}
export async function readResult(o: Order, value: unknown) {
  const data = record(value),
    result = record(data?.result),
    receipt = record(data?.receipt);
  if (
    !data ||
    data.order_id !== o.id ||
    data.network !== "hedera:mainnet" ||
    !result ||
    result.order_id !== o.id ||
    result.model !== o.offer.model ||
    result.version !== 2 ||
    result.service_id !== "text-inference" ||
    typeof result.output_text !== "string" ||
    !result.output_text.trim() ||
    !receipt ||
    receipt.network !== "hedera:mainnet" ||
    receipt.asset !== "0.0.0" ||
    receipt.order_id !== o.id ||
    receipt.status !== "settled" ||
    receipt.recipient !== o.offer.recipient ||
    receipt.amount_atomic !== o.offer.amount ||
    typeof receipt.transaction_id !== "string" ||
    txPattern.exec(receipt.transaction_id)?.[1] !== (o.offer.channel === "x402" ? o.offer.feePayer : o.buyer) ||
    (receipt.payment_channel ?? "x402") !== o.offer.channel ||
    (o.claimTx && receipt.transaction_id !== o.claimTx)
  )
    return invalid();
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(result.output_text));
  const hash = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
  if (hash !== result.output_sha256) return invalid();
  return { text: result.output_text, hash, transaction: receipt.transaction_id };
}
