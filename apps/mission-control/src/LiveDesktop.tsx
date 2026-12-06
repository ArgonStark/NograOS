import { useEffect, useRef, useState } from "react";
import MarketMission from "./MarketMission";
import RecordedGuest from "./RecordedGuest";
import { publishedIso } from "./releaseStatus";
import "./LiveDesktop.css";

const api = "/api/desktop-demo/";
const actions = [
  ["mission", "Open Mission Control"],
  ["graph", "Show agent graph"],
  ["economic", "Run economic mission"],
] as const;
type Action = (typeof actions)[number][0];
type Phase = "checking" | "ready" | "starting" | "busy" | "joining" | "waiting" | "connecting" | "live" | "offline" | "ended";

function request(path: string, token?: string, body?: object, signal?: AbortSignal) {
  return fetch(api + path, {
    method: body === undefined ? "GET" : "POST", mode: "same-origin", credentials: "omit", redirect: "error",
    cache: "no-store", referrerPolicy: "no-referrer",
    headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4500)]) : AbortSignal.timeout(4500),
  });
}

function release(token: string) {
  void fetch(api + "close", { method:"POST", mode:"same-origin", credentials:"omit", redirect:"error", keepalive:true,
    headers: { Authorization:"Bearer "+token, "Content-Type":"application/json" }, body:"{}" }).catch(() => {});
}

export default function LiveDesktop({ openTour }: { openTour: () => void }) {
  const [token, setToken] = useState("");
  const credential = useRef("");
  const [phase, setPhase] = useState<Phase>("checking");
  const [frame, setFrame] = useState("");
  const [remaining, setRemaining] = useState(0);
  const [position, setPosition] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [sending, setSending] = useState(false);
  const acquiring = useRef(false);
  const mounted = useRef(false);
  const [revision, refresh] = useState(0);

  useEffect(() => {
    mounted.current = true;
    const leave = () => {
      if (credential.current) release(credential.current);
      credential.current = "";
    };
    window.addEventListener("pagehide", leave);
    return () => { mounted.current = false; window.removeEventListener("pagehide", leave); leave(); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: ReturnType<typeof setTimeout>;
    let stale: ReturnType<typeof setTimeout>;
    let image = "";
    let sequence = 0;
    function clearImage() {
      clearTimeout(stale);
      if (image) URL.revokeObjectURL(image);
      image = "";
      setFrame("");
    }
    async function poll() {
      try {
        const response = await request(token ? "session" : "status", token, undefined, signal);
        if (signal.aborted) return;
        if (token && response.status === 401) {
          clearImage(); credential.current = ""; setToken(""); setPhase("ended"); setFeedback("Your guest session has ended.");
          return;
        }
        if (!response.ok) throw Error();
        const state = await response.json();
        if (signal.aborted) return;
        if (!token) {
          if (!["ready","busy","starting","offline"].includes(state.state)) throw Error();
          if (!acquiring.current) setPhase(state.state);
        } else if (state.state === "waiting" && Number.isInteger(state.position) && state.position > 0) {
          clearImage(); setPosition(state.position); setPhase("waiting");
        } else if (state.state === "connecting") {
          clearImage(); setPhase("connecting");
        } else if (state.state === "live" && Number.isInteger(state.frame) && state.frame > 0) {
          setRemaining(state.remaining_seconds);
          if (state.frame > sequence) {
            const answer = await request("frame", token, undefined, signal);
            if (!answer.ok || answer.headers.get("Content-Type") !== "image/jpeg") throw Error();
            const next = Number(answer.headers.get("X-Frame-Sequence"));
            if (!Number.isSafeInteger(next) || next < state.frame) throw Error();
            const blob = await answer.blob();
            if (signal.aborted) return;
            if (blob.size < 1 || blob.size > 1048576) throw Error();
            clearTimeout(stale);
            if (image) URL.revokeObjectURL(image);
            image = URL.createObjectURL(blob); sequence = next; setFrame(image); setPhase("live");
            stale = setTimeout(() => { clearImage(); setPhase("offline"); }, 5500);
          }
        } else throw Error();
      } catch {
        if (!signal.aborted) { clearImage(); setPhase("offline"); }
      } finally {
        if (!signal.aborted) timer = setTimeout(() => void poll(), token ? 850 : 5000);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(stale); if (image) URL.revokeObjectURL(image); };
  }, [token, revision]);

  async function enter() {
    if (acquiring.current || credential.current) return;
    acquiring.current = true; setPhase("joining"); setFeedback("");
    try {
      const response = await request("session", undefined, {});
      if (response.status === 429) { if (mounted.current) { setPhase("busy"); setFeedback("All available places are in use. Try again shortly."); } return; }
      if (!response.ok) throw Error();
      const session = await response.json();
      if (typeof session.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(session.token)) throw Error();
      if (!mounted.current) { release(session.token); return; }
      credential.current = session.token; setToken(session.token); setPhase("connecting");
    } catch { if (mounted.current) setPhase("offline"); }
    finally { acquiring.current = false; }
  }

  async function act(action: Action) {
    if (!token || phase !== "live" || sending) return;
    setSending(true); setFeedback("");
    try {
      const response = await request("action", token, { action });
      if (!response.ok) throw Error();
    } catch { if (mounted.current) setFeedback("The guest did not accept the action. Wait for a fresh frame and try again."); }
    finally { if (mounted.current) setSending(false); }
  }

  function end() {
    if (credential.current) release(credential.current);
    credential.current = ""; setToken(""); setFrame(""); setPhase("ended"); setFeedback("Your guest session has ended."); refresh(n=>n+1);
  }
  const descriptions: Record<Phase,string> = {
    checking:"Checking guest availability…", ready:"Guest available", starting:"Starting a fresh guest…",
    busy:"Guest in use", joining:"Requesting a guest…", waiting:`Waiting for a fresh guest · Queue position ${position}`,
    connecting:"Connecting to the guest display…", offline:"Live display unavailable", ended:"Session ended",
    live:`Live · ${remaining}s remaining`,
  };
  return <main className="live-desktop">
    <header><a href="./" aria-label="NograOS home"><img src="/brand/nogra-mark.svg" width="32" height="32" alt="" />NograOS</a>
      <nav aria-label="Desktop links"><a href="#market-mission">Run a market check</a><a href={publishedIso.url}>Download RC9</a></nav></header>
    <div className="live-heading"><h1>NograOS GNOME desktop</h1><p>Explore Mission Control, the agent graph and a budgeted economic mission in RC9.</p></div>
    <div className="desktop-workspace">
    <section className="live-console" aria-label="GNOME guest">
      <div className="live-toolbar"><span role="status">{descriptions[phase]}</span>
        {token ? <button onClick={end}>End session</button> : <button disabled={phase === "checking" || phase === "joining" || phase === "offline"} onClick={()=>void enter()}>{phase === "busy" || phase === "starting" ? "Join queue" : "Start live session"}</button>}
      </div>
      {frame && phase === "live" ? <>
        <div className="live-frame"><img src={frame} alt="Current framebuffer of the disposable NograOS GNOME guest"
          onError={() => { setFrame(""); setPhase("offline"); }} /></div>
        <div className="live-actions">{actions.map(([id,label])=><button key={id} onClick={()=>void act(id)} disabled={sending}>{label}</button>)}</div>
      </> : <RecordedGuest />}
    </section>
    <MarketMission />
    </div>
    {feedback && <p role="status">{feedback}</p>}
    <footer><span>Guest network disconnected · No payments</span><button onClick={openTour}>Open guided economic tour</button></footer>
  </main>;
}
