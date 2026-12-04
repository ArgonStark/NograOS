// Reproducible screenshots of the built Mission Control in the desktop sizes
// we ship to (1366x768 and 1920x1080), light and dark.
//
//   npm run build && node scripts/capture-ui.mjs [outDir]
//
// Uses Chrome or Chromium headless. Set CHROME to its path if it is not found,
// and NO_SANDBOX=1 where the browser cannot start its sandbox (some containers).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] ?? "docs/brand";
mkdirSync(out, { recursive: true });
const candidates = [
  process.env.CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].filter(Boolean);
const chrome = candidates.find((p) => existsSync(p));
if (!chrome) { console.error("Chrome not found. Set CHROME to its path."); process.exit(1); }

const port = 4173;
const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--port", String(port), "--strictPort"], { stdio: "ignore" });
const up = async () => { for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 200)); } throw new Error("preview did not start"); };
try {
  await up();
  const views = [["mission-control", "?view=mission"], ["market", "?view=market"]];
  for (const [w, h] of [[1366, 768], [1920, 1080]]) {
    for (const scheme of ["light", "dark"]) {
      for (const [name, query] of views) {
        const file = join(out, `${name}-${w}x${h}-${scheme}.png`);
        const args = [
          "--headless=new", "--disable-gpu", ...(process.env.NO_SANDBOX ? ["--no-sandbox"] : []), "--hide-scrollbars", `--window-size=${w},${h}`,
          "--virtual-time-budget=3000", `--screenshot=${file}`,
          // preferredColorScheme: 0 asks for the dark scheme, 1 the light one (checked on the rendered pages).
          `--blink-settings=preferredColorScheme=${scheme === "dark" ? 0 : 1}`,
          `http://127.0.0.1:${port}/${query}`,
        ];
        const r = spawnSync(chrome, args, { stdio: "ignore" });
        if (r.status !== 0) throw new Error(`Chrome failed for ${file}`);
        console.log(file);
      }
    }
  }
} finally { server.kill(); }
