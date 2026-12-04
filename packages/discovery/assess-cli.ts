import { readFile } from 'node:fs/promises';
import { assessShortlist } from './assessment.ts';

try {
  const [file, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw new Error('Usage: node assess-cli.ts SHORTLIST.json');
  const input = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  console.log(JSON.stringify(assessShortlist(input), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not assess shortlist.');
  process.exitCode = 1;
}
