import { useEffect, useState } from "react";
import { Brand } from "./components/Brand";
import { formatAmount } from "./format";
import { readWalletBalance, walletConfig, type BalanceRead, type WalletConfig } from "./walletBalance";
import "./market.css";

function AccountBalance({account}: {account: string}) {
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<BalanceRead | null>(null);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    readWalletBalance({kind: "configured", account}, controller.signal).then(result => {
      if (active) setRead(result);
    }).finally(() => window.clearTimeout(timeout));
    return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
  }, [account, attempt]);

  return <section className="card market-card" aria-labelledby="wallet-account">
    <h2 id="wallet-account">Owner account</h2>
    <div className="market-links"><code>{account}</code><a href={`https://hashscan.io/mainnet/account/${account}`}>View on HashScan</a></div>
    {read === null && <p role="status">Reading balance…</p>}
    {read?.kind === "not-found" && <p role="alert">Account not found on Hedera mainnet.</p>}
    {read?.kind === "unavailable" && <p role="alert">Unable to reach the mainnet Mirror Node. Try again later.</p>}
    {read?.kind === "invalid-response" && <p role="alert">The Mirror Node did not return a valid balance for this account.</p>}
    {read?.kind === "ready" && <dl className="market-facts">
      <dt>Balance</dt><dd>{formatAmount("0.0.0", read.tinybar)}</dd>
      {read.balanceAt && <><dt>Mirror timestamp</dt><dd><time dateTime={read.balanceAt}>{read.balanceAt}</time></dd></>}
      <dt>Observed at</dt><dd><time dateTime={read.observedAt}>{read.observedAt}</time></dd>
    </dl>}
    <div><button type="button" className="btn" disabled={!read} onClick={() => {
      setRead(null); setAttempt(n => n + 1);
    }}>Refresh balance</button></div>
  </section>;
}

const deployment = walletConfig(import.meta.env.VITE_WALLET_ACCOUNT_ID, import.meta.env.VITE_WALLET_NETWORK);

export default function Wallet({ config = deployment }: { config?: WalletConfig }) {
  return <div className="shell">
    <header className="top">
      <Brand eyebrow="Hedera mainnet" title="Wallet" />
      <nav className="market-links" aria-label="Wallet navigation"><a href="?view=market">Market</a><a href="?view=mission">Mission Control</a></nav>
    </header>
    <main>{config.kind === "configured" ? <AccountBalance key={config.account} account={config.account} /> :
      <section className="card market-card">
        {config.kind === "unconfigured" && <><h2>Wallet unconfigured</h2><p>No owner account has been published for this deployment.</p></>}
        {config.kind === "wrong-network" && <p role="alert">Wrong network. This wallet view requires a Hedera mainnet account.</p>}
        {config.kind === "invalid-config" && <p role="alert">Invalid wallet configuration. Check the public numeric account ID and mainnet network setting.</p>}
      </section>}
    </main>
  </div>;
}
