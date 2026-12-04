import { App } from "./App";
import { Market } from "./Market";
import { isValidOrderId } from "./runtime";

export function MissionControlRouter() {
  const params = new URLSearchParams(window.location.search);
  const order = params.get("order");
  if (order && isValidOrderId(order)) return <App />;
  return params.get("view") === "market" ? <Market /> : <App />;
}
