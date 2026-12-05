import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";

const source = "https://api.rhizo.reza.dev/v1/models";
const destination = new URL("../src/inference-rhizo-snapshot.json", import.meta.url);
const maxBytes = 256 * 1024;
const dollars = value => typeof value === "string" && /^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(value) ? value : null;
const limit = value => Number.isSafeInteger(value) && value > 0 && value <= 10_000_000 ? value : null;
const identifiers = (value, allowed) => Array.isArray(value) ? allowed.filter(item => value.includes(item)) : [];

async function readCatalog() {
  const response = await fetch(source, {
    method: "GET", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000),
    redirect: "error", cache: "no-store", credentials: "omit",
  });
  if (!response.ok || response.url !== source || !response.body) throw new Error("Rhizo catalog unavailable.");
  const buffers = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("Rhizo catalog exceeds the size limit.");
    buffers.push(chunk);
  }
  return Buffer.concat(buffers);
}

function price(model, offer) {
  switch (offer.kind) {
    case "chat":
      return { usd: dollars(offer.request_by_network?.mainnet), unit: "request" };
    case "image":
      return { usd: dollars(offer.price_by_size?.[offer.default_size]), unit: "image",
        size: typeof offer.default_size === "string" && /^\d{1,5}x\d{1,5}$/.test(offer.default_size) ? offer.default_size : null };
    case "speech":
      return { usd: dollars(model.pricing?.per_1k_chars), unit: "1,000 characters" };
  }
}

function parseCatalog(bytes) {
  const catalog = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (catalog.object !== "list" || !Array.isArray(catalog.data) || !catalog.data.length ||
      catalog.data.length > 500) throw new Error("Invalid Rhizo model catalog.");
  const seen = new Set();
  return catalog.data.map(model => {
    const offer = model?.rhizo;
    if (model?.object !== "model" || typeof model.id !== "string" || !/^[a-z0-9._/-]{1,140}$/i.test(model.id) ||
        typeof model.name !== "string" || !model.name.trim() || model.name.length > 140 || seen.has(model.id) ||
        !["chat", "image", "speech"].includes(offer?.kind)) throw new Error("Invalid Rhizo model entry.");
    seen.add(model.id);
    const networks = identifiers(offer.networks, ["mainnet", "testnet"]);
    return {
      id: model.id, name: model.name, kind: offer.kind, networks,
      assets: identifiers(offer.payment_assets, ["HBAR", "USDC"]),
      contextTokens: limit(model.context_length), completionTokens: limit(model.top_provider?.max_completion_tokens),
      inputChars: limit(offer.max_input_chars),
      input: identifiers(model.architecture?.input_modalities, ["text", "image", "audio", "video"]),
      output: identifiers(model.architecture?.output_modalities, ["text", "image", "audio", "video"]),
      price: networks.includes("mainnet") ? price(model, offer) : null,
    };
  });
}

try {
  const raw = await readCatalog();
  const models = parseCatalog(raw);
  const snapshot = {
    version: 1, source, observedAt: new Date().toISOString(),
    sourceSha256: createHash("sha256").update(raw).digest("hex"), models,
  };
  await writeFile(destination, JSON.stringify(snapshot, null, 2) + "\n");
  console.log(`Saved ${models.length} advertised models at ${snapshot.observedAt}.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Rhizo catalog read failed.");
  process.exitCode = 1;
}
