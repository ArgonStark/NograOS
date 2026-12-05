import { useEffect, useRef, useState } from "react";
import { boundedJson, positiveInteger, record } from "./inferenceMarketData";

const POLL_INTERVAL_MS = 8000;
const REQUEST_TIMEOUT_MS = 3000;
const MAX_FRESHNESS_SECS = 15;
const DEFAULT_RETRY_MS = 60000;

type WorkerHeartbeat =
  | { state: "unknown" }
  | { state: "unavailable" }
  | { state: "rate_limited" }
  | { state: "recent"; validUntil: number };

const UNKNOWN: WorkerHeartbeat = { state: "unknown" };

/** Validates public availability evidence. Anything unexpected yields "unknown". */
export function readAvailability(value: unknown, alias: string, nowSecs: number): WorkerHeartbeat {
  const body = record(value);
  const worker = record(body?.worker);
  if (!body || !worker) return UNKNOWN;
  if (body.version !== 1 || body.service_id !== "text-inference" || body.model !== alias
    || body.mode !== "quote-only" || body.purchase_enabled !== false) return UNKNOWN;
  if (worker.state === "unavailable") return { state: "unavailable" };
  if (worker.state !== "recent") return UNKNOWN;
  const until = worker.valid_until_unix_s;
  if (!positiveInteger(until) || until <= nowSecs || until > nowSecs + MAX_FRESHNESS_SECS) return UNKNOWN;
  return { state: "recent", validUntil: until };
}

/**
 * Polls the advisory heartbeat while `alias` is set. Polls never overlap, each request has its own
 * timeout, and a positive result is cleared at its expiry regardless of later refresh outcomes.
 */
export function useWorkerHeartbeat(alias: string | null) {
  const [observation, setObservation] = useState<{ alias: string; heartbeat: WorkerHeartbeat } | null>(null);
  const [checking, setChecking] = useState(false);
  const refresh = useRef<() => void>(() => undefined);

  useEffect(() => {
    setObservation(null);
    setChecking(false);
    if (!alias) return;
    const expected = alias;
    let stopped = false;
    let controller: AbortController | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    let lastStarted = 0;
    let retryAt = 0;

    function apply(next: WorkerHeartbeat) {
      clearTimeout(expiryTimer);
      setObservation({ alias: expected, heartbeat: next });
      if (next.state === "recent") {
        expiryTimer = setTimeout(() => setObservation(null), Math.max(0, next.validUntil * 1000 - Date.now()));
      }
    }

    async function check() {
      if (stopped || controller || Date.now() < retryAt) return;
      clearTimeout(pollTimer);
      const started = Date.now();
      lastStarted = started;
      setChecking(true);
      controller = new AbortController();
      const current = controller;
      requestTimer = setTimeout(() => current.abort(), REQUEST_TIMEOUT_MS);
      let next: WorkerHeartbeat = UNKNOWN;
      try {
        const response = await fetch("/api/inference/availability", { method: "GET", signal: current.signal, mode: "same-origin",
          credentials: "omit", cache: "no-store", redirect: "error" });
        if (response.status === 429) {
          const retryAfter = Number(response.headers.get("Retry-After"));
          const cooldown = Number.isSafeInteger(retryAfter) && retryAfter > 0 && retryAfter <= 3600
            ? retryAfter * 1000 : DEFAULT_RETRY_MS;
          retryAt = Date.now() + cooldown;
          next = { state: "rate_limited" };
        } else {
          next = readAvailability(await boundedJson(response, 512), expected, Math.floor(Date.now() / 1000));
        }
      } catch {
        next = UNKNOWN;
      } finally {
        clearTimeout(requestTimer);
      }
      controller = null;
      if (stopped) return;
      setChecking(false);
      apply(current.signal.aborted ? UNKNOWN : next);
      pollTimer = setTimeout(() => void check(), Math.max(0, Math.max(retryAt, started + POLL_INTERVAL_MS) - Date.now()));
    }

    refresh.current = () => {
      if (Date.now() - lastStarted >= 1000) void check();
    };
    void check();
    return () => {
      refresh.current = () => undefined;
      stopped = true;
      clearTimeout(pollTimer);
      clearTimeout(expiryTimer);
      clearTimeout(requestTimer);
      controller?.abort();
    };
  }, [alias]);

  const heartbeat = observation?.alias === alias ? observation?.heartbeat ?? UNKNOWN : UNKNOWN;
  return { heartbeat, checking, refresh: () => refresh.current() };
}
