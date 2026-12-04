import { lazy, Suspense } from "react";
import { App } from "./App";
import { Market } from "./Market";
import { isValidOrderId } from "./runtime";

const Identity = lazy(() => import("./Identity"));
const Wallet = lazy(() => import("./Wallet"));

export function MissionControlRouter() {
  const params = new URLSearchParams(window.location.search);
  const order = params.get("order");
  if (order && isValidOrderId(order)) return <App />;
  if (params.get("view") === "identity") return <Suspense fallback={<p role="status">Loading identity…</p>}><Identity /></Suspense>;
  if (params.get("view") === "wallet") return <Suspense fallback={<p role="status">Loading wallet…</p>}><Wallet /></Suspense>;
  return params.get("view") === "market" ? <Market /> : <App />;
}
