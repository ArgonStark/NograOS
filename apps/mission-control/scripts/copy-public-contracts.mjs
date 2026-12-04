import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';

const source = new URL('../../../contracts/', import.meta.url);
const target = new URL('../dist/contracts/', import.meta.url);
const manifest = new URL('../../../runtime/public-contract-files.json', import.meta.url);
const publicFiles = JSON.parse(readFileSync(manifest, 'utf8'));

for (const path of publicFiles) {
  const destination = new URL(path, target);
  mkdirSync(new URL('.', destination), { recursive: true });
  copyFileSync(new URL(path, source), destination);
}
