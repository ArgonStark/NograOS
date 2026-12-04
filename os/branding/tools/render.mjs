import { createRequire } from "module";
const require = createRequire((process.env.NODE_PATH || "/usr/lib/node_modules") + "/");
const { chromium } = require("playwright");
const [,, src, out, w, h, transparent] = process.argv;
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: +w, height: +h } });
await p.goto("file://" + src);
await p.screenshot({ path: out, omitBackground: transparent === "t" });
await b.close();
