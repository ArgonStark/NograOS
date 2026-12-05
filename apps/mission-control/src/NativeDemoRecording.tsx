import { useState } from "react";
import manifest from "./nativeDemoCapture.json";
import { publishedIso, usableIso, type IsoDownload } from "./releaseStatus";

const images = import.meta.glob<string>("./media/native-demo/*.png", { eager: true, import: "default", query: "?url" });
const scenes = ["running", "completed"] as const;
const hex = /^[0-9a-f]{64}$/;
const sourcePattern = /^[0-9a-f]{40}$/;
const publishedPath = /^\/downloads\/NograOS-(RC[1-9][0-9]*)-([0-9a-f]{7})-amd64\.iso$/;
const descriptions = {
  running: { label: "Mission running", details: "Mission Control shows the two agents and their recorded tool grants." },
  completed: { label: "Mission completed", details: "Mission Control reopens the completed mission and shows the document reader’s recorded result." },
};

type Scene = typeof scenes[number];
type Frame = { scene: Scene; src: string; width: number; height: number };
export type Capture = { version: string; source: string; isoSha256: string; mission: number; frames: Frame[] };

export function verifiedNativeRecording(value: unknown, assets: Readonly<Record<string, string>>, download: IsoDownload): Capture | null {
  if (!value || typeof value !== "object") return null;
  const { version, source, isoSha256, mission, frames } = value as Record<string, unknown>;
  if (typeof version !== "string" || typeof source !== "string" || !sourcePattern.test(source) ||
      typeof isoSha256 !== "string" || !hex.test(isoSha256) || typeof mission !== "number" || !Number.isSafeInteger(mission) || mission <= 0 ||
      !Array.isArray(frames) || frames.length !== scenes.length) return null;
  const available = usableIso(download);
  const artifact = available && publishedPath.exec(new URL(available.url).pathname);
  if (!artifact || version !== artifact[1] || !source.startsWith(artifact[2]) || isoSha256 !== available.sha256) return null;
  const verifiedFrames: Frame[] = [];
  for (const [index, scene] of scenes.entries()) {
    const frame = frames[index];
    const expectedFile = `gnome-${source.slice(0, 7)}-${scene}.png`;
    if (!frame || frame.scene !== scene || frame.file !== expectedFile || typeof frame.sha256 !== "string" || !hex.test(frame.sha256) ||
        !Number.isInteger(frame.width) || frame.width < 640 || frame.width > 4096 ||
        !Number.isInteger(frame.height) || frame.height < 480 || frame.height > 2160) return null;
    const src = assets[`./media/native-demo/${expectedFile}`];
    if (!src) return null;
    verifiedFrames.push({ scene, src, width: frame.width, height: frame.height });
  }
  return { version, source, isoSha256, mission, frames: verifiedFrames };
}

export const nativeRecording = verifiedNativeRecording(manifest, images, publishedIso);

export default function NativeDemoRecording({ recording, openWalkthrough }: { recording: Capture; openWalkthrough: () => void }) {
  const [selected, setSelected] = useState<Scene>("completed");
  const frame = recording.frames.find(({ scene }) => scene === selected) ?? recording.frames[0];
  const { label, details } = descriptions[frame.scene];
  return <main className="nd-desktop nd-recording" aria-labelledby="native-recording-title">
    <header className="nd-panel">
      <div className="nd-brand"><img className="nd-brandmark" src="/brand/nogra-mark.svg" alt="" width={25} height={25} />NograOS</div>
      <a className="nd-exit" href="./">Exit demo</a>
    </header>
    <section className="nd-recording-content">
      <div className="nd-recording-intro">
        <div>
          <h1 id="native-recording-title">NograOS on GNOME</h1>
          <p>Recorded in an offline virtual machine installed from {recording.version}. The installed Shell started mission #{recording.mission} with a local test planner.</p>
        </div>
        <button className="nd-run" onClick={openWalkthrough}>Open interactive walkthrough</button>
      </div>
      <div className="nd-recording-steps" aria-label="Recording checkpoints">
        {recording.frames.map(({ scene }) => <button key={scene} type="button" aria-pressed={scene === frame.scene}
          onClick={() => setSelected(scene)}>{descriptions[scene].label}</button>)}
      </div>
      <figure>
        <img key={frame.src} src={frame.src} width={frame.width} height={frame.height} alt={details} />
        <figcaption>{label} · {details}</figcaption>
      </figure>
      <details className="nd-recording-proof">
        <summary>Source and ISO checksum</summary>
        <p>Source <a href={`https://github.com/ArgonStark/NograOS/commit/${recording.source}`}><code>{recording.source}</code></a></p>
        <p>ISO SHA-256 <code>{recording.isoSha256}</code></p>
      </details>
    </section>
  </main>;
}
