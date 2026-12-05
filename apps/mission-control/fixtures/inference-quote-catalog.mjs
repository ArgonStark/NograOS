import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const renderer = resolve(dirname(fileURLToPath(import.meta.url)), "../../../deploy/web/render-service-catalog.mjs");

export const inferenceQuoteCatalog = JSON.parse(execFileSync(process.execPath, [renderer, "--text-inference-quotes"], {
  encoding: "utf8",
}));
