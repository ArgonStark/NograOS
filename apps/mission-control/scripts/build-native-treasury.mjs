import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const app = new URL('../', import.meta.url);
const out = new URL('native-dist/', app);
const payments = new URL('../../packages/payments/', app);
await mkdir(out, { recursive: true });

await build({
  entryPoints: [fileURLToPath(new URL('scripts/run-native-treasury-transaction.ts', app))],
  outfile: fileURLToPath(new URL('native-treasury-transaction.mjs', out)),
  bundle: true, platform: 'node', target: 'node20', format: 'esm',
  define: { 'import.meta.main': 'false' },
  alias: { 'jsonc-parser': fileURLToPath(new URL('node_modules/jsonc-parser/lib/esm/main.js', app)) },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  legalComments: 'eof',
});
await copyFile(new URL('node_modules/@hiero-ledger/sdk/LICENSE', payments), new URL('hiero-sdk.LICENSE', out));
