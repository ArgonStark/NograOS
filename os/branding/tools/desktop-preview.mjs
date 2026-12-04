// Composes a desktop preview: the NograOS wallpaper with a Mission Control window on it.
// This is a layout preview for review, not a capture of a running GNOME session.
//
//   node tools/desktop-preview.mjs <mission-control screenshot dir> <out dir>
//
// The screenshot dir holds the files written by apps/mission-control/scripts/capture-ui.mjs.
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire((process.env.NODE_PATH || "/usr/lib/node_modules") + "/");
const { chromium } = require("playwright");
const [shots, out] = [resolve(process.argv[2]), resolve(process.argv[3])];
mkdirSync(out, { recursive: true });

const THEME = {
  light: { bar: "rgba(241,245,249,.82)", barInk: "#080c20", win: "#ffffff", title: "#e2e8f0", titleInk: "#080c20", shadow: "rgba(8,12,32,.28)" },
  dark: { bar: "rgba(8,12,32,.78)", barInk: "#f1f5f9", win: "#151b35", title: "#1b2347", titleInk: "#f1f5f9", shadow: "rgba(0,0,0,.55)" },
};
const browser = await chromium.launch();
for (const [w, h] of [[1366, 768], [1920, 1080]]) {
  for (const scheme of ["light", "dark"]) {
    const t = THEME[scheme], k = w / 1366;
    const wall = pathToFileURL(join(here, "..", "wallpapers", `nogra-${scheme}.png`)).href;
    const shot = pathToFileURL(join(shots, `mission-control-${w}x${h}-${scheme}.png`)).href;
    const bar = Math.round(30 * k), ww = Math.round(w * 0.66), wh = Math.round(ww * h / w), tb = Math.round(34 * k);
    const html = `<style>
      *{box-sizing:border-box;margin:0}body{width:${w}px;height:${h}px;overflow:hidden;background:url(${wall}) center/cover;font:${13 * k}px/1 system-ui,sans-serif;position:relative}
      .bar{position:absolute;inset:0 0 auto;height:${bar}px;background:${t.bar};color:${t.barInk};display:flex;align-items:center;gap:${18 * k}px;padding:0 ${16 * k}px;font-weight:600}
      .win{position:absolute;left:${w * 0.035}px;top:${bar + 24 * k}px;width:${ww}px;border-radius:${12 * k}px;overflow:hidden;background:${t.win};box-shadow:0 ${24 * k}px ${64 * k}px ${t.shadow},0 0 0 1px rgba(128,140,170,.35)}
      .title{height:${tb}px;background:${t.title};color:${t.titleInk};display:flex;align-items:center;justify-content:center;font-weight:700;position:relative}
      .title i{position:absolute;right:${14 * k}px;width:${12 * k}px;height:${12 * k}px;border-radius:50%;background:${t.titleInk};opacity:.35}
      img{display:block;width:${ww}px;height:${wh - tb}px;object-fit:cover;object-position:top}
    </style><div class="bar"><span>Activities</span><span>Mission Control</span></div>
    <div class="win"><div class="title">Mission Control<i></i></div><img src="${shot}"></div>`;
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    // A file page, not setContent: the browser refuses file:// images on about:blank.
    const tmp = join(out, ".preview.html");
    writeFileSync(tmp, html);
    await page.goto(pathToFileURL(tmp).href);
    await page.waitForFunction(() => [...document.images].every((i) => i.complete));
    await page.screenshot({ path: join(out, `desktop-${w}x${h}-${scheme}.png`) });
    await page.close();
    console.log(join(out, `desktop-${w}x${h}-${scheme}.png`));
  }
}
rmSync(join(out, ".preview.html"), { force: true });
await browser.close();
