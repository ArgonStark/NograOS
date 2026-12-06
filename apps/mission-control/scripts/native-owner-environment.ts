import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export function ownerWalletDirectory() {
  const state = process.env.XDG_STATE_HOME;
  const root = resolve(state && isAbsolute(state) ? state : join(homedir(), '.local', 'state'));
  return join(root, 'nograos', 'wallet');
}

export async function liveSession() {
  if (process.platform !== 'linux') return false;
  const boot = await readFile('/proc/cmdline', 'utf8');
  if (boot.split(/\s+/).includes('boot=live')) return true;
  try {
    return (await lstat('/run/live/medium')).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
