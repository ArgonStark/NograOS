// Market events agent: reads public status pages, Hedera and crypto-market news, market-wide prices,
// stablecoin pegs, sentiment, the macro calendar, an optional operator calendar and the on-chain HBAR
// price, and turns them into a risk posture for the treasury agent. It never trades;
// it can only tighten limits, defer discretionary swaps, halt swaps or ask to act before a known event.
import { createHash } from 'node:crypto';
import { readEstimateFile } from './read-estimate-file.ts';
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
  market_news: 'https://news.google.com/rss/search?q=bitcoin%20OR%20%22crypto%20market%22%20OR%20stablecoin%20OR%20%22exchange%20hack%22&hl=en-US&gl=US&ceid=US:en',
  crypto_news: 'https://cointelegraph.com/rss',
  market_prices: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,hedera-hashgraph,usd-coin,tether&vs_currencies=usd&include_24hr_change=true',
  market_global: 'https://api.coingecko.com/api/v3/global',
  fear_greed: 'https://api.alternative.me/fng/?limit=1',
  macro_calendar: 'https://nfs.faireconomy.media/ff_calendar_thisweek.json',
} as const;

// FOMC rate decisions (statement at 14:00 New York time), from federalreserve.gov/monetarypolicy/fomccalendars.htm
// as published on 2026-11-18. Dates are tentative until confirmed at the preceding meeting.
export const FOMC_DECISIONS = [
  '2026-12-09T19:00:00Z', '2027-01-27T19:00:00Z', '2027-03-17T18:00:00Z', '2027-04-28T18:00:00Z',
  '2027-06-09T18:00:00Z', '2027-07-28T18:00:00Z', '2027-09-15T18:00:00Z', '2027-10-27T18:00:00Z', '2027-11-17T19:00:00Z',
];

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
// Crypto-wide context: 24 h moves in percent, stablecoin prices in USD, Fear & Greed 0–100.
export type MarketSnapshot = {
  btc_24h_pct: number | null; eth_24h_pct: number | null; hbar_24h_pct: number | null; hbar_usd: number | null;
  usdc_usd: number | null; usdt_usd: number | null; total_cap_24h_pct: number | null; fear_greed: number | null;
};
export type MarketEvents = {
  scanned_at: string;
  operator_calendar_sha256?: string;
  market: MarketSnapshot | null;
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
  ['bitcoin', /\b(bitcoin|btc)\b/i],
  ['ethereum', /\b(ethereum|ether|eth)\b/i],
  ['crypto_market', /\bcrypto(currenc(y|ies))?\b|\bdigital assets?\b/i],
  ['stablecoin', /\b(stablecoins?|tether|usdt)\b/i],
  ['exchange', /\b(binance|coinbase|kraken|okx|bybit|bitfinex|upbit)\b/i],
];
// Subjects whose price is read from the market snapshot rather than the SaucerSwap pool.
const MARKET_WIDE = ['bitcoin', 'ethereum', 'crypto_market'];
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
  const speculative = SPECULATIVE.test(item.title);
  if (SECURITY.test(item.title) && age <= SECURITY_WINDOW) {
    if (onPath || subjects.includes('bonzo')) {
      return { ...base, id: id('security'), kind: 'security', severity: onPath ? 'critical' : 'elevated', rule: 'security_incident_headline' };
    }
    // An exchange or stablecoin hack elsewhere spreads through liquidity and sentiment, not through this path.
    if (!speculative && subjects.some(subject => subject === 'exchange' || subject === 'stablecoin')) {
      return { ...base, id: id('security'), kind: 'security', severity: 'elevated', rule: 'market_security_headline' };
    }
  }
  if (DEPEG.test(item.title) && age <= SECURITY_WINDOW && !speculative) {
    if (subjects.includes('usdc')) return { ...base, id: id('depeg'), kind: 'depeg', severity: 'critical', rule: 'usdc_depeg_headline' };
    if (subjects.includes('stablecoin')) {
      return { ...base, id: id('depeg'), kind: 'depeg', severity: 'elevated', rule: 'stablecoin_depeg_headline' };
    }
  }
  if (age > NEWS_WINDOW) return null;
  if (OUTAGE.test(item.title) && subjects.includes('hedera')) {
    return { ...base, id: id('outage'), kind: 'outage', severity: 'elevated', rule: 'outage_headline' };
  }
  const move = MOVE.exec(item.title)?.groups;
  if (move && !speculative) {
    const sign = /^(down|drop|fell|fall|plung|crash|slid|slump|tumbl)/i.test(move.verb) ? '-' : '+';
    if (subjects.includes('hedera')) {
      return { ...base, id: id('move'), kind: 'market_move', severity: 'info', rule: `price_claim_${sign}${move.pct}pct_uncorroborated` };
    }
    if (subjects.some(subject => MARKET_WIDE.includes(subject)) && Number(move.pct) >= 5) {
      return { ...base, id: id('move'), kind: 'market_move', severity: 'info', rule: `market_claim_${sign}${move.pct}pct_uncorroborated` };
    }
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

// A headline price claim counts only if the data moved the same way by at least half as much: HBAR claims
// against the SaucerSwap pool, market-wide claims against Bitcoin's 24 h move.
export function corroborate(signals: Signal[], price: PriceMoves, market: MarketSnapshot | null = null) {
  return signals.map(signal => {
    const claim = /^(price|market)_claim_([+-])(\d+(?:\.\d+)?)pct_uncorroborated$/.exec(signal.rule);
    if (!claim) return signal;
    const observed = claim[1] === 'price' ? price?.move_24h_bps ?? null
      : market?.btc_24h_pct == null ? null : Math.round(market.btc_24h_pct * 100);
    if (observed === null) return signal;
    const claimed = Number(claim[3]) * 100 * (claim[2] === '-' ? -1 : 1);
    const agrees = Math.sign(claimed) === Math.sign(observed) && Math.abs(observed) >= Math.abs(claimed) / 2;
    return agrees ? { ...signal, severity: 'elevated' as const,
      rule: signal.rule.replace('uncorroborated', claim[1] === 'price' ? 'corroborated_onchain' : 'corroborated_by_market') } : signal;
  });
}

const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;

export function readMarketSnapshot(prices: any, global: any, fearGreed: any): MarketSnapshot | null {
  if (!prices && !global && !fearGreed) return null;
  const fg = Number(fearGreed?.data?.[0]?.value);
  return {
    btc_24h_pct: finite(prices?.bitcoin?.usd_24h_change), eth_24h_pct: finite(prices?.ethereum?.usd_24h_change),
    hbar_24h_pct: finite(prices?.['hedera-hashgraph']?.usd_24h_change), hbar_usd: finite(prices?.['hedera-hashgraph']?.usd),
    usdc_usd: finite(prices?.['usd-coin']?.usd), usdt_usd: finite(prices?.tether?.usd),
    total_cap_24h_pct: finite(global?.data?.market_cap_change_percentage_24h_usd),
    fear_greed: Number.isInteger(fg) && fg >= 0 && fg <= 100 ? fg : null,
  };
}

// Market-wide stress: big moves in Bitcoin, Ether or total market value, stablecoins off their peg, extreme
// sentiment, and the SaucerSwap pool drifting away from the market price of HBAR.
export function marketSignals(market: MarketSnapshot | null, price: PriceMoves): Signal[] {
  if (!market) return [];
  const signals: Signal[] = [];
  const push = (rule: string, severity: Severity, title: string, subjects: string[], kind: Signal['kind'] = 'market_move') =>
    signals.push({ id: `market:${rule}`, source: 'market', kind, severity, subjects, title, rule, at: null });
  const pct = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
  for (const [name, value, subject] of [['BTC', market.btc_24h_pct, 'bitcoin'], ['ETH', market.eth_24h_pct, 'ethereum'],
    ['Crypto market cap', market.total_cap_24h_pct, 'crypto_market']] as const) {
    if (value === null || Math.abs(value) < 5) continue;
    push(`market_move_${subject}_24h`, Math.abs(value) >= 25 ? 'critical' : 'elevated', `${name} ${pct(value)} over 24h`, [subject]);
  }
  const peg = (value: number | null) => value === null ? null : Math.abs(1 - value) * 100;
  const usdc = peg(market.usdc_usd);
  if (usdc !== null && usdc >= 0.5) {
    push(usdc >= 2 ? 'usdc_depeg' : 'usdc_off_peg', usdc >= 2 ? 'critical' : 'elevated',
      `USDC at $${market.usdc_usd!.toFixed(4)}`, ['usdc'], 'depeg');
  }
  const usdt = peg(market.usdt_usd);
  if (usdt !== null && usdt >= 1) {
    push(usdt >= 5 ? 'usdt_depeg' : 'usdt_off_peg', usdt >= 5 ? 'critical' : 'elevated',
      `USDT at $${market.usdt_usd!.toFixed(4)}`, ['stablecoin'], 'depeg');
  }
  if (market.fear_greed !== null && (market.fear_greed <= 25 || market.fear_greed >= 75)) {
    const extreme = market.fear_greed <= 10 || market.fear_greed >= 90;
    push(market.fear_greed <= 25 ? 'extreme_fear' : 'extreme_greed', extreme ? 'elevated' : 'info',
      `Fear & Greed index ${market.fear_greed}`, ['crypto_market']);
  }
  // The pool's HBAR price against the market's: a large gap means a stale, thin or manipulated pool.
  if (price && market.hbar_usd && market.usdc_usd) {
    const pool = Number(price.now) / 1e10;
    const reference = market.hbar_usd / market.usdc_usd;
    const gap = Math.abs(pool - reference) / reference * 100;
    if (gap >= 3) {
      push('pool_off_market', gap >= 10 ? 'critical' : 'elevated',
        `SaucerSwap HBAR ${pool.toFixed(5)} vs market ${reference.toFixed(5)} USDC (${gap.toFixed(1)}% apart)`, ['hedera', 'saucerswap']);
    }
  }
  return signals;
}

// High-impact US releases (FOMC, CPI, payrolls) move every risk asset at once.
export function macroSignals(calendar: { title?: string; country?: string; date?: string; impact?: string }[] | null,
  nowMs: number, fomc: readonly string[] = FOMC_DECISIONS): Signal[] {
  const events = [
    ...(calendar ?? []).filter(event => event.country === 'USD' && event.impact === 'High')
      .map(event => ({ source: 'macro_calendar', title: `USD ${event.title ?? 'release'}`, start: Date.parse(event.date ?? '') })),
    ...fomc.map(at => ({ source: 'fomc_schedule', title: 'FOMC rate decision', start: Date.parse(at) })),
  ];
  return events.flatMap(event => {
    if (Number.isNaN(event.start)) return [];
    const until = event.start - nowMs;
    if (until < -30 * 60_000 || until > 7 * 24 * HOUR) return [];
    const [severity, rule]: [Severity, string] = until <= 15 * 60_000 ? ['critical', 'macro_release_window']
      : until <= 24 * HOUR ? ['elevated', 'macro_event_within_24h'] : ['info', 'macro_event_upcoming'];
    const starts = new Date(event.start).toISOString();
    return [{ id: `${event.source}:${starts}:${event.title.slice(0, 40)}`, source: event.source, kind: 'scheduled_event' as const,
      severity, subjects: ['macro'], title: event.title.slice(0, 200), rule, at: null, starts_at: starts,
      ends_at: new Date(event.start + 30 * 60_000).toISOString() }];
  });
}

export function readCalendar(path: string, nowMs: number): Signal[] {
  return calendarSignals(readEstimateFile(path), nowMs);
}

function calendarSignals(contents: string, nowMs: number): Signal[] {
  const entries = JSON.parse(contents);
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
  const statusDown = sourcesDown.some(name => name === 'hedera_status' || name === 'chain' || name === 'market_prices');
  const level = critical.length ? 'halt' : relevant.length || statusDown ? 'cautious' : 'normal';
  const upcoming = signals.filter(signal => (signal.rule === 'network_maintenance_within_24h' ||
    signal.rule === 'macro_event_within_24h' ||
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
  const rss = (url: string) => async () => parseRss(await getText(read, url, timeoutMs));
  const [hedera, maintenance, circle, blog, news, marketNews, cryptoNews, prices, global, fearGreed, macro, price] = await Promise.all([
    tryRead('hedera_status', json(EVENT_SOURCES.hedera_status)),
    tryRead('hedera_maintenance', json(EVENT_SOURCES.hedera_maintenance)),
    tryRead('circle_status', json(EVENT_SOURCES.circle_status)),
    tryRead('hedera_blog', rss(EVENT_SOURCES.hedera_blog)),
    tryRead('news', rss(EVENT_SOURCES.news)),
    tryRead('market_news', rss(EVENT_SOURCES.market_news)),
    tryRead('crypto_news', rss(EVENT_SOURCES.crypto_news)),
    tryRead('market_prices', json(EVENT_SOURCES.market_prices)),
    tryRead('market_global', json(EVENT_SOURCES.market_global)),
    tryRead('fear_greed', json(EVENT_SOURCES.fear_greed)),
    tryRead('macro_calendar', async () => {
      const list = JSON.parse(await getText(read, EVENT_SOURCES.macro_calendar, timeoutMs));
      if (!Array.isArray(list)) throw new Error('calendar');
      return list as { title?: string; country?: string; date?: string; impact?: string }[];
    }),
    tryRead('chain', () => readPriceMoves(read, nowMs, timeoutMs)),
  ]);
  const market = readMarketSnapshot(prices, global, fearGreed);
  const headlines = ([['hedera_blog', blog], ['news', news], ['market_news', marketNews], ['crypto_news', cryptoNews]] as const)
    .flatMap(([name, items]) => (items ?? []).map(item => classifyHeadline(name, item, nowMs)))
    .filter((signal): signal is Signal => signal !== null)
    // The same story from several outlets counts once.
    .filter((signal, index, all) => all.findIndex(other => other.rule === signal.rule &&
      other.title.slice(0, 30).toLowerCase() === signal.title.slice(0, 30).toLowerCase()) === index);
  const calendarContents = calendar === undefined ? undefined : readEstimateFile(calendar);
  const signals = [
    ...(hedera ? hederaStatusSignals(hedera) : []),
    ...maintenanceSignals({ scheduled_maintenances: [...(hedera?.scheduled_maintenances ?? []),
      ...(maintenance?.scheduled_maintenances ?? [])].filter((item, index, all) =>
      all.findIndex(other => other.name === item.name) === index) }, nowMs),
    ...(circle ? circleSignals(circle) : []),
    ...priceSignals(price),
    ...marketSignals(market, price),
    ...macroSignals(macro, nowMs),
    ...corroborate(headlines, price, market),
    ...(calendarContents === undefined ? [] : calendarSignals(calendarContents, nowMs)),
  ];
  const rank: Record<Severity, number> = { critical: 0, elevated: 1, info: 2, ignored: 3 };
  const unique = signals.filter((signal, index) => signals.findIndex(other => other.id === signal.id) === index)
    .sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, 40);
  const down = sources.filter(source => source.status === 'unavailable').map(source => source.name);
  sources.sort((a, b) => a.name.localeCompare(b.name));
  const calendarEvidence = calendarContents === undefined ? {}
    : { operator_calendar_sha256: createHash('sha256').update(calendarContents).digest('hex') };
  return { scanned_at: new Date(nowMs).toISOString(), ...calendarEvidence, market, sources, price, signals: unique,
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
