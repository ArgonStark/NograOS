import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import order from "../../../contracts/examples/order.json";
import result from "../../../contracts/examples/result.json";
import desktopWallpaper from "../../../os/live/branding/nogra-orbit.jpg?inline";
import { publishedIso, verifiedBoot } from "./releaseStatus";
import NativeDemoRecording, { nativeRecording } from "./NativeDemoRecording";
import RecordedGuest from "./RecordedGuest";
import MarketMission from "./MarketMission";
import "./LiveDesktop.css";
import EconomicTour from "./EconomicTour";
import "./DesktopDemo.css";

type App = "terminal" | "wallet" | "permissions" | "graph";
type IconName = App | "grid" | "close" | "out" | "arrow";
const labels = { terminal: "Agent Terminal", wallet: "Wallet", permissions: "Tool permissions", graph: "Agent Graph" };
const apps = Object.keys(labels) as App[];
const grantableTools = [
  { id: "disk", label: "Disk", detail: "Read available disk space." },
  { id: "summary", label: "Document summary", detail: "Read the sample attachment." },
] as const;

function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, React.ReactNode> = {
    terminal: <><path d="m5 7 5 5-5 5m8 0h6" /></>,
    wallet: <><path d="M4 7V5.5L16 3l2 4M3 7h17v13H3zm17 4h-6v5h6" /><circle cx="16.5" cy="13.5" r=".7" /></>,
    permissions: <><path d="m12 3 7 3v5c0 4-2.5 7.5-7 10-4.5-2.5-7-6-7-10V6z" /><path d="m9 12 2 2 4-4" /></>,
    graph: <><circle cx="6" cy="6" r="2.2" /><circle cx="18" cy="8" r="2.2" /><circle cx="10" cy="18" r="2.2" /><path d="M8 7l8 1M7 8l2.5 8M16.5 10 11.5 16" /></>,
    grid: <>{[5, 14].flatMap(x => [5, 14].map(y => <rect key={x + "-" + y} x={x} y={y} width="5" height="5" rx="1" />))}</>,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    out: <path d="M9 5H5v14h14v-4M13 5h6v6m0-6-9 9" />,
    arrow: <path d="M4 12h15m-6-6 6 6-6 6" />,
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function Terminal({ step, run }: { step: number; run: () => void }) {
  const running = step > 0 && step <= order.documents.length;
  const done = step > order.documents.length;
  return <div className="nd-content nd-terminal">
    <div className="nd-prompt"><span>nogra</span><b> / </b>workspace</div>
    <h1>{order.question}</h1>
    <p className="nd-sub">Find the answer in two sample documents and return its source.</p>
    <div className="nd-files">{order.documents.map(doc => <details key={doc.id}><summary>{doc.id}.txt</summary><p>{doc.text}</p></details>)}</div>
    <button className="nd-run" onClick={run} disabled={running}><Icon name="terminal" />{running ? "Mission running" : done ? "Run again" : "Run sample mission"}</button>
    <div className="nd-output" role="status" aria-live="polite">
      <div className="nd-output-head"><span>Mission output</span><span>{done ? "Complete" : running ? "In progress" : "Ready"}</span></div>
      {step === 0 && <p className="nd-idle"><span>›</span> Awaiting command<span className="nd-cursor" aria-hidden="true" /></p>}
      {running && <p className="nd-idle"><span>›</span> Reading {order.documents[step - 1].id}.txt ({step}/{order.documents.length})</p>}
      {done && <dl className="nd-results">{result.rows.map(row => <div key={row.id}><dt>{row.id}.txt</dt><dd>{row.answer === null ? <><code>null</code> · No supporting evidence</> : <><strong>{row.answer}</strong><q>{row.evidence}</q></>}</dd></div>)}</dl>}
    </div>
    <a className="nd-link" href="?view=mission">Open Mission Control <Icon name="out" /></a>
  </div>;
}

function Wallet() {
  return <div className="nd-content nd-wallet">
    <div className="nd-prompt"><span>nogra</span><b> / </b>wallet</div><h2>Sample wallet</h2>
    <div className="nd-wallet-card"><Icon name="wallet" /><span>Account balance</span><strong>— <small>HBAR</small></strong></div>
    <p className="nd-sub">No account is connected in this demo. The read-only wallet shows a public balance when an owner account is configured.</p>
    <a className="nd-link" href="?view=wallet">Open read-only wallet <Icon name="out" /></a>
  </div>;
}

function ToolPermissions() {
  const [grants, setGrants] = useState({ disk: false, summary: false });
  const selected = grantableTools.filter(tool => grants[tool.id]).map(tool => tool.label);

  return <div className="nd-content nd-permissions">
    <p className="nd-prompt">Browser simulation</p>
    <h2>Choose mission tools</h2>
    <p className="nd-sub">Choose which tools the agent may use to check disk space and summarize an attached document.</p>
    <fieldset className="nd-grants">
      <legend>Allow tools for this sample mission</legend>
      {grantableTools.map(({ id, label, detail }) => <label className="nd-grant" key={id}>
        <input type="checkbox" checked={grants[id]} aria-labelledby={`nd-tool-${id}`} aria-describedby={`nd-detail-${id}`}
          onChange={event => {
            const checked = event.currentTarget.checked;
            setGrants(current => ({ ...current, [id]: checked }));
          }} />
        <span><strong id={`nd-tool-${id}`}>{label}</strong><small id={`nd-detail-${id}`}>{detail}</small></span>
      </label>)}
      <label className="nd-grant">
        <input type="checkbox" disabled aria-labelledby="nd-tool-ram" aria-describedby="nd-detail-ram" />
        <span><strong id="nd-tool-ram">RAM</strong><small id="nd-detail-ram">Blocked for this mission.</small></span>
      </label>
    </fieldset>
    <p className="nd-grant-status" role="status">Selected tools <strong>{selected.join(", ") || "None"}</strong></p>
    <dl className="nd-permission-limits">
      <div><dt>External data transfer</dt><dd>Blocked</dd></div>
      <div><dt>Spend</dt><dd>0 tinybar</dd></div>
    </dl>
  </div>;
}

type Phase = "waiting" | "active" | "done";
const phaseText: Record<Phase, string> = { waiting: "Waiting", active: "Running", done: "Done" };

function AgentGraph({ step, inspect }: { step: number; inspect: (id: App) => void }) {
  const total = order.documents.length;
  const running = step > 0 && step <= total;
  const done = step > total;
  const nodes: { key: string; detail: string; phase: Phase; app: App }[] = [
    { key: "Shell goal", detail: order.question, phase: step ? "done" : "waiting", app: "terminal" },
    { key: "Agent Graph", detail: `Plan: read ${total} documents, cite literal evidence`, phase: step ? "done" : "waiting", app: "graph" },
    { key: "Tool", detail: running ? `Document read · ${order.documents[step - 1].id}.txt` : done ? `Document read · ${total}/${total} files` : "Document read · not started",
      phase: running ? "active" : done ? "done" : "waiting", app: "permissions" },
    { key: "Guard", detail: "External transfer blocked · Spend 0 tinybar", phase: done ? "done" : running ? "active" : "waiting", app: "permissions" },
  ];
  return <div className="nd-content nd-graph">
    <p className="nd-sample">Sample mission · fixture data · browser sandbox only</p>
    <h2>Agent Graph</h2>
    <ol className="nd-nodes" aria-label="Mission graph">
      {nodes.map(node => <li key={node.key} className={"nd-node nd-" + node.phase}>
        <button onClick={() => inspect(node.app)} aria-label={"Inspect " + node.key}>
          <span className="nd-node-head"><strong>{node.key}</strong><em>{phaseText[node.phase]}</em></span>
          <small>{node.detail}</small>
        </button>
      </li>)}
    </ol>
    <section className="nd-card" aria-label="Market quote">
      <h3>Market quote</h3>
      <p>No quote is requested in this sample. Live quotes and identity checks happen only in their real views.</p>
      <div className="nd-card-links">
        <a className="nd-link" href="?view=market">Open Market <Icon name="out" /></a>
        <a className="nd-link" href="?view=identity">Open Identity <Icon name="out" /></a>
      </div>
    </section>
    <section className="nd-card" aria-label="Receipts">
      <h3>Receipts</h3>
      {done ? <ul className="nd-receipts">{result.rows.map(row => <li key={row.id}>
        <code>{row.id}.txt</code><span>{row.answer ?? "null · no evidence"}</span><small>Local sample receipt · not on-chain</small>
      </li>)}</ul> : <p>Receipts appear after the sample mission completes.</p>}
    </section>
  </div>;
}

function Sidebar({ step, open }: { step: number; open: (id: App) => void }) {
  const total = order.documents.length;
  const state = step === 0 ? "Ready" : step > total ? "Complete" : `Step ${step}/${total}`;
  return <aside className="nd-side" aria-label="Mission sidebar">
    <h2>Mission</h2>
    <p className="nd-side-state">Sample mission <b>{state}</b></p>
    <div className="nd-side-list">
      <button onClick={() => open("terminal")}>Shell goal</button>
      <button onClick={() => open("graph")}>Graph & receipts</button>
      <button onClick={() => open("permissions")}>Tool & Guard</button>
      <button onClick={() => open("wallet")}>Read-only wallet</button>
    </div>
    <section className="nd-release" aria-label="Live release">
      <h2>Live release</h2>
      <p><b>{verifiedBoot.candidate}</b> · {verifiedBoot.platform}</p>
      <p className="nd-side-note">{verifiedBoot.summary}</p>
      <a className="nd-link" href={verifiedBoot.report}>Verified boot report <Icon name="out" /></a>
      <a className="nd-link" href={publishedIso.url}>Download {publishedIso.version} ISO <Icon name="out" /></a>
      <p className="nd-side-note"><abbr title={publishedIso.sha256}>SHA-256</abbr> {publishedIso.sha256.slice(0, 12)}…</p>
    </section>
  </aside>;
}

type Point = { x: number; y: number };

export default function DesktopDemo() {
  const [view, setView] = useState<"overview" | "tour" | "walkthrough" | "recording">(new URLSearchParams(location.search).get("mode") === "tour" ? "tour" : "overview");
  const walkthrough = () => setView("walkthrough");
  const recording = nativeRecording ? () => setView("recording") : undefined;
  if (view === "overview") return <main className="live-desktop">
    <header>
      <a href="./" aria-label="NograOS home"><img src="/brand/nogra-mark.svg" width="32" height="32" alt="" />NograOS</a>
      <nav aria-label="Desktop links"><a href="#market-mission">Run a market check</a><a href={publishedIso.url}>Download RC9</a></nav>
    </header>
    <div className="live-heading"><h1>NograOS GNOME desktop</h1><p>Explore Mission Control, the agent graph and a budgeted economic mission in RC9.</p></div>
    <div className="desktop-workspace">
      <div className="live-console"><RecordedGuest /></div>
      <MarketMission />
    </div>
    <footer><button type="button" onClick={() => setView("tour")}>Open guided economic tour</button></footer>
  </main>;
  if (view === "recording" && nativeRecording) {
    return <NativeDemoRecording recording={nativeRecording} openWalkthrough={walkthrough} />;
  }
  if (view === "walkthrough") {
    return <BrowserDesktopDemo openRecording={recording} openTour={() => setView("tour")} />;
  }
  return <EconomicTour openWalkthrough={walkthrough} />;
}

export function BrowserDesktopDemo({ openRecording, openTour }: {
  openRecording?: () => void;
  openTour?: () => void;
}) {
  const [stack, setStack] = useState<App[]>(["terminal"]);
  const [launcher, setLauncher] = useState(false);
  const [step, setStep] = useState(0);
  const [positions, setPositions] = useState<Partial<Record<App, Point>>>({});
  const stage = useRef<HTMLDivElement>(null);
  const frames = useRef<Partial<Record<App, HTMLElement | null>>>({});
  const launcherButton = useRef<HTMLButtonElement>(null);
  const launcherFirst = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<App | "dock" | null>(null);
  const drag = useRef<{ id: App; offset: Point } | null>(null);
  const active = stack[stack.length - 1];
  const front = (id: App) => setStack(prev => prev.at(-1) === id ? prev : [...prev.filter(app => app !== id), id]);
  const open = (id: App) => {
    setLauncher(false);
    focusNext.current = id;
    front(id);
    frames.current[id]?.focus();
  };
  const close = (id: App) => {
    const next = stack.filter(app => app !== id);
    focusNext.current = next.at(-1) ?? "dock";
    setStack(next);
  };
  useLayoutEffect(() => {
    if (launcher) launcherFirst.current?.focus();
    else if (focusNext.current === "dock") launcherButton.current?.focus();
    else if (focusNext.current) frames.current[focusNext.current]?.focus();
    focusNext.current = null;
  }, [stack, launcher]);
  useEffect(() => {
    if (!step || step > order.documents.length) return;
    const timer = window.setTimeout(() => setStep(s => s + 1), 800);
    return () => window.clearTimeout(timer);
  }, [step]);
  useEffect(() => {
    const reset = () => setPositions({});
    window.addEventListener("resize", reset);
    return () => window.removeEventListener("resize", reset);
  }, []);
  const dismissLauncher = () => { focusNext.current = "dock"; setLauncher(false); };
  const keyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    if (launcher) dismissLauncher();
    else if (active) close(active);
  };
  const beginDrag = (event: PointerEvent<HTMLElement>, id: App) => {
    if (event.button !== 0 || (event.target as Element).closest("button") || window.matchMedia("(max-width: 700px)").matches) return;
    const frame = frames.current[id];
    if (!frame) return;
    event.preventDefault();
    frame.focus({ preventScroll: true });
    const rect = frame.getBoundingClientRect();
    drag.current = { id, offset: { x: event.clientX - rect.left, y: event.clientY - rect.top } };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveDrag = (event: PointerEvent<HTMLElement>, id: App) => {
    const frame = frames.current[id];
    if (drag.current?.id !== id || !stage.current || !frame) return;
    const rect = stage.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width - frame.offsetWidth, event.clientX - rect.left - drag.current.offset.x));
    const y = Math.max(0, Math.min(rect.height - frame.offsetHeight, event.clientY - rect.top - drag.current.offset.y));
    setPositions(prev => ({ ...prev, [id]: { x, y } }));
  };
  const content = {
    terminal: <Terminal step={step} run={() => setStep(1)} />,
    wallet: <Wallet />,
    permissions: <ToolPermissions />,
    graph: <AgentGraph step={step} inspect={open} />,
  };
  return <main className="nd-desktop" aria-label="NograOS browser desktop"
    style={{ backgroundImage: `url("${desktopWallpaper}")` }} onKeyDown={keyDown}>
    <header className="nd-panel">
      <div className="nd-brand"><img className="nd-brandmark" src="/brand/nogra-mark.svg" alt="" width={25} height={25} />NograOS</div>
      <span className="nd-tag">Browser demo</span>
      <span className="nd-sys">GNOME · Browser walkthrough</span>
      {openRecording && <button className="nd-recording-back" onClick={openRecording}>View installed GNOME check</button>}
      {openTour && <button className="nd-recording-back" onClick={openTour}>Economic tour</button>}
      <a className="nd-exit" href="./">Exit demo <Icon name="out" /></a>
    </header>
    <div className="nd-body">
    <Sidebar step={step} open={open} />
    <div className="nd-stage" ref={stage}>
      {apps.filter(id => stack.includes(id)).map(id => <section key={id} role="region" tabIndex={-1}
        ref={el => { frames.current[id] = el; }} aria-label={labels[id] + " window"}
        className={'nd-window nd-window-' + id + (id === active ? ' nd-front' : '')}
        style={{ zIndex: stack.indexOf(id) + 1, left: positions[id]?.x, top: positions[id]?.y }}
        onFocus={() => front(id)} onPointerDownCapture={() => { front(id); setLauncher(false); }}>
        <div className="nd-title" onPointerDown={e => beginDrag(e, id)} onPointerMove={e => moveDrag(e, id)}
          onPointerUp={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}>
          <Icon name={id} /><span>{labels[id]}</span><button aria-label={'Close ' + labels[id]} onClick={() => close(id)}><Icon name="close" /></button>
        </div>
        {content[id]}
      </section>)}
    </div>
    </div>
    <footer className="nd-footer">
      <div className="nd-dock-area">
        {launcher && <nav className="nd-launcher" aria-label="Applications"><h2>Applications</h2>{apps.map((id, i) => <button key={id} ref={i === 0 ? launcherFirst : undefined} onClick={() => open(id)}><Icon name={id} />{labels[id]}<Icon name="arrow" /></button>)}</nav>}
        <div className="nd-dock" role="group" aria-label="Desktop dock">
          <button ref={launcherButton} className="nd-apps" aria-label="Applications" aria-expanded={launcher} onClick={() => launcher ? dismissLauncher() : setLauncher(true)} title="Applications"><Icon name="grid" /></button>
          {apps.map(id => <button key={id} className={'nd-app nd-icon-' + id} aria-label={'Open ' + labels[id]} title={labels[id]} onClick={() => open(id)}>
            <Icon name={id} />{id === "permissions" && <span>{labels[id]}</span>}{stack.includes(id) && <i aria-hidden="true" />}
          </button>)}
        </div>
      </div>
      <div className="nd-footer-links">
        <p>Browser simulation · No device access or payments</p>
      </div>
    </footer>
  </main>;
}
