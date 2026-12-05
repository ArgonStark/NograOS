import pilotPolicy from "../../../contracts/text-inference-pilot.json" with { type: "json" };

export const CATALOG = "/contracts/services.json";

const inferenceQuoteProfile = {
  mode: "quote-only",
  order_version: 2,
  method: "POST",
  url: "https://nograos.com/api/quotes",
  authorization: "per-order-bearer",
  bearer_encoding: "32 random bytes as 64 lowercase hex characters",
  sample_order: "examples/text-inference-quote.json",
  instructions: "order-v1.md#text-inference-quotes",
} as const;

interface PublicQuote {
  mode: "quote-only";
  method: "POST";
  url: string;
  authorization: "per-order-bearer";
  bearer_encoding: string;
  instructions: string;
  unsigned_challenge: {
    method: "POST";
    url_template: string;
    requires_available_capacity: true;
    accepts_payment_signatures: false;
  };
}

export interface Service {
  id: string;
  description: string;
  status: string;
  local_requirements: string[];
  purchase_enabled: boolean;
  public_invoke_enabled: boolean;
  public_quote?: PublicQuote;
  public_quote_v2?: unknown;
  inference_quote_limits?: unknown;
  sample_input: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Links published by this catalog are relative paths under /contracts/.
export function contractPath(ref: unknown): string | undefined {
  if (typeof ref !== "string" || !/^[\w-]+(?:\/[\w-]+)*\.[\w]+(?:#[\w/-]+)?$/.test(ref)) return;
  return "/contracts/" + ref;
}

function isPublicQuote(value: unknown): value is PublicQuote {
  if (!object(value) || !object(value.unsigned_challenge)) return false;
  const challenge = value.unsigned_challenge;
  return value.mode === "quote-only" && value.method === "POST"
    && value.authorization === "per-order-bearer" && typeof value.bearer_encoding === "string"
    && value.url === "https://nograos.com/api/quotes" && Boolean(contractPath(value.instructions))
    && challenge.method === "POST" && challenge.requires_available_capacity === true
    && challenge.accepts_payment_signatures === false
    && challenge.url_template === "https://nograos.com/api/orders/{order_id}/payment";
}

function isService(value: unknown): value is Service {
  return object(value) && typeof value.id === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id)
    && typeof value.description === "string" && typeof value.status === "string"
    && typeof value.purchase_enabled === "boolean" && typeof value.public_invoke_enabled === "boolean"
    && Array.isArray(value.local_requirements) && value.local_requirements.every(item => typeof item === "string")
    && typeof value.sample_input === "string" && Boolean(contractPath(value.sample_input))
    && (value.public_quote === undefined || (value.id === "evidence-extraction" && value.purchase_enabled === false
      && value.public_invoke_enabled === false && isPublicQuote(value.public_quote)))
    && object(value.input) && object(value.output);
}

export function readServices(value: unknown): Service[] {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.services)
      || !value.services.every(isService) || new Set(value.services.map(s => s.id)).size !== value.services.length) {
    throw new Error("Invalid service catalog");
  }
  return value.services;
}

export function publicInferenceQuote(service: Service) {
  const quote = service.public_quote_v2;
  if (service.id !== "text-inference" || service.status !== "local" || service.purchase_enabled
    || service.public_invoke_enabled || !object(quote)
    || (service.inference_quote_limits !== undefined && !inferencePilotLimits(service))) return;

  const expected = Object.entries(inferenceQuoteProfile);
  if (Object.keys(quote).length === expected.length && expected.every(([key, value]) => quote[key] === value)) {
    return inferenceQuoteProfile;
  }
}

export function inferencePilotLimits(service: Service) {
  const limits = service.inference_quote_limits;
  if (service.id !== "text-inference" || !object(limits) || service.input.model !== pilotPolicy.model) return;
  const expected = Object.entries(pilotPolicy);
  if (Object.keys(limits).length === expected.length && expected.every(([key, value]) => limits[key] === value)) {
    return pilotPolicy;
  }
}

export function cliExample(service: Service): string | undefined {
  const invoke = "python3 -m workers.local.services invoke " + service.id;
  if (service.id === "text-inference") return invoke + " < contracts/" + service.sample_input;
  if (service.id === "csv-to-records") return invoke + " contracts/" + service.sample_input;
  if (service.id === "evidence-extraction") return invoke + " ./orders.sqlite3 sample-001 --model MODEL_ALIAS";
}
