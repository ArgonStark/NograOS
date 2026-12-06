import { build } from "esbuild";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const destination = join(app, "dist", "ens");
await mkdir(destination, { recursive: true });
const built = await build({
  absWorkingDir: app,
  entryPoints: ["ens/authority.js"],
  outfile: "dist/ens/authority.js",
  platform: "browser",
  target: "es2022",
  bundle: true,
  minify: true,
  metafile: true,
});
await copyFile(join(app, "ens", "index.html"), join(destination, "index.html"));

const included = new Set();
const output = Object.values(built.metafile.outputs).find(
  (entry) => entry.entryPoint,
);
for (const [source, detail] of Object.entries(output.inputs)) {
  if (!detail.bytesInOutput) continue;
  const marker = "node_modules/";
  const index = source.lastIndexOf(marker);
  if (index < 0) continue;
  const names = source.slice(index + marker.length).split("/");
  const name = names[0].startsWith("@")
    ? names.slice(0, 2).join("/")
    : names[0];
  const root = resolve(app, source.slice(0, index + marker.length), name);
  included.add(root);
}
const notices = [];
for (const root of [...included].sort()) {
  const license = (await readdir(root)).find((file) =>
    /^LICEN[SC]E(?:\.|$)/i.test(file),
  );
  if (!license) throw new Error("Missing license in " + relative(app, root));
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  notices.push(pkg.name + "\n" + (await readFile(join(root, license), "utf8")));
}
await writeFile(join(destination, "licenses.txt"), notices.join("\n\n"));
