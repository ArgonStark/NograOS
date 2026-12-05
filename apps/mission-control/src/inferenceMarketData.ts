import resultSchema from "../../../contracts/text-inference-result-v2.schema.json";
import benchmark from "../../../workers/local/benchmarks/text-inference-acer.json";
import rhizoSnapshot from "./inference-rhizo-snapshot.json";
import { cliExample, contractPath, inferencePilotLimits, publicInferenceQuote, type Service } from "./marketCatalog";

export const MAX_COMPLETION_TOKENS = resultSchema.properties.usage.properties.completion_tokens.maximum;
export const LOCAL_BENCHMARK = {
  date: benchmark.date,
  modelId: benchmark.result.model_id,
  elapsedMs: benchmark.result.elapsed_ms,
  promptTokens: benchmark.result.usage.prompt_tokens,
  completionTokens: benchmark.result.usage.completion_tokens,
  totalTokens: benchmark.result.usage.total_tokens,
};
export const RHIZO_SOURCE = {
  url: rhizoSnapshot.source,
  observedAt: rhizoSnapshot.observedAt,
  modelGuide: "https://rhizo.reza.dev/models",
  quickstart: "https://rhizo.reza.dev/#quickstart",
};

type ExternalListing = (typeof rhizoSnapshot.models)[number];
export interface LocalListing {
  key: string;
  name: string;
  id: string;
  provider: "NograOS";
  kind: "chat";
  contextTokens: number | null;
  completionTokens: number;
  promptBytes: number | null;
  alias: string | null;
  quote: ReturnType<typeof publicInferenceQuote>;
  quoteLimits: ReturnType<typeof inferencePilotLimits>;
  sample: string | undefined;
  command: string | undefined;
}

export type MarketListing = LocalListing | (ExternalListing & { key: string; provider: "Rhizo" });

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const aliasPattern = /^[A-Za-z0-9_-]{1,64}$/;

export function describeLocal(service: Service): LocalListing {
  const { limits } = service.input;
  const spec = record(limits);
  const quote = publicInferenceQuote(service);
  const quoteLimits = quote ? inferencePilotLimits(service) : undefined;
  const model = typeof service.output.model_id === "string" && service.output.model_id.length <= 160
    ? service.output.model_id : service.id;
  return {
    key: "nogra-local", provider: "NograOS", kind: "chat",
    name: model === LOCAL_BENCHMARK.modelId ? "Qwen3.5 2B" : model,
    id: model,
    alias: typeof service.input.model === "string" && aliasPattern.test(service.input.model) ? service.input.model : null,
    contextTokens: positiveInteger(spec?.context_tokens) ? spec.context_tokens : null,
    promptBytes: positiveInteger(spec?.max_prompt_bytes) ? spec.max_prompt_bytes : null,
    completionTokens: MAX_COMPLETION_TOKENS,
    quote,
    quoteLimits,
    sample: contractPath(service.sample_input),
    command: cliExample(service),
  };
}

export const EXTERNAL_LISTINGS: MarketListing[] = rhizoSnapshot.models.map(model => ({
  ...model, key: "rhizo:" + model.id, provider: "Rhizo",
}));

export async function boundedJson(response: Response, maxBytes = 256 * 1024): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error("The runtime did not return JSON.");
  const stream = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  let finished = false;
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("The response exceeded the size limit.");
      text += decoder.decode(value, { stream: true });
    }
    finished = true;
    return JSON.parse(text + decoder.decode());
  } finally {
    if (!finished) void stream.cancel().catch(() => undefined);
    stream.releaseLock();
  }
}
