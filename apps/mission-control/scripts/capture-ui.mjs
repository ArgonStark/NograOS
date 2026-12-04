// Reproducible screenshots of the built app at the desktop sizes we ship to
// (1366x768 and 1920x1080). They are captures of the browser build, not of a
// booted GNOME session.
//
//   npm run build && node scripts/capture-ui.mjs [outDir]
//
// Needs Chrome or Chromium; set CHROME to its path if it is not found, and
// NO_SANDBOX=1 where the browser cannot start its sandbox (some containers).
// The browser is driven over the DevTools protocol, so nothing else is installed.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = process.argv[2] ?? "docs/brand";
mkdirSync(out, { recursive: true });
const chrome = [
  process.env.CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].filter(Boolean).find((p) => existsSync(p));
if (!chrome) { console.error("Chrome not found. Set CHROME to its path."); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const previewPort = 4173, debugPort = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), "nogra-capture-"));
const preview = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", String(previewPort), "--strictPort"], { stdio: "ignore" });
const browser = spawn(chrome, [
  "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", `--user-data-dir=${profile}`,
  `--remote-debugging-port=${debugPort}`, ...(process.env.NO_SANDBOX ? ["--no-sandbox"] : []), "about:blank",
], { stdio: "ignore" });

async function until(fn, what) {
  for (let i = 0; i < 100; i++) { try { const v = await fn(); if (v) return v; } catch { /* not up yet */ } await sleep(200); }
  throw new Error(`${what} did not start`);
}

try {
  await until(async () => (await fetch(`http://127.0.0.1:${previewPort}/`)).ok, "preview");
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((t) => t.type === "page"), "browser");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let nextId = 0;
  const waiting = new Map(), events = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id && waiting.has(m.id)) { const { resolve, reject } = waiting.get(m.id); waiting.delete(m.id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); }
    else if (m.method) events.push(m.method);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; waiting.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const run = (expression) => send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  await send("Page.enable");

  async function open(path) {
    events.length = 0;
    await send("Page.navigate", { url: `http://127.0.0.1:${previewPort}/${path}` });
    await until(() => events.includes("Page.loadEventFired"), "page load");
    await run("document.fonts.ready.then(() => true)");
    await sleep(700);
  }
  async function shot(view, theme, w, h) {
    const file = join(out, `${view}-${w}x${h}-${theme}.png`);
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(file, Buffer.from(data, "base64"));
    console.log(file);
  }

  // [view, theme, address, action once the page has loaded]
  const launcher = "document.querySelector('button[aria-label=\"Applications\"]').click()";
  const views = [
    ["home", "dark", "", null],
    ["desktop", "dark", "?view=desktop", null],
    ["desktop-launcher", "dark", "?view=desktop", launcher],
    ["mission-control", "dark", "?view=mission", null],
    ["market", "dark", "?view=market", null],
    ["wallet", "dark", "?view=wallet", null],
    ["mission-control", "light", "?view=mission&theme=light", null],
    ["market", "light", "?view=market&theme=light", null],
  ];
  for (const [w, h] of [[1366, 768], [1920, 1080]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    for (const [view, theme, query, action] of views) {
      await open("?");                       // an origin to clear, so no theme choice leaks between views
      await run("localStorage.clear()");
      await open(query);
      if (action) { await run(action); await sleep(500); }
      await shot(view, theme, w, h);
    }
  }
  ws.close();
} finally {
  browser.kill(); preview.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* the browser may still hold it */ }
}
