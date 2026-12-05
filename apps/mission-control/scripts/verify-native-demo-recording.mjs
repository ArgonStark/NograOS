import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("../src/nativeDemoCapture.json", import.meta.url), "utf8"));
if (manifest !== null) {
  const { source, frames } = manifest;
  if (typeof source !== "string" || !/^[0-9a-f]{40}$/.test(source) || !Array.isArray(frames) || frames.length !== 2) {
    throw new Error("Invalid native GNOME recording manifest");
  }
  for (const [index, scene] of ["running", "completed"].entries()) {
    const frame = frames[index];
    const file = `gnome-${source.slice(0, 7)}-${scene}.png`;
    if (frame?.scene !== scene || frame.file !== file) throw new Error("Invalid native GNOME recording frame");
    const bytes = await readFile(new URL(`../src/media/native-demo/${file}`, import.meta.url));
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== frame.sha256) throw new Error(`Native GNOME recording SHA-256 mismatch for ${file}`);
  }
}
