import { useEffect, useState } from "react";
import { boundedJson, record } from "./inferenceMarketData";
import { AGENT_CARD, PROPOSED_RECORDS } from "./ensIdentity";

export default function EnsAgentCard({ endpoint, directory = false }: { endpoint: string; directory?: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ name: string; version: string } | "failed" | null>(null);
  useEffect(() => {
    if (!attempt || endpoint !== PROPOSED_RECORDS["agent-endpoint[a2a]"]) return;
    let active = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    async function readCard() {
      const response = await fetch(AGENT_CARD, { signal: controller.signal, credentials: "omit", redirect: "error",
        referrerPolicy: "no-referrer", cache: "no-store", headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error("Card unavailable");
      const card = record(await boundedJson(response, 64 * 1024));
      if (typeof card?.name !== "string" || !card.name.trim() || card.name.length > 160 ||
          typeof card.version !== "string" || card.version.length > 64 || !Array.isArray(card.supportedInterfaces) ||
          !card.supportedInterfaces.some(item => record(item)?.url === endpoint && record(item)?.protocolBinding === "JSONRPC")) {
        throw new Error("Endpoint is not listed on the card");
      }
      if (active) setResult({ name: card.name, version: card.version });
    }
    void readCard().catch(() => { if (active) setResult("failed"); }).finally(() => window.clearTimeout(timeout));
    return () => { active = false; controller.abort(); window.clearTimeout(timeout); };
  }, [attempt, endpoint]);
  if (endpoint !== PROPOSED_RECORDS["agent-endpoint[a2a]"]) return <p>This endpoint is displayed as text. The demo can follow the NograOS directory endpoint.</p>;
  return <div>
    <button type="button" className="btn" disabled={attempt > 0 && !result} onClick={() => { setResult(null); setAttempt(n => n + 1); }}>
      {attempt && !result ? "Reading Agent Card…" : directory ? "Check the live directory card" : "Follow endpoint to Agent Card"}
    </button>
    {result === "failed" && <p role="alert">Could not verify this endpoint on the public Agent Card.</p>}
    {result && result !== "failed" && <p role="status"><a href={AGENT_CARD}>{result.name}</a> · v{result.version}
      <br />{directory ? "The public card lists the directory’s JSON-RPC interface." : "The card lists the on-chain endpoint as a JSON-RPC interface."}
      <br /><code>{endpoint}</code></p>}
  </div>;
}
