import { positiveInteger, record } from "./inferenceMarketData";

export const HOSTED_CATALOG = "/market/hosted-models.json";
export const hostedHaiku = "anthropic/claude-haiku-4.5";
export interface HostedListing {
  hosted: true; key: string; id: string; name: string; kind: string; provider: "NograOS";
  contextTokens: number | null; inputPrice: string | null; outputPrice: string | null; observedAt: string;
}
function price(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length <= 70 && /^(0|[1-9]\d*)(\.\d+)?$/.test(value));
}
export function readHostedModels(value: unknown): HostedListing[] {
  const doc = record(value);
  if (!doc || doc.version !== 1 || typeof doc.observed_at !== "string" || !Number.isFinite(Date.parse(doc.observed_at))
    || !Array.isArray(doc.models) || doc.models.length > 5000) throw new Error("Unavailable hosted model catalog");
  const observedAt = doc.observed_at;
  const seen = new Set<string>();
  return doc.models.map(raw => {
    const row = record(raw);
    if (!row || typeof row.id !== "string" || !/^[a-zA-Z0-9~][a-zA-Z0-9_./:+~-]{0,199}$/.test(row.id)
      || seen.has(row.id) || typeof row.name !== "string" || !row.name.trim() || row.name.length > 200
      || typeof row.kind !== "string" || !["chat", "speech", "image", "video"].includes(row.kind)
      || (row.context !== null && !positiveInteger(row.context)) || !price(row.input_usd_million) || !price(row.output_usd_million)) {
      throw new Error("Invalid hosted model metadata");
    }
    seen.add(row.id);
    return { hosted: true, key: "hosted:" + row.id, id: row.id, name: row.name, kind: row.kind, provider: "NograOS",
      contextTokens: row.context, inputPrice: row.input_usd_million, outputPrice: row.output_usd_million, observedAt };
  });
}
export const supplierRate = (value: string | null) => value === null ? "No fixed rate" : `$${value} / 1M tokens`;
