import { useRef, useState } from "react";
import { MissionView } from "./components/MissionView";
import { SamplePicker } from "./components/SamplePicker";
import { DEMO_SAMPLES } from "./demo";
import { parseSnapshotText } from "./snapshot";
import type { Snapshot, Source } from "./types";

type View =
  | { kind: "mission"; source: Source; snapshot: Snapshot; sampleId: string | null }
  | { kind: "error"; fileName: string; errors: string[] };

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

export function App() {
  const [view, setView] = useState<View>(() => demoView(DEMO_SAMPLES[0].id));
  const fileInput = useRef<HTMLInputElement>(null);

  async function openFile(file: File) {
    let text: string;
    try {
      text = await readText(file);
    } catch {
      setView({ kind: "error", fileName: file.name, errors: ["The file could not be read."] });
      return;
    }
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
    <div className="shell">
      <header className="top">
        <div>
          <p className="eyebrow">NograOS</p>
          <h1>Mission Control</h1>
        </div>
        <div className="top-actions">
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
        <SamplePicker
          selectedId={view.kind === "mission" ? view.sampleId : null}
          onSelect={(id) => setView(demoView(id))}
        />
        <main>
          {view.kind === "mission" ? (
            <MissionView snapshot={view.snapshot} source={view.source} />
          ) : (
            <section className="card error" role="alert" aria-labelledby="err-h">
              <h2 id="err-h">Could not open {view.fileName}</h2>
              <p>Nothing from this file is shown. The mission that was open before has been cleared.</p>
              <ul className="errors">
                {view.errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
              <button type="button" className="btn" onClick={() => setView(demoView(DEMO_SAMPLES[0].id))}>
                Back to demo samples
              </button>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
