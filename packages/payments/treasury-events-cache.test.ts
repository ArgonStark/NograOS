import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sha256 } from './treasury-agent.ts';
import { assessPosture } from './treasury-events.ts';
import { eventsMaxAgeMs, previousEvents } from './treasury-events-cache.ts';

test('a verified context can cross quote refreshes, never its scan or scheduled boundary', () => {
  const now = Date.now(), account = '0.0.52', dir = mkdtempSync(join(tmpdir(), 'treasury-context-'));
  const file = join(dir, 'packet.json');
  const src = ['hedera_status', 'chain', 'market_prices'].map((name) => ({ name, status: 'ok' }));
  const events = {
    scanned_at: new Date(now).toISOString(),
    sources: src,
    signals: [],
    posture: assessPosture([], [], now),
  };
  const value = {
    version: 1,
    network: 'hedera:mainnet',
    account,
    collected_at: now + 50,
    observation: { block: 111 },
    events,
  };
  function store(data: unknown, sum = sha256(data)) {
    writeFileSync(file, JSON.stringify({ value: data, sha256: sum }), { mode: 0o600 });
  }
  try {
    store(value);
    assert.deepEqual(previousEvents(file, account, now + 15000), events);
    assert.deepEqual(previousEvents(file, account, now + eventsMaxAgeMs - 1), events);
    assert.equal(previousEvents(file, account, now + eventsMaxAgeMs), null);
    assert.equal(previousEvents(file, account, now - 1000), null);
    assert.equal(previousEvents(file, '0.0.53', now + 1000), null);
    store({ ...value, events: { ...events, scanned_at: new Date(now + 10000).toISOString() } });
    assert.equal(previousEvents(file, account, now + 20000), null);
    store(value, 'a'.repeat(64));
    assert.equal(previousEvents(file, account, now + 20000), null);
    store({ ...value, events: { ...events, posture: { ...events.posture, level: 'halt' } } });
    assert.equal(previousEvents(file, account, now + 15000), null);
    store({ ...value, events: { ...events, sources: [{ name: 'chain', status: 'unavailable' }] } });
    assert.equal(previousEvents(file, account, now + 15000), null);
    store({
      ...value,
      events: { ...events, signals: [{ severity: 'info', starts_at: new Date(now + 500).toISOString() }] },
    });
    assert.equal(previousEvents(file, account, now + 15000), null);
    store(value);
    chmodSync(file, 0o644);
    assert.equal(previousEvents(file, account, now + 1000), null);
    symlinkSync(file, join(dir, 'link'));
    assert.equal(previousEvents(join(dir, 'link'), account, now + 1000), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
