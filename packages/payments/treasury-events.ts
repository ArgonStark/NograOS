// Market events agent: reads public status pages, news feeds, an optional operator calendar and the
// on-chain HBAR price, and turns them into a risk posture for the treasury agent. It never trades;
// it can only tighten limits, defer discretionary swaps, halt swaps or ask to act before a known event.
import { readFileSync } from 'node:fs';
import { readBoundedText } from './json-response.ts';
import { mainnetMirror } from './mirror.ts';
import type { MirrorNodeReader } from './mirror.ts';
import { route } from './treasury-decision.ts';

export const EVENT_SOURCES = {
  hedera_status: 'https://status.hedera.com/api/v2/summary.json',
  hedera_maintenance: 'https://status.hedera.com/api/v2/scheduled-maintenances/upcoming.json',
  circle_status: 'https://status.circle.com/api/v2/summary.json',
  hedera_blog: 'https://hedera.com/blog/rss.xml',
  news: 'https://news.google.com/rss/search?q=Hedera%20OR%20HBAR%20OR%20SaucerSwap%20OR%20%22USDC%20depeg%22&hl=en-US&gl=US&ceid=US:en',
} as const;

export type Severity = 'critical' | 'elevated' | 'info' | 'ignored';
export type Signal = {
  id: string;
  source: string;
  kind: 'security' | 'depeg' | 'outage' | 'maintenance' | 'market_move' | 'news' | 'scheduled_event';
  severity: Severity;
  subjects: string[];
  title: string;
  rule: string;
  at: string | null;
  starts_at?: string | null;
  ends_at?: string | null;
  url?: string | null;
  node?: string | null;
};
export type Posture = {
  level: 'normal' | 'cautious' | 'halt';
  reasons: string[];
  overlay: { max_slippage_bps?: number; max_price_impact_bps?: number; max_quote_age_seconds?: number;
    intent_ttl_seconds?: number };
  defer_discretionary: boolean;
  execute_before: { signal: string; starts_at: string } | null;
  avoid_nodes: string[];
};
export type MarketEvents = {
  scanned_at: string;
  sources: { name: string; status: 'ok' | 'unavailable' }[];
  price: { now: string; h1: string | null; h24: string | null; move_1h_bps: number | null; move_24h_bps: number | null } | null;
  signals: Signal[];
  posture: Posture;
};

const HOUR = 3_600_000;
const NEWS_WINDOW = 24 * HOUR;
const SECURITY_WINDOW = 48 * HOUR;

const SUBJECTS: [string, RegExp][] = [
  ['saucerswap', /\bsaucer\s?swap\b/i],
  ['hedera', /\b(hedera|hbar|hashgraph)\b/i],
  ['usdc', /\b(usdc|circle)\b/i],
  ['bonzo', /\bbonzo\b/i],
];
const SECURITY = /\b(hack(ed)?|exploit(ed)?|drain(ed)?|attack(ed)?|breach(ed)?|stolen|vulnerabilit(y|ies)|compromised|rug ?pull)\b/i;
const DEPEG = /\b(de-?peg(ged)?|loses? (its )?peg|lost (its )?peg)\b/i;
const OUTAGE = /\b(outage|halt(ed)?|network (is )?down|stopped producing|paused)\b/i;
const MOVE = /\b(?<verb>down|drops?|dropped|falls?|fell|plunges?|plunged|crash(?:es|ed)?|slides?|slumps?|tumbles?|up|rises?|rose|jumps?|surges?|soars?|rall(?:y|ies))\b[^%]{0,40}?(?<![\d,.])(?<pct>\d{1,2}(?:\.\d+)?)\s?%/i;
// Forecasts and price targets are opinions, not events.
const SPECULATIVE = /\b(could|may|might|predict(s|ion)?|forecast|target|eyes?|if)\b/i;

function decodeEntities(text: string) {
  return text.replace(/<!\[CDATA\[(.*?)\]\]>/gs, '$1').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').trim();
}

export function parseRss(xml: string) {
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].slice(0, 100).map(([, item]) => {
    const tag = (name: string) => { const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(item); return m ? decodeEntities(m[1]) : null; };
    const date = tag('pubDate');
    const at = date && !Number.isNaN(Date.parse(date)) ? new Date(date).toISOString() : null;
    return { title: tag('title') ?? '', url: tag('link'), at };
  }).filter(item => item.title);
}

// One headline becomes at most one signal. Price headlines are only claims until the chain agrees.
export function classifyHeadline(source: string, item: { title: string; url: string | null; at: string | null },
  nowMs: number): Signal | null {
  const age = item.at ? nowMs - Date.parse(item.at) : Infinity;
  const subjects = SUBJECTS.filter(([, pattern]) => pattern.test(item.title)).map(([name]) => name);
  if (!subjects.length || age < -HOUR) return null;
  const base = { source, subjects, title: item.title.slice(0, 200), at: item.at, url: item.url };
  const id = (kind: string) => `${source}:${kind}:${(item.at ?? '').slice(0, 16)}:${item.title.slice(0, 40)}`;
  const onPath = subjects.some(subject => subject === 'saucerswap' || subject === 'hedera' || subject === 'usdc');
  if (SECURITY.test(item.title) && age <= SECURITY_WINDOW) {
    return { ...base, id: id('security'), kind: 'security', severity: onPath ? 'critical' : 'elevated', rule: 'security_incident_headline' };
  }
  if (DEPEG.test(item.title) && subjects.includes('usdc') && age <= SECURITY_WINDOW) {
    return { ...base, id: id('depeg'), kind: 'depeg', severity: 'critical', rule: 'usdc_depeg_headline' };
  }
  if (age > NEWS_WINDOW) return null;
  if (OUTAGE.test(item.title) && subjects.includes('hedera')) {
    return { ...base, id: id('outage'), kind: 'outage', severity: 'elevated', rule: 'outage_headline' };
  }
  const move = MOVE.exec(item.title)?.groups;
  if (move && subjects.includes('hedera') && !SPECULATIVE.test(item.title)) {
    const down = /^(down|drop|fell|fall|plung|crash|slid|slump|tumbl)/i.test(move.verb);
    return { ...base, id: id('move'), kind: 'market_move', severity: 'info',
      rule: `price_claim_${down ? '-' : '+'}${move.pct}pct_uncorroborated` };
  }
  return null;
}

type StatusComponent = { name?: string; status?: string };
const nodeAccount = (name = '') => /\(account (0\.0\.\d+)\)/.exec(name)?.[1] ?? null;
const networkWide = (name = '') => /Network Uptime/i.test(name);

export function hederaStatusSignals(summary: { components?: StatusComponent[]; incidents?: { name?: string; impact?: string;
  status?: string; created_at?: string; components?: StatusComponent[] }[] }): Signal[] {
  const signals: Signal[] = [];
  for (const component of summary.components ?? []) {
    if (!component.status || component.status === 'operational' || component.status === 'under_maintenance') continue;
    const node = nodeAccount(component.name);
    const mainnet = /Mainnet/i.test(component.name ?? '') || node !== null;
    if (!mainnet) continue;
    if (networkWide(component.name)) {
      signals.push({ id: `hedera_status:${component.name}`, source: 'hedera_status', kind: 'outage', subjects: ['hedera'],
        severity: component.status === 'major_outage' || component.status === 'partial_outage' ? 'critical' : 'elevated',
        title: `${component.name}: ${component.status}`, rule: 'network_component_degraded', at: null });
    } else if (/Mirror Node REST API Mainnet/i.test(component.name ?? '')) {
      signals.push({ id: `hedera_status:${component.name}`, source: 'hedera_status', kind: 'outage', subjects: ['hedera'],
        severity: 'elevated', title: `${component.name}: ${component.status}`, rule: 'mirror_degraded', at: null });
    } else if (node) {
      signals.push({ id: `hedera_status:${node}`, source: 'hedera_status', kind: 'outage', subjects: ['hedera'],
        severity: 'info', title: `${component.name}: ${component.status}`, rule: 'node_degraded_avoid', at: null, node });
    }
  }
  for (const incident of summary.incidents ?? []) {
    if (incident.status === 'resolved' || incident.status === 'postmortem') continue;
    const network = (incident.components ?? []).some(component => networkWide(component.name));
    signals.push({ id: `hedera_incident:${incident.name}`, source: 'hedera_status', kind: 'outage', subjects: ['hedera'],
      severity: network && (incident.impact === 'major' || incident.impact === 'critical') ? 'critical' : 'elevated',
      title: incident.name ?? 'incident', rule: 'open_incident', at: incident.created_at ?? null });
  }
  return signals;
}

export function maintenanceSignals(list: { scheduled_maintenances?: { name?: string; status?: string; scheduled_for?: string;
  scheduled_until?: string; components?: StatusComponent[] }[] }, nowMs: number): Signal[] {
  const signals: Signal[] = [];
  for (const window of list.scheduled_maintenances ?? []) {
    const start = Date.parse(window.scheduled_for ?? '');
    const end = Date.parse(window.scheduled_until ?? '') || start + 4 * HOUR;
    if (Number.isNaN(start) || end < nowMs || window.status === 'completed') continue;
    const active = start <= nowMs;
    const network = (window.components ?? []).some(component => networkWide(component.name));
    const node = (window.components ?? []).map(component => nodeAccount(component.name)).find(Boolean) ?? null;
    const base = { source: 'hedera_status', kind: 'maintenance' as const, subjects: ['hedera'], title: window.name ?? 'maintenance',
      at: null, starts_at: new Date(start).toISOString(), ends_at: new Date(end).toISOString() };
    if (network && /deprecat/i.test(window.name ?? '')) continue;
    if (network) {
      if (active) signals.push({ ...base, id: `maintenance:${window.name}`, severity: 'critical', rule: 'network_maintenance_active' });
      else if (start - nowMs <= 24 * HOUR) signals.push({ ...base, id: `maintenance:${window.name}`, severity: 'elevated', rule: 'network_maintenance_within_24h' });
    } else if (node && start - nowMs <= 2 * HOUR) {
      signals.push({ ...base, id: `maintenance:${node}`, severity: 'info', rule: 'node_maintenance_avoid', node });
    }
  }
  return signals;
}

// Only USDC on Hedera matters to this path; other chains' incidents are kept as ignored for transparency.
export function circleSignals(summary: { components?: StatusComponent[]; incidents?: { name?: string; impact?: string;
  status?: string; created_at?: string; components?: StatusComponent[] }[] }): Signal[] {
  const signals: Signal[] = [];
  for (const component of summary.components ?? []) {
    if (!/HBAR/.test(component.name ?? '') || /Testnet|Faucet/i.test(component.name ?? '') ||
        !component.status || component.status === 'operational') continue;
    signals.push({ id: `circle:${component.name}`, source: 'circle_status', kind: 'outage', subjects: ['usdc'],
      severity: 'elevated', title: `${component.name}: ${component.status}`, rule: 'usdc_hedera_degraded', at: null });
  }
  for (const incident of summary.incidents ?? []) {
    if (incident.status === 'resolved' || incident.status === 'postmortem') continue;
    const hedera = (incident.components ?? []).some(component => /HBAR/.test(component.name ?? '') &&
      !/Testnet|Faucet/i.test(component.name ?? ''));
    signals.push({ id: `circle_incident:${incident.name}`, source: 'circle_status', kind: 'outage', subjects: ['usdc'],
      severity: hedera ? (incident.impact === 'critical' ? 'critical' : 'elevated') : 'ignored',
      title: (incident.name ?? 'incident').slice(0, 200), rule: hedera ? 'usdc_hedera_incident' : 'not_usdc_on_hedera',
      at: incident.created_at ?? null });
  }
  return signals;
}

export type PriceMoves = MarketEvents['price'];

// USDC per HBAR from the V1 pool at now, one hour ago and a day ago, as basis-point moves.
export function priceSignals(price: PriceMoves): Signal[] {
  if (!price) return [];
  const signals: Signal[] = [];
  const add = (window: string, bps: number | null, elevated: number, critical: number) => {
    if (bps === null) return;
    const size = Math.abs(bps);
    if (size < elevated) return;
    signals.push({ id: `chain:move_${window}`, source: 'chain', kind: 'market_move', subjects: ['hedera'],
      severity: size >= critical ? 'critical' : 'elevated',
      title: `HBAR/USDC ${bps > 0 ? '+' : ''}${(bps / 100).toFixed(2)}% over ${window} (SaucerSwap V1 pool)`,
      rule: `onchain_move_${window}`, at: null });
  };
  add('1h', price.move_1h_bps, 200, 1_000);
  add('24h', price.move_24h_bps, 500, 2_500);
  return signals;
}

// A headline price claim counts only if the chain moved the same way by at least half as much.
export function corroborate(signals: Signal[], price: PriceMoves) {
  return signals.map(signal => {
    const claim = /^price_claim_([+-])(\d+(?:\.\d+)?)pct_uncorroborated$/.exec(signal.rule);
    if (!claim || !price || price.move_24h_bps === null) return signal;
    const claimed = Number(claim[2]) * 100 * (claim[1] === '-' ? -1 : 1);
    const agrees = Math.sign(claimed) === Math.sign(price.move_24h_bps) && Math.abs(price.move_24h_bps) >= Math.abs(claimed) / 2;
    return agrees ? { ...signal, severity: 'elevated' as const, rule: signal.rule.replace('uncorroborated', 'corroborated_onchain') } : signal;
  });
}

export function readCalendar(path: string, nowMs: number): Signal[] {
  const entries = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(entries) || entries.length > 50) throw new Error('Calendar must be a JSON array of at most 50 events.');
  return entries.flatMap((entry, index) => {
    const start = Date.parse(entry?.starts_at);
    const end = Date.parse(entry?.ends_at ?? '') || start + HOUR;
    if (typeof entry?.title !== 'string' || Number.isNaN(start) || end < nowMs || start - nowMs > 7 * 24 * HOUR ||
        !['critical', 'elevated', 'info'].includes(entry.severity)) return [];
    const active = start <= nowMs;
    return [{ id: `calendar:${index}:${entry.title.slice(0, 40)}`, source: 'operator_calendar', kind: 'scheduled_event' as const,
      subjects: Array.isArray(entry.subjects) ? entry.subjects.filter((s: unknown) => typeof s === 'string').slice(0, 4) : [],
      severity: active ? entry.severity : (start - nowMs <= 24 * HOUR && entry.severity !== 'info' ? 'elevated' : 'info') as Severity,
      title: entry.title.slice(0, 200), rule: active ? 'calendar_event_active' : 'calendar_event_upcoming', at: null,
      starts_at: new Date(start).toISOString(), ends_at: new Date(end).toISOString() }];
  });
}

export function assessPosture(signals: Signal[], sourcesDown: string[], nowMs: number): Posture {
  const relevant = signals.filter(signal => signal.severity === 'critical' || signal.severity === 'elevated');
  const critical = relevant.filter(signal => signal.severity === 'critical');
  const statusDown = sourcesDown.some(name => name === 'hedera_status' || name === 'chain');
  const level = critical.length ? 'halt' : relevant.length || statusDown ? 'cautious' : 'normal';
  const upcoming = signals.filter(signal => (signal.rule === 'network_maintenance_within_24h' ||
    signal.rule === 'calendar_event_upcoming') && signal.severity === 'elevated' && signal.starts_at &&
    Date.parse(signal.starts_at) > nowMs).sort((a, b) => Date.parse(a.starts_at!) - Date.parse(b.starts_at!));
  return {
    level,
    reasons: [...(critical.length ? critical : relevant).map(signal => signal.rule),
      ...(statusDown ? ['event_source_unavailable'] : [])].filter((rule, i, all) => all.indexOf(rule) === i),
    overlay: level === 'cautious'
      ? { max_slippage_bps: 25, max_price_impact_bps: 25, max_quote_age_seconds: 30, intent_ttl_seconds: 30 } : {},
    defer_discretionary: level === 'cautious',
    execute_before: upcoming[0] ? { signal: upcoming[0].id, starts_at: upcoming[0].starts_at! } : null,
    avoid_nodes: [...new Set(signals.map(signal => signal.node).filter((node): node is string => !!node))].sort(),
  };
}

async function getText(read: MirrorNodeReader, url: string, timeoutMs: number) {
  const response = await read(new Request(url, { method: 'GET', credentials: 'omit', redirect: 'follow',
    headers: { 'User-Agent': 'NograOS-treasury/1 (+https://nograos.com)' }, signal: AbortSignal.timeout(timeoutMs) }));
  if (response.status !== 200 || !response.body) throw new Error('unavailable');
  const text = await readBoundedText(response.body, 1024 * 1024);
  if (text === null) throw new Error('too large');
  return text;
}

export async function readPriceMoves(read: MirrorNodeReader, nowMs: number, timeoutMs = 8_000): Promise<PriceMoves> {
  const at = async (ms: number) => {
    const blocks = JSON.parse(await getText(read, `${mainnetMirror}/api/v1/blocks?timestamp=lte:${(ms / 1000).toFixed(9)}&limit=1&order=desc`, timeoutMs));
    const number = blocks?.blocks?.[0]?.number;
    if (!Number.isSafeInteger(number)) throw new Error('block');
    const response = await read(new Request(`${mainnetMirror}/api/v1/contracts/call`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ to: route.pool, data: '0x0902f1ac', block: '0x' + number.toString(16), estimate: false }) }));
    const result = response.status === 200 ? JSON.parse(await response.text())?.result : null;
    if (typeof result !== 'string' || !/^0x[0-9a-f]{192}$/i.test(result)) throw new Error('reserves');
    const usdc = BigInt('0x' + result.slice(2, 66));
    const hbar = BigInt('0x' + result.slice(66, 130));
    if (hbar === 0n) throw new Error('reserves');
    return usdc * 10n ** 12n / hbar; // USDC atomic per HBAR tinybar, scaled by 1e12
  };
  const now = await at(nowMs);
  const [h1, h24] = await Promise.all([at(nowMs - HOUR).catch(() => null), at(nowMs - 24 * HOUR).catch(() => null)]);
  const move = (then: bigint | null) => then ? Number((now - then) * 10_000n / then) : null;
  return { now: now.toString(), h1: h1?.toString() ?? null, h24: h24?.toString() ?? null,
    move_1h_bps: move(h1), move_24h_bps: move(h24) };
}

export async function scanMarketEvents(nowMs: number, { read = fetch as MirrorNodeReader, calendar, timeoutMs = 8_000 }:
  { read?: MirrorNodeReader; calendar?: string; timeoutMs?: number } = {}): Promise<MarketEvents> {
  const sources: MarketEvents['sources'] = [];
  const tryRead = async <T>(name: string, work: () => Promise<T>) => {
    try {
      const value = await work();
      sources.push({ name, status: 'ok' });
      return value;
    } catch {
      sources.push({ name, status: 'unavailable' });
      return null;
    }
  };
  const json = (url: string) => async () => JSON.parse(await getText(read, url, timeoutMs));
  const [hedera, maintenance, circle, blog, news, price] = await Promise.all([
    tryRead('hedera_status', json(EVENT_SOURCES.hedera_status)),
    tryRead('hedera_maintenance', json(EVENT_SOURCES.hedera_maintenance)),
    tryRead('circle_status', json(EVENT_SOURCES.circle_status)),
    tryRead('hedera_blog', async () => parseRss(await getText(read, EVENT_SOURCES.hedera_blog, timeoutMs))),
    tryRead('news', async () => parseRss(await getText(read, EVENT_SOURCES.news, timeoutMs))),
    tryRead('chain', () => readPriceMoves(read, nowMs, timeoutMs)),
  ]);
  const headlines = [...(blog ?? []).map(item => classifyHeadline('hedera_blog', item, nowMs)),
    ...(news ?? []).map(item => classifyHeadline('news', item, nowMs))].filter((signal): signal is Signal => signal !== null);
  const signals = [
    ...(hedera ? hederaStatusSignals(hedera) : []),
    ...maintenanceSignals({ scheduled_maintenances: [...(hedera?.scheduled_maintenances ?? []),
      ...(maintenance?.scheduled_maintenances ?? [])].filter((item, index, all) =>
      all.findIndex(other => other.name === item.name) === index) }, nowMs),
    ...(circle ? circleSignals(circle) : []),
    ...priceSignals(price),
    ...corroborate(headlines, price),
    ...(calendar ? readCalendar(calendar, nowMs) : []),
  ];
  const unique = signals.filter((signal, index) => signals.findIndex(other => other.id === signal.id) === index).slice(0, 40);
  const down = sources.filter(source => source.status === 'unavailable').map(source => source.name);
  sources.sort((a, b) => a.name.localeCompare(b.name));
  return { scanned_at: new Date(nowMs).toISOString(), sources, price, signals: unique,
    posture: assessPosture(unique, down, nowMs) };
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const calendarIndex = args.indexOf('--calendar');
  if (command !== 'scan' || (calendarIndex >= 0 && !args[calendarIndex + 1])) {
    console.error('Usage: node treasury-events.ts scan [--calendar EVENTS.json]');
    process.exitCode = 2;
  } else {
    const events = await scanMarketEvents(Date.now(), { calendar: calendarIndex >= 0 ? args[calendarIndex + 1] : undefined });
    console.log(JSON.stringify(events, null, 2));
    process.exitCode = events.posture.level === 'halt' ? 3 : events.posture.level === 'cautious' ? 1 : 0;
  }
}
