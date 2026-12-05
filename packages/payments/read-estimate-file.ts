import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { InputError } from './contribution-estimate.ts';

const MAX_INPUT_BYTES = 16 * 1024;

export function readEstimateFile(path: string, preserveBom = false) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(file).isFile()) throw new InputError('Expected a local JSON file.');
    const bytes = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(file, bytes, size, bytes.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > MAX_INPUT_BYTES) throw new InputError('Input exceeds 16 KiB.');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBom }).decode(bytes.subarray(0, size));
  } finally {
    closeSync(file);
  }
}
