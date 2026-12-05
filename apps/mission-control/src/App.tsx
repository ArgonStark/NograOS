import { useCallback, useEffect, useRef, useState } from "react";
import { Brand } from "./components/Brand";
import { MissionView } from "./components/MissionView";
import { ResultPanel, type ResultState } from "./components/ResultPanel";
import { RuntimeForm } from "./components/RuntimeForm";
import { SamplePicker } from "./components/SamplePicker";
import { DEMO_SAMPLES } from "./demo";
import { fetchResult } from "./result";
import { fetchSnapshot, isValidOrderId, type RuntimeError } from "./runtime";
import { parseSnapshotText } from "./snapshot";
import type { Snapshot, Source } from "./types";
import "./MissionControl.css";

interface RuntimeView {
  kind: "runtime";
  orderId: string;
  /** Latest valid snapshot of THIS order, if one was ever received. */
  last: { snapshot: Snapshot; receivedAtMs: number } | null;
  pending: boolean;
  /** True from the first failed refresh until a refresh succeeds. */
  stale: boolean;
  error: RuntimeError | null;
  /** The delivered result of THIS order. Starts only when the owner clicks. */
  result: ResultState;
}

type View =
  | { kind: "mission"; source: Source; snapshot: Snapshot; sampleId: string | null }
  | { kind: "error"; fileName: string; errors: string[] }
  | RuntimeView;

function readText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file, "utf-8");
  });
}

function demoView(id: string): View {
  const s = DEMO_SAMPLES.find((d) => d.id === id) ?? DEMO_SAMPLES[0];
  return { kind: "mission", source: { kind: "demo", label: s.title }, snapshot: s.snapshot, sampleId: s.id };
}

interface Props {
  /** Reads one order's snapshot from the runtime. Replaced in tests. */
  load?: typeof fetchSnapshot;
  /** Reads one delivered order's result. Replaced in tests. */
  loadResult?: typeof fetchResult;
  now?: () => number;
}

export function App({ load = fetchSnapshot, loadResult = fetchResult, now = Date.now }: Props) {
  // A launcher link such as /?order=<id> opens that runtime order directly.
  const [initialOrder] = useState(() => {
    const id = new URLSearchParams(window.location.search).get("order");
    return id && isValidOrderId(id) ? id : null;
  });
  const [view, setView] = useState<View>(() =>
    initialOrder
      ? { kind: "runtime", orderId: initialOrder, last: null, pending: true, stale: false, error: null, result: { phase: "idle" } }
      : demoView(DEMO_SAMPLES[0].id),
  );
  const fileInput = useRef<HTMLInputElement>(null);
  // Every action that picks what is on screen takes a new ticket. An answer
  // that arrives holding an old ticket is dropped, so a slow reply for an
  // earlier order, sample or file can never replace the current view.
  const ticket = useRef(0);
  const inFlight = useRef<AbortController | null>(null);
  // The result request has its own ticket: it is dropped when the order, the
  // source or the delivered state changes, but a plain Refresh of the same
  // delivered order leaves it alone.
  const resultTicket = useRef(0);
  const resultFlight = useRef<AbortController | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  const cancelResult = useCallback(() => {
    resultFlight.current?.abort();
    resultFlight.current = null;
    resultTicket.current++;
  }, []);

  const nextTicket = useCallback((keepResult = false): number => {
    inFlight.current?.abort();
    inFlight.current = null;
    if (!keepResult) cancelResult();
    return ++ticket.current;
  }, [cancelResult]);

  function showDemo(id: string) {
    nextTicket();
    setView(demoView(id));
  }

  const openRuntime = useCallback((orderId: string) => {
    const cur = viewRef.current;
    const sameOrder = cur.kind === "runtime" && cur.orderId === orderId;
    const mine = nextTicket(sameOrder);
    const controller = new AbortController();
    inFlight.current = controller;
    // Asking for the same order again keeps its last good snapshot. Any other
    // order starts empty, so old data is never shown under the new ID.
    setView((prev) =>
      prev.kind === "runtime" && prev.orderId === orderId
        ? { ...prev, pending: true, error: null }
        : { kind: "runtime", orderId, last: null, pending: true, stale: false, error: null, result: { phase: "idle" } },
    );
    const settle = (change: (v: RuntimeView) => RuntimeView) => {
      if (mine !== ticket.current) return;
      setView((prev) => (prev.kind === "runtime" && prev.orderId === orderId ? change(prev) : prev));
    };
    load(orderId, controller.signal).then(
      (res) => {
        const receivedAtMs = now();
        // Once the order is no longer delivered, a result shown for it is cleared.
        const leftDelivered = res.ok && res.snapshot.status !== "delivered";
        if (leftDelivered && mine === ticket.current) cancelResult();
        settle((v) =>
          res.ok
            ? {
                ...v,
                last: { snapshot: res.snapshot, receivedAtMs },
                pending: false,
                stale: false,
                error: null,
                result: leftDelivered ? { phase: "idle" } : v.result,
              }
            : { ...v, pending: false, stale: v.last !== null, error: res.error },
        );
      },
      () =>
        settle((v) => ({
          ...v,
          pending: false,
          stale: v.last !== null,
          error: { kind: "network", message: "Could not reach the runtime. Check the connection and try again." },
        })),
    );
  }, [load, now, nextTicket, cancelResult]);

  useEffect(() => {
    if (initialOrder) openRuntime(initialOrder);
    return () => { nextTicket(); };
  }, [initialOrder, openRuntime, nextTicket]);

  // Runs only from a click on "Open delivered result", and only for a delivered runtime order.
  function openResult() {
    const cur = viewRef.current;
    if (cur.kind !== "runtime" || cur.last?.snapshot.status !== "delivered") return;
    const orderId = cur.orderId;
    resultFlight.current?.abort();
    const mine = ++resultTicket.current;
    const controller = new AbortController();
    resultFlight.current = controller;
    const show = (result: ResultState) => {
      if (mine !== resultTicket.current) return;
      setView((prev) => (prev.kind === "runtime" && prev.orderId === orderId ? { ...prev, result } : prev));
    };
    show({ phase: "loading" });
    loadResult(orderId, controller.signal).then(
      (res) => show(res.ok ? { phase: "ok", result: res.result } : { phase: "error", error: res.error }),
      () => show({ phase: "error", error: { kind: "network", message: "Could not reach the runtime. Check the connection and try again." } }),
    );
  }

  function closeResult() {
    cancelResult();
    setView((prev) => (prev.kind === "runtime" ? { ...prev, result: { phase: "idle" } } : prev));
  }

  async function openFile(file: File) {
    const mine = nextTicket();
    let text: string;
    try {
      text = await readText(file);
    } catch {
      if (mine === ticket.current) {
        setView({ kind: "error", fileName: file.name, errors: ["The file could not be read."] });
      }
      return;
    }
    if (mine !== ticket.current) return;
    const result = parseSnapshotText(text);
    // A bad file replaces the screen with its error, so the previous mission is
    // never shown under the new file's name.
    setView(
      result.ok
        ? { kind: "mission", source: { kind: "imported", label: file.name }, snapshot: result.snapshot, sampleId: null }
        : { kind: "error", fileName: file.name, errors: result.errors },
    );
  }

  return (
    <div className="mission-console">
      <div className="shell">
        <header className="top">
          <Brand title="Mission Control" />
          <div className="top-actions">
            <a className="market-link" href="?view=market">Market</a>
            <a className="mission-source-link" href="#mission-sources">Change source</a>
            <span className="readonly">Read-only</span>
            <button type="button" className="btn" onClick={() => fileInput.current?.click()}>
              Open snapshot…
            </button>
            <input
              ref={fileInput}
              type="file"
              accept=".json,application/json"
              hidden
              aria-label="Snapshot file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void openFile(file);
              }}
            />
          </div>
        </header>

        <div className="layout">
          <aside id="mission-sources" className="side" aria-label="Mission sources">
            <RuntimeForm onOpen={openRuntime} initialOrder={initialOrder ?? ""} />
            <SamplePicker selectedId={view.kind === "mission" ? view.sampleId : null} onSelect={showDemo} />
          </aside>
          <main id="mission-content" className="mission-workspace">
            {view.kind === "mission" && <MissionView snapshot={view.snapshot} source={view.source} />}
            {view.kind === "error" && (
              <section className="card error" role="alert" aria-labelledby="err-h">
                <h2 id="err-h">Could not open {view.fileName}</h2>
                <p>Nothing from this file is shown. The mission that was open before has been cleared.</p>
                <ul className="errors">
                  {view.errors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
                <button type="button" className="btn" onClick={() => showDemo(DEMO_SAMPLES[0].id)}>
                  Back to demo samples
                </button>
              </section>
            )}
            {view.kind === "runtime" && (
              <RuntimePanel
                view={view}
                onRefresh={() => openRuntime(view.orderId)}
                onOpenResult={openResult}
                onCloseResult={closeResult}
              />
            )}
          </main>
        </div>
      </div>
    </div>
  );
}

interface PanelProps {
  view: RuntimeView;
  onRefresh: () => void;
  onOpenResult: () => void;
  onCloseResult: () => void;
}

function RuntimePanel({ view, onRefresh, onOpenResult, onCloseResult }: PanelProps) {
  const { orderId, last, pending, stale, error, result } = view;
  return (
    <div className="runtime">
      <div className="runtime-bar">
        <p className="runtime-title">
          Runtime order <code>{orderId}</code>
        </p>
        <p className="muted" role="status">
          {pending ? (last ? "Refreshing…" : "Waiting for the runtime…") : ""}
        </p>
        <button type="button" className="btn btn-quiet" onClick={onRefresh} disabled={pending}>
          Refresh
        </button>
      </div>

      {error && (
        <section className="card error" role="alert" aria-labelledby="rt-err-h">
          <h2 id="rt-err-h">{last ? "Could not refresh. Showing the last data received." : "Could not load this order."}</h2>
          <p>{error.message}</p>
          {error.kind === "invalid_snapshot" && (
            <ul className="errors">
              {error.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          )}
          <button type="button" className="btn" onClick={onRefresh}>
            Retry
          </button>
        </section>
      )}

      {last && (
        <MissionView
          snapshot={last.snapshot}
          source={{ kind: "runtime", label: orderId, receivedAtMs: last.receivedAtMs, stale }}
          onOpenResult={last.snapshot.status === "delivered" ? onOpenResult : undefined}
          openingResult={result.phase === "loading"}
          afterDelivery={
            last.snapshot.status === "delivered" ? (
              <ResultPanel state={result} orderId={orderId} onRetry={onOpenResult} onClose={onCloseResult} />
            ) : null
          }
        />
      )}
    </div>
  );
}
