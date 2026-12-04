import { DEMO_ENTRIES } from "./demo";
import { parseSnapshot } from "./snapshot";
import type { SnapshotEntry } from "./types";

export interface Loaded {
  entries: SnapshotEntry[];
  /** Why provided data was ignored, if it was. */
  warning: string | null;
}

/**
 * The page reads `snapshots.json` (one snapshot or an array of them) next to
 * index.html. The shell that hosts the page can replace that file. When it is
 * absent the demo data is used.
 */
export async function loadEntries(url = "snapshots.json"): Promise<Loaded> {
  let text: string;
  try {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return { entries: DEMO_ENTRIES, warning: null };
    text = await res.text();
  } catch {
    return { entries: DEMO_ENTRIES, warning: null };
  }
  try {
    const json: unknown = JSON.parse(text);
    const list = Array.isArray(json) ? json : [json];
    if (list.length === 0) throw new Error("the file holds no snapshots");
    return {
      entries: list.map((item) => ({ kind: "provided" as const, snapshot: parseSnapshot(item) })),
      warning: null,
    };
  } catch (err) {
    // A dev server answers unknown paths with index.html; treat that as "no file".
    if (text.trimStart().startsWith("<")) return { entries: DEMO_ENTRIES, warning: null };
    const why = err instanceof Error ? err.message : "unreadable";
    return {
      entries: DEMO_ENTRIES,
      warning: `snapshots.json was ignored (${why}). Showing demo data.`,
    };
  }
}
