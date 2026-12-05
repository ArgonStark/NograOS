import { lazy, Suspense, useEffect } from "react";
import { App } from "./App";
import { Market } from "./Market";
import { SiteHeader } from "./components/SiteHeader";
import { isValidOrderId } from "./runtime";

const ProductHome = lazy(() => import("./ProductHome"));
const ProductDocs = lazy(() => import("./ProductDocs"));
const DesktopDemo = lazy(() => import("./DesktopDemo"));
const Identity = lazy(() => import("./Identity"));
const InferenceMarket = lazy(async () => ({ default: (await import("./InferenceMarket")).InferenceMarket }));
const Wallet = lazy(() => import("./Wallet"));

export function MissionControlRouter() {
  const params = new URLSearchParams(window.location.search);
  const order = params.get("order");
  const view = params.get("view");
  const isOrder = !!order && isValidOrderId(order);
  const title = isOrder || view === "mission" ? "Mission Control"
    : view === "desktop" ? "Desktop demo"
    : view === "identity" ? "Agent identity"
    : view === "wallet" ? "Wallet"
    : view === "inference" ? "Inference Market"
    : view === "market" ? "Marketplace"
    : view === "docs" ? "Documentation" : "";
  useEffect(() => { document.title = title ? title + " · NograOS" : "NograOS — The autonomous operating system for the agentic era"; }, [title]);
  if (isOrder || view === "mission") return <div className="os-site"><SiteHeader /><App /></div>;
  if (view === "desktop") return <Suspense fallback={<p role="status">Opening the desktop…</p>}><DesktopDemo /></Suspense>;
  if (view === "identity") return <div className="os-site"><SiteHeader /><Suspense fallback={<p role="status">Loading identity…</p>}><Identity /></Suspense></div>;
  if (view === "wallet") return <div className="os-site"><SiteHeader /><Suspense fallback={<p role="status">Loading wallet…</p>}><Wallet /></Suspense></div>;
  if (view === "inference") return <div className="os-site"><SiteHeader /><Suspense fallback={<p role="status">Loading inference models…</p>}><InferenceMarket /></Suspense></div>;
  if (view === "market") return <div className="os-site"><SiteHeader current="market" /><Market /></div>;
  if (view === "docs") return <div className="os-site"><SiteHeader current="docs" /><Suspense fallback={<p role="status">Loading documentation…</p>}><ProductDocs /></Suspense></div>;
  return <Suspense fallback={<p role="status">Loading NograOS…</p>}><ProductHome /></Suspense>;
}
