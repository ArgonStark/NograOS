// @vitest-environment node
// Runs the seeder as a child process. Skipped when no Python 3.9+ is installed.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const seeder = path.join(here, "seed-runtime-db.py");

function findPython(): string[] | null {
  for (const cmd of [["python3"], ["python"], ["py", "-3"]]) {
    const probe = spawnSync(cmd[0], [...cmd.slice(1), "-c", "import sys; print(sys.version_info >= (3, 9))"], { encoding: "utf8" });
    if (probe.status === 0 && probe.stdout.trim() === "True") return cmd;
  }
  return null;
}
const python = findPython();
const seed = (target: string) =>
  spawnSync(python![0], [...python!.slice(1), seeder, root, target], { encoding: "utf8" });

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "seed-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe.skipIf(!python)("seed-runtime-db.py", () => {
  it("creates a new database", () => {
    const db = path.join(tmp(), "orders.db");
    const r = seed(db);
    expect(r.status).toBe(0);
    expect(statSync(db).size).toBeGreaterThan(0);
  });

  it("refuses an existing file and leaves its bytes untouched", () => {
    const db = path.join(tmp(), "orders.db");
    const precious = Buffer.from([0x70, 0x72, 0x65, 0x63, 0x69, 0x6f, 0x75, 0x73, 0x00, 0xff, 0x0a]);
    writeFileSync(db, precious);
    const r = seed(db);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Refusing to overwrite an existing path/);
    expect(readFileSync(db).equals(precious)).toBe(true);
  });

  it("refuses an existing directory and a dangling link without touching them", () => {
    const base = tmp();
    const dir = path.join(base, "a-directory");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "keep.txt"), "keep");
    expect(seed(dir).status).not.toBe(0);
    expect(readFileSync(path.join(dir, "keep.txt"), "utf8")).toBe("keep");

    const link = path.join(base, "dangling.db");
    try {
      symlinkSync(path.join(base, "missing-target"), link);
    } catch {
      return; // creating links needs a privilege on some systems
    }
    const r = seed(link);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Refusing to overwrite/);
  });

  it("reports a missing parent folder instead of a traceback", () => {
    const r = seed(path.join(tmp(), "no-such-folder", "orders.db"));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Cannot create/);
  });
});
