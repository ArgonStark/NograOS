import { useState } from "react";
import { MissionDetail } from "./components/MissionDetail";
import { MissionList } from "./components/MissionList";
import type { SnapshotEntry } from "./types";

interface Props {
  entries: SnapshotEntry[];
  warning?: string | null;
}

export function App({ entries, warning = null }: Props) {
  const [selected, setSelected] = useState(0);
  const allDemo = entries.length > 0 && entries.every((e) => e.kind === "demo");
  const current = entries[selected] ?? entries[0];

  return (
    <div className="shell">
      <header className="top">
        <div>
          <p className="eyebrow">NograOS</p>
          <h1>Mission Control</h1>
        </div>
        <p className="readonly">Read-only view</p>
      </header>

      {allDemo && (
        <p className="banner banner-demo" role="note">
          <strong>Demo data.</strong> These orders, decisions and receipts are
          made up. They are not live sales and no payment was made.
        </p>
      )}
      {warning && (
        <p className="banner banner-warn" role="alert">
          {warning}
        </p>
      )}

      {current ? (
        <main className="layout">
          <MissionList entries={entries} selected={selected} onSelect={setSelected} />
          <MissionDetail entry={current} />
        </main>
      ) : (
        <p className="empty">No missions to show.</p>
      )}
    </div>
  );
}
