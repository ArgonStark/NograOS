import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function invokedDirectly(meta: ImportMeta) {
  if (meta.main !== undefined) return meta.main;
  // Node 24.1 lacks import.meta.main. The release may be opened through a symlink.
  try { return realpathSync(process.argv[1]) === fileURLToPath(meta.url); }
  catch { return false; }
}
