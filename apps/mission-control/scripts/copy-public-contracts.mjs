import { copyFileSync, mkdirSync } from 'node:fs';

const source = new URL('../../../contracts/', import.meta.url);
const target = new URL('../dist/contracts/', import.meta.url);
const publicFiles = [
  'service-profile/profile.json',
  'service-profile/order.json',
  'order-v1.md',
  'examples/order.json',
  'examples/result.json',
];

for (const path of publicFiles) {
  const destination = new URL(path, target);
  mkdirSync(new URL('.', destination), { recursive: true });
  copyFileSync(new URL(path, source), destination);
}
