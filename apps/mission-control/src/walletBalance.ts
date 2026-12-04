import { parseTree, type Node, type ParseError } from "jsonc-parser";

const MAINNET = "https://mainnet-public.mirrornode.hedera.com";
const MAX_INT64 = 9_223_372_036_854_775_807n;

export type WalletConfig =
  | { kind: "unconfigured" | "invalid-config" | "wrong-network" }
  | { kind: "configured"; account: string };

export function walletConfig(account?: string, network?: string): WalletConfig {
  if (network && network !== "hedera:mainnet") return { kind: "wrong-network" };
  if (!account) return { kind: "unconfigured" };
  if (!network || !/^(?:0|[1-9][0-9]{0,18})\.(?:0|[1-9][0-9]{0,18})\.[1-9][0-9]{0,18}$/.test(account)
      || account.trim() !== account || account.split(".").some(part => BigInt(part) > MAX_INT64)) {
    return { kind: "invalid-config" };
  }
  return { kind: "configured", account };
}

export type BalanceRead =
  | { kind: "ready"; tinybar: string; observedAt: string; balanceAt?: string }
  | { kind: "not-found" | "unavailable" | "invalid-response" };

function field(object: Node | undefined, key: string): Node | undefined {
  const matches = object?.type === "object" && object.children?.filter(p => p.children?.[0].value === key);
  return matches && matches.length === 1 ? matches[0].children?.[1] : undefined;
}

export async function readWalletBalance(config: Extract<WalletConfig, { kind: "configured" }>, signal: AbortSignal,
                                        fetcher = fetch): Promise<BalanceRead> {
  const url = `${MAINNET}/api/v1/accounts/${config.account}?transactions=false`;
  let text: string;
  try {
    const response = await fetcher(url, { method: "GET", signal, redirect: "error", credentials: "omit",
      cache: "no-store", referrerPolicy: "no-referrer", headers: { Accept: "application/json" } });
    if (response.redirected || (response.url && response.url !== url)) return { kind: "invalid-response" };
    if (response.status === 404) return { kind: "not-found" };
    if (response.status !== 200) return { kind: "unavailable" };
    text = await response.text();
  } catch {
    return { kind: "unavailable" };
  }
  // Read the original int64 token. JSON.parse would round some valid balances before formatting.
  const errors: ParseError[] = [];
  let root: Node | undefined;
  try {
    root = parseTree(text, errors, { disallowComments: true });
  } catch {
    return { kind: "invalid-response" };
  }
  const balance = field(root, "balance");
  const amount = field(balance, "balance");
  if (errors.length || field(root, "account")?.value !== config.account || field(root, "deleted")?.value !== false
      || amount?.type !== "number") return { kind: "invalid-response" };
  const tinybar = text.slice(amount.offset, amount.offset + amount.length);
  if (!/^(0|[1-9][0-9]{0,18})$/.test(tinybar) || BigInt(tinybar) > MAX_INT64) return { kind: "invalid-response" };
  const timestamp = field(balance, "timestamp");
  if (!timestamp) return { kind: "invalid-response" };
  let balanceAt: string | undefined;
  if (timestamp.type !== "null") {
    const parts = timestamp.type === "string" && /^(\d{1,10})(?:\.(\d{1,9}))?$/.exec(timestamp.value);
    if (!parts) return { kind: "invalid-response" };
    const [, seconds, fraction = ""] = parts;
    balanceAt = new Date(Number(seconds) * 1000).toISOString().slice(0, 19) + "." + fraction.padEnd(9, "0") + "Z";
  }
  return { kind: "ready", tinybar, observedAt: new Date().toISOString(), balanceAt };
}
