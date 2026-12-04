// Smoke test: the real runtime (runtime/serve.py) and the Vite dev server run on
// two separate local ports, and the page's proxy must reach the runtime.
//
//   npm run smoke:runtime
//
// Needs Python 3.9+ on the PATH. Nothing is installed and nothing leaves this machine.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, "..");
const root = path.resolve(app, "..", "..");

const DELIVERED = "smoke-delivered";
const QUEUED = "smoke-queued";
const results = [];
const children = [];
let work;

function check(name, ok, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
}

function findPython() {
  for (const cmd of [["python3"], ["python"], ["py", "-3"]]) {
    const probe = spawnSync(cmd[0], [...cmd.slice(1), "-c", "import sys; print(sys.version_info >= (3, 9))"], {
      encoding: "utf8",
    });
    if (probe.status === 0 && probe.stdout.trim() === "True") return cmd;
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

/** GET with an optional Host header (fetch() cannot set one). */
function get(port, urlPath, host) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: urlPath, method: "GET", headers: host ? { Host: host } : {} },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(body);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, json, body });
        });
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function waitFor(port, urlPath, what) {
  const until = Date.now() + 30000;
  for (;;) {
    try {
      const r = await get(port, urlPath);
      if (r.status < 500 || r.status === 503) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > until) throw new Error(`${what} did not start within 30 s`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function start(cmd, args, env = {}) {
  const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  child.log = () => log;
  children.push(child);
  return child;
}

function cleanup() {
  for (const c of children) c.kill();
  if (work) rmSync(work, { recursive: true, force: true });
}

async function main() {
  const python = findPython();
  if (!python) {
    console.error("SKIP  Python 3.9 or newer was not found, so the real runtime cannot be started.");
    process.exit(2);
  }
  work = mkdtempSync(path.join(tmpdir(), "mission-smoke-"));
  const database = path.join(work, "orders.db");
  const seed = spawnSync(python[0], [...python.slice(1), path.join(here, "seed-runtime-db.py"), root, database], {
    encoding: "utf8",
  });
  if (seed.status !== 0) throw new Error(`seeding failed: ${seed.stderr || seed.stdout}`);

  const runtimePort = await freePort();
  const vitePort = await freePort();
  const runtime = start(python[0], [
    ...python.slice(1),
    path.join(root, "runtime", "serve.py"),
    database,
    "--port",
    String(runtimePort),
  ]);
  await waitFor(runtimePort, "/api/orders/none/snapshot", "the runtime").catch((e) => {
    throw new Error(`${e.message}\n${runtime.log()}`);
  });
  const vite = start(
    process.execPath,
    [path.join(app, "node_modules", "vite", "bin", "vite.js"), "--port", String(vitePort), "--strictPort", "--host", "127.0.0.1"],
    { MISSION_RUNTIME: `http://127.0.0.1:${runtimePort}` },
  );
  await waitFor(vitePort, "/", "Vite").catch((e) => {
    throw new Error(`${e.message}\n${vite.log()}`);
  });
  console.log(`runtime on :${runtimePort}, Vite on :${vitePort}\n`);

  for (const kind of ["snapshot", "result"]) {
    const route = `/api/orders/${DELIVERED}/${kind}`;
    const direct = await get(runtimePort, route);
    const proxied = await get(vitePort, route);
    check(`${kind}: direct answer is 200`, direct.status === 200, `got ${direct.status} ${direct.body}`);
    check(`${kind}: through Vite is 200`, proxied.status === 200, `got ${proxied.status} ${proxied.body}`);
    check(
      `${kind}: Vite and direct JSON are identical`,
      direct.json !== null && JSON.stringify(direct.json) === JSON.stringify(proxied.json),
    );
    check(`${kind}: order_id is ${DELIVERED}`, proxied.json?.order_id === DELIVERED, JSON.stringify(proxied.json));
    if (kind === "snapshot") check("snapshot: status is delivered", proxied.json?.status === "delivered");
    if (kind === "result") {
      check("result: rows come through in order", proxied.json?.rows?.map((r) => r.id).join() === "notice,poster");
    }
  }

  for (const [label, id] of [["unknown order", "smoke-unknown"], ["queued order", QUEUED]]) {
    const direct = await get(runtimePort, `/api/orders/${id}/result`);
    const proxied = await get(vitePort, `/api/orders/${id}/result`);
    check(`${label}: result is 404 directly`, direct.status === 404, `got ${direct.status}`);
    check(`${label}: result is 404 through Vite`, proxied.status === 404, `got ${proxied.status} ${proxied.body}`);
  }
  const unknown = await get(vitePort, "/api/orders/smoke-unknown/snapshot");
  check("unknown order: snapshot is 404 through Vite", unknown.status === 404, `got ${unknown.status} ${unknown.body}`);

  const foreign = await get(runtimePort, `/api/orders/${DELIVERED}/result`, "example.org");
  check(
    "runtime still refuses a foreign Host header (403 invalid_host)",
    foreign.status === 403 && foreign.json?.error === "invalid_host",
    `got ${foreign.status} ${foreign.body}`,
  );
}

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  console.error(`ERROR  ${err.message}`);
} finally {
  cleanup();
}
const bad = results.filter((ok) => !ok).length;
console.log(`\n${results.length - bad}/${results.length} checks passed`);
process.exit(failed || bad > 0 ? 1 : 0);
