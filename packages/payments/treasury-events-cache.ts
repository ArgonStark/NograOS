import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { sha256 } from './treasury-agent.ts';
import { assessPosture, type MarketEvents } from './treasury-events.ts';

export const eventsMaxAgeMs = 5 * 60_000;

// The publisher atomically saves this packet only after its consumer verifies the exact snapshot and resulting decision.
export function previousEvents(file: string, account: string, now: number): MarketEvents | null {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (
      !st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o077) ||
      st.size < 2 || st.size > 1536 * 1024
    ) return null;
    const bytes = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset !== st.size) return null;
    const { value, sha256: expected } = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)),
    );
    if (
      value?.version !== 1 || value.network !== 'hedera:mainnet' || value.account !== account ||
      sha256(value) !== expected || !Number.isSafeInteger(value.collected_at) || value.collected_at > now
    ) return null;
    const e: MarketEvents = value.events;
    const at = Date.parse(e.scanned_at);
    if (
      !Number.isSafeInteger(at) || new Date(at).toISOString() !== e.scanned_at || at > value.collected_at ||
      now - at >= eventsMaxAgeMs || e.operator_calendar_sha256 !== undefined || !Array.isArray(e.sources) ||
      !Array.isArray(e.signals) || e.signals.length > 40
    ) return null;
    if (
      !['chain', 'hedera_status', 'market_prices'].every((name) =>
        e.sources.some((s) => s.name === name && s.status === 'ok')
      )
    ) return null;
    // A scheduled event boundary or degraded source needs a new scan. Keep the original scan time on every reuse.
    for (const s of e.signals) {
      for (const date of [s.starts_at, s.ends_at]) {
        if (date && Date.parse(date) > at && Date.parse(date) <= now) return null;
      }
    }
    const down = e.sources.filter((s) => s.status === 'unavailable').map((s) => s.name);
    if (sha256(e.posture) !== sha256(assessPosture(e.signals, down, at))) return null;
    return e;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
