import { lazy, Suspense, useEffect } from "react";
import { App } from "./App";
import { Market } from "./Market";
import { isValidOrderId } from "./runtime";

const ProductHome = lazy(() => import("./ProductHome"));
const DesktopDemo = lazy(() => import("./DesktopDemo"));
const Identity = lazy(() => import("./Identity"));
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
    : view === "market" ? "Market" : "";
  useEffect(() => { document.title = title ? title + " · NograOS" : "NograOS — The autonomous operating system for the agentic era"; }, [title]);
  if (isOrder || view === "mission") return <App />;
  if (view === "desktop") return <Suspense fallback={<p role="status">Opening the desktop…</p>}><DesktopDemo /></Suspense>;
  if (params.get("view") === "identity") return <Suspense fallback={<p role="status">Loading identity…</p>}><Identity /></Suspense>;
  if (params.get("view") === "wallet") return <Suspense fallback={<p role="status">Loading wallet…</p>}><Wallet /></Suspense>;
  if (view === "market") return <Market />;
  return <Suspense fallback={<p role="status">Loading NograOS…</p>}><ProductHome /></Suspense>;
}
