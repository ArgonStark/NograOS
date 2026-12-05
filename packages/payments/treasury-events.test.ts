import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decideTreasury, explain, sha256, verifyEvidence } from './treasury-agent.ts';
import { readPolicy } from './treasury-decision.ts';
import {
  assessPosture, circleSignals, classifyHeadline, corroborate, EVENT_SOURCES, hederaStatusSignals, maintenanceSignals,
  macroSignals, marketSignals, parseRss, priceSignals, readCalendar, scanMarketEvents,
} from './treasury-events.ts';
import type { MarketEvents } from './treasury-events.ts';
import { submissionNodes } from './treasury-executor.ts';
import { fixtureAccount, fixtureMirror, fixtureNow, fixturePolicy } from './treasury-fixtures.ts';
import { observeTreasury } from './treasury-observer.ts';

// Every feed below is a labelled fixture; none of it is a real incident or headline.
const now = fixtureNow;
const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
const HOUR = 3_600_000;
const rss = (items: [string, number][]) => `<?xml version="1.0"?><rss><channel>${items.map(([title, offset]) =>
  `<item><title><![CDATA[${title}]]></title><link>https://example.invalid/${encodeURIComponent(title)}</link>` +
  `<pubDate>${new Date(now + offset).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;
const node = (n: number, account: number, status = 'operational') =>
  ({ name: `Node ${n} (account 0.0.${account}) | Hosted by Fixture`, status });
const network = (status = 'operational') => ({ name: 'Hedera Mainnet (v0.0.0-fixture) | Network Uptime', status });

const quiet = {
  hedera: { components: [network(), node(1, 4)], incidents: [] },
  maintenance: { scheduled_maintenances: [] },
  circle: { components: [{ name: 'USDC - HBAR - Minting/Redeeming', status: 'operational' }], incidents: [] },
  blog: rss([['Fixture: Hedera community update', -2 * HOUR]]),
  news: rss([['Fixture: HBAR could rise 1,286% says analyst', -HOUR]]),
  market_news: rss([['Fixture: Bitcoin steady as traders await data', -HOUR]]),
  crypto_news: rss([]),
  // 0.01 USDC per HBAR, the price of the flat chain fixture below.
  market_prices: { bitcoin: { usd: 1, usd_24h_change: 0.4 }, ethereum: { usd: 1, usd_24h_change: -0.8 },
    'hedera-hashgraph': { usd: 0.01, usd_24h_change: 0.1 }, 'usd-coin': { usd: 1.0001 }, tether: { usd: 0.9998 } },
  market_global: { data: { market_cap_change_percentage_24h_usd: 0.3 } },
  fear_greed: { data: [{ value: '52' }] },
  macro_calendar: [] as { title: string; country: string; date: string; impact: string }[],
};

// The V1 pool now and an hour and a day ago, as USDC and WHBAR reserves (fixture values).
function chainReader(reserves: Record<string, [bigint, bigint]>, feeds: Partial<typeof quiet> = {}, down: string[] = []) {
  const body = { ...quiet, ...feeds };
  const byBlock: Record<number, [bigint, bigint]> = { 300: reserves.now, 200: reserves.h1, 100: reserves.h24 };
  return async (request: Request) => {
    const url = request.url;
    const named = Object.entries(EVENT_SOURCES).find(([, source]) => source === url)?.[0];
    if (named && down.includes(named)) return new Response('', { status: 503 });
    if (named === 'hedera_status') return Response.json(body.hedera);
    if (named === 'hedera_maintenance') return Response.json(body.maintenance);
    if (named === 'circle_status') return Response.json(body.circle);
    if (named === 'hedera_blog') return new Response(body.blog);
    if (named === 'news') return new Response(body.news);
    if (named === 'market_news') return new Response(body.market_news);
    if (named === 'crypto_news') return new Response(body.crypto_news);
    if (named === 'market_prices' || named === 'market_global' || named === 'fear_greed' || named === 'macro_calendar') {
      return Response.json(body[named]);
    }
    if (down.includes('chain')) return new Response('', { status: 503 });
    if (url.includes('/api/v1/blocks?timestamp=lte:')) {
      const at = Number(/lte:([\d.]+)/.exec(url)![1]) * 1000;
      const number = at > now - 60_000 ? 300 : at > now - 2 * HOUR ? 200 : 100;
      return Response.json({ blocks: [{ number }] });
    }
    if (url.endsWith('/api/v1/contracts/call')) {
      const { block } = await request.json();
      const [usdc, hbar] = byBlock[Number(block)];
      const word = (value: bigint) => value.toString(16).padStart(64, '0');
      return Response.json({ result: '0x' + word(usdc) + word(hbar) + word(0n) });
    }
    return new Response('', { status: 404 });
  };
}
const flat = { now: [100_000_000_000n, 1_000_000_000_000_000n] as [bigint, bigint],
  h1: [100_000_000_000n, 1_000_000_000_000_000n] as [bigint, bigint],
  h24: [100_000_000_000n, 1_000_000_000_000_000n] as [bigint, bigint] };
const withHbar = (usd: number) => ({ ...quiet.market_prices, 'hedera-hashgraph': { usd, usd_24h_change: -8 } });
// HBAR down 8% over the day: fewer USDC per HBAR now than a day ago.
const falling = { ...flat, now: [92_000_000_000n, 1_000_000_000_000_000n] as [bigint, bigint],
  h1: [92_500_000_000n, 1_000_000_000_000_000n] as [bigint, bigint] };

test('RSS parsing keeps title, link and date and decodes CDATA and entities', () => {
  const [item] = parseRss(rss([['Fixture: Hedera &amp; SaucerSwap', -HOUR]]));
  assert.deepEqual(item, { title: 'Fixture: Hedera & SaucerSwap',
    url: 'https://example.invalid/Fixture%3A%20Hedera%20%26amp%3B%20SaucerSwap', at: iso(-HOUR).replace(/\.\d+Z$/, '.000Z') });
});

test('headlines: security on the swap path is critical, forecasts and other chains are not events', () => {
  const at = iso(-HOUR);
  const classify = (title: string, offset = -HOUR) => classifyHeadline('news', { title, url: null, at: iso(offset) }, now);
  assert.equal(classify('Fixture: SaucerSwap exploited, pools drained')?.severity, 'critical');
  assert.equal(classify('Fixture: Bonzo Finance exploit under investigation')?.severity, 'elevated');
  assert.equal(classify('Fixture: USDC briefly loses peg')?.rule, 'usdc_depeg_headline');
  assert.equal(classify('Fixture: Ethereum bridge hacked'), null);
  assert.equal(classify('Fixture: HBAR could rise 1,286% says analyst'), null);
  assert.equal(classify('Fixture: SaucerSwap hacked', -72 * HOUR), null);
  const claim = classify('Fixture: Why is Hedera price down 7.8% today?')!;
  assert.deepEqual([claim.severity, claim.rule, claim.at], ['info', 'price_claim_-7.8pct_uncorroborated', at]);
  const price = { now: '1', h1: '1', h24: '1', move_1h_bps: -100, move_24h_bps: -668 };
  assert.equal(corroborate([claim], price)[0].rule, 'price_claim_-7.8pct_corroborated_onchain');
  assert.equal(corroborate([claim], price)[0].severity, 'elevated');
  // A claimed fall the chain does not show stays an unconfirmed claim.
  assert.equal(corroborate([claim], { ...price, move_24h_bps: 120 })[0].severity, 'info');
});

test('status pages: degraded nodes are avoided, the network component halts, other chains are ignored', () => {
  const nodes = hederaStatusSignals({ components: [network(), node(11, 14, 'partial_outage')] });
  assert.deepEqual(nodes.map(s => [s.severity, s.rule, s.node]), [['info', 'node_degraded_avoid', '0.0.14']]);
  assert.equal(hederaStatusSignals({ components: [network('major_outage')] })[0].severity, 'critical');
  const circle = circleSignals({ components: [{ name: 'USDC - TRON - Minting', status: 'major_outage' }],
    incidents: [{ name: 'Fixture: Noble network outage', impact: 'major', status: 'investigating',
      components: [{ name: 'USDC - Noble - Transfers' }] }] });
  assert.deepEqual(circle.map(s => [s.severity, s.rule]), [['ignored', 'not_usdc_on_hedera']]);
  assert.equal(circleSignals({ components: [{ name: 'USDC - HBAR - Minting/Redeeming', status: 'degraded_performance' }] })[0]
    .severity, 'elevated');
});

test('maintenance: a network window within a day asks to act before it; an active one halts', () => {
  const window = (start: number, components = [network()]) => ({ scheduled_maintenances: [{ name: 'Fixture upgrade',
    status: 'scheduled', scheduled_for: iso(start), scheduled_until: iso(start + HOUR), components }] });
  const soon = maintenanceSignals(window(3 * HOUR), now);
  assert.deepEqual(soon.map(s => [s.severity, s.rule]), [['elevated', 'network_maintenance_within_24h']]);
  const posture = assessPosture(soon, [], now);
  assert.equal(posture.level, 'cautious');
  assert.deepEqual(posture.execute_before, { signal: soon[0].id, starts_at: iso(3 * HOUR) });
  assert.equal(maintenanceSignals(window(-HOUR / 2), now)[0].severity, 'critical');
  assert.deepEqual(maintenanceSignals(window(3 * 24 * HOUR), now), []);
  assert.deepEqual(maintenanceSignals(window(HOUR, [node(26, 29)]), now).map(s => s.node), ['0.0.29']);
});

test('on-chain moves: 2% in an hour or 5% in a day is elevated, 10% or 25% halts', () => {
  const signals = priceSignals({ now: '1', h1: '1', h24: '1', move_1h_bps: -1_200, move_24h_bps: -600 });
  assert.deepEqual(signals.map(s => [s.rule, s.severity]), [['onchain_move_1h', 'critical'], ['onchain_move_24h', 'elevated']]);
  assert.deepEqual(priceSignals({ now: '1', h1: '1', h24: '1', move_1h_bps: 150, move_24h_bps: -400 }), []);
});

test('scan: a quiet market is normal; a corroborated fall is cautious; a missing source is never silent', async () => {
  const calm = await scanMarketEvents(now, { read: chainReader(flat) });
  assert.equal(calm.posture.level, 'normal');
  assert.deepEqual(calm.price, { now: '100000000', h1: '100000000', h24: '100000000', move_1h_bps: 0, move_24h_bps: 0 });
  assert.ok(calm.sources.every(source => source.status === 'ok'));

  const fall = await scanMarketEvents(now, { read: chainReader(falling, {
    news: rss([['Fixture: Why is Hedera price down 7.8% today?', -HOUR]]), market_prices: withHbar(0.0092),
    hedera: { components: [network(), node(11, 14, 'partial_outage')], incidents: [] } }) });
  assert.equal(fall.posture.level, 'cautious');
  assert.deepEqual(fall.posture.reasons, ['onchain_move_24h', 'price_claim_-7.8pct_corroborated_onchain']);
  assert.deepEqual(fall.posture.avoid_nodes, ['0.0.14']);
  assert.equal(fall.posture.defer_discretionary, true);

  const blind = await scanMarketEvents(now, { read: chainReader(flat, {}, ['hedera_status']) });
  assert.deepEqual([blind.posture.level, blind.posture.reasons], ['cautious', ['event_source_unavailable']]);

  const hack = await scanMarketEvents(now, { read: chainReader(flat, {
    news: rss([['Fixture: SaucerSwap exploited in flash-loan attack', -HOUR]]) }) });
  assert.deepEqual([hack.posture.level, hack.posture.reasons], ['halt', ['security_incident_headline']]);
});

const amounts = ['5000000000', '10000000000'];
async function decideWith(events: MarketEvents | null, target?: string, at = now) {
  const { read } = fixtureMirror({});
  const policy = readPolicy(JSON.stringify(fixturePolicy));
  const observation = await observeTreasury(fixtureAccount, amounts, undefined, read, 8_000,
    { targetUsdcAtomic: target, slippageBps: policy.max_slippage_bps });
  return decideTreasury(policy, fixtureAccount, amounts, observation, 'fixture', at, { events });
}
const scanned = async (feeds: Partial<typeof quiet> = {}, reserves = flat) =>
  scanMarketEvents(now - 1_000, { read: chainReader(reserves, feeds) });

test('decision: a halt holds every swap, and the evidence hash covers the market events', async () => {
  const halt = await scanned({ news: rss([['Fixture: SaucerSwap exploited in flash-loan attack', -HOUR]]) });
  const evidence = await decideWith(halt, '11000000');
  assert.equal(evidence.report.decision, 'hold');
  assert.ok(evidence.report.reasons.includes('market_event_halt'));
  assert.deepEqual((evidence.report.options[0] as { reasons: string[] }).reasons, ['market_event_halt']);
  assert.ok(verifyEvidence(evidence));
  const tampered = structuredClone(evidence);
  tampered.report.market_events!.posture.level = 'normal';
  assert.equal(verifyEvidence(tampered), false);
  assert.match(explain(evidence), /Market: HALT \(security_incident_headline\)/);
});

test('decision: a cautious market defers a discretionary swap but still covers a real shortfall, tighter', async () => {
  const cautious = await scanned({ news: rss([['Fixture: Why is Hedera price down 7.8% today?', -HOUR]]),
    market_prices: withHbar(0.0092) }, falling);
  const deferred = await decideWith(cautious);
  assert.equal(deferred.report.decision, 'hold');
  assert.ok(deferred.report.reasons.includes('deferred_by_market_events'));

  const plain = await decideWith(null, '11000000');
  const needed = await decideWith(cautious, '11000000');
  assert.equal(needed.report.decision, 'proposal');
  assert.ok(needed.report.reasons.includes('tightened_by_market_events'));
  assert.equal(needed.report.effective_policy!.max_slippage_bps, 25);
  assert.equal(needed.report.operator_policy.max_slippage_bps, 50);
  assert.ok(BigInt(needed.report.intent!.minimum_out_usdc_atomic) > BigInt(plain.report.intent!.minimum_out_usdc_atomic));
  assert.equal(needed.report.intent_sha256, sha256(needed.report.intent));
});

test('decision: before a known network event, a real shortfall is executed now', async () => {
  const events = await scanned({ maintenance: { scheduled_maintenances: [{ name: 'Fixture network upgrade',
    status: 'scheduled', scheduled_for: iso(3 * HOUR), scheduled_until: iso(4 * HOUR), components: [network()] }] } });
  const evidence = await decideWith(events, '11000000');
  assert.equal(evidence.report.decision, 'proposal');
  assert.ok(evidence.report.reasons.includes('execute_before_event'));
  assert.match(explain(evidence), /next known event: maintenance:Fixture network upgrade/);
});

test('decision: old market events block the swap instead of being trusted', async () => {
  const events = await scanned();
  const evidence = await decideWith(events, '11000000', now + 11 * 60_000);
  assert.ok(evidence.report.options.some(o => (o as { reasons: string[] }).reasons.includes('market_events_stale')));
});

test('submission avoids nodes the status page reports degraded', () => {
  assert.deepEqual(submissionNodes(), ['0.0.3', '0.0.4', '0.0.5']);
  assert.deepEqual(submissionNodes(['0.0.4']), ['0.0.3', '0.0.5', '0.0.6']);
});

test('operator calendar: a known event within a day asks to act before it; malformed entries are dropped', () => {
  const signals = readCalendar(fileURLToPath(new URL('./examples/treasury-events-calendar.example.json', import.meta.url)), now);
  assert.deepEqual(signals.map(s => [s.severity, s.rule, s.starts_at]),
    [['elevated', 'calendar_event_upcoming', '2027-01-15T14:00:00.000Z']]);
  assert.deepEqual(assessPosture(signals, [], now).execute_before, { signal: signals[0].id, starts_at: '2027-01-15T14:00:00.000Z' });
});

test('a calendar remains bound to decision evidence when it emits no events', async () => {
  const calendar = fileURLToPath(new URL('./examples/treasury-events-calendar.example.json', import.meta.url));
  const upcoming = await scanMarketEvents(now, { read: chainReader(flat), calendar });
  const historical = await scanMarketEvents(now + 7 * 24 * HOUR, { read: chainReader(flat), calendar });
  assert.match(upcoming.operator_calendar_sha256!, /^[a-f0-9]{64}$/);
  assert.equal(upcoming.operator_calendar_sha256, historical.operator_calendar_sha256);
  assert.equal(historical.signals.some(signal => signal.source === 'operator_calendar'), false);
  assert.equal((await scanMarketEvents(now, { read: chainReader(flat) })).operator_calendar_sha256, undefined);
});

test('whole market: Bitcoin, Ether and total value moves, stablecoin pegs, sentiment and pool drift', () => {
  const calm = { btc_24h_pct: 1, eth_24h_pct: -2, hbar_24h_pct: 0, hbar_usd: 0.01, usdc_usd: 1, usdt_usd: 1,
    total_cap_24h_pct: 0.5, fear_greed: 50 };
  const pool = { now: '100000000', h1: null, h24: null, move_1h_bps: null, move_24h_bps: null };
  assert.deepEqual(marketSignals(calm, pool), []);
  const crash = marketSignals({ ...calm, btc_24h_pct: -15.4, eth_24h_pct: -16.5, total_cap_24h_pct: -15.3, fear_greed: 9 }, pool);
  assert.deepEqual(crash.map(s => [s.rule, s.severity]), [['market_move_bitcoin_24h', 'elevated'],
    ['market_move_ethereum_24h', 'elevated'], ['market_move_crypto_market_24h', 'elevated'], ['extreme_fear', 'elevated']]);
  assert.equal(assessPosture(crash, [], now).level, 'cautious');
  assert.deepEqual(marketSignals({ ...calm, btc_24h_pct: -30 }, pool).map(s => s.severity), ['critical']);
  assert.deepEqual(marketSignals({ ...calm, usdc_usd: 0.97 }, pool).map(s => [s.rule, s.severity]), [['usdc_depeg', 'critical']]);
  assert.deepEqual(marketSignals({ ...calm, usdc_usd: 0.994 }, pool).map(s => s.rule), ['usdc_off_peg']);
  assert.deepEqual(marketSignals({ ...calm, usdt_usd: 0.98 }, pool).map(s => [s.rule, s.severity]), [['usdt_off_peg', 'elevated']]);
  assert.deepEqual(marketSignals({ ...calm, fear_greed: 20 }, pool).map(s => s.severity), ['info']);
  // The pool 5% above the market price of HBAR: someone is about to arbitrage it, or it is thin.
  assert.deepEqual(marketSignals({ ...calm, hbar_usd: 0.0095 }, pool).map(s => [s.rule, s.severity]),
    [['pool_off_market', 'elevated']]);
  assert.deepEqual(marketSignals({ ...calm, hbar_usd: 0.008 }, pool).map(s => s.severity), ['critical']);
});

test('market headlines: exchange hacks and stablecoin depegs elsewhere are elevated, claims need the market to agree', () => {
  const classify = (title: string) => classifyHeadline('market_news', { title, url: null, at: iso(-HOUR) }, now);
  assert.deepEqual([classify('Fixture: Binance hot wallet hacked')?.rule, classify('Fixture: Binance hot wallet hacked')?.severity],
    ['market_security_headline', 'elevated']);
  assert.equal(classify('Fixture: quantum computers could attack Bitcoin wallets'), null);
  assert.equal(classify('Fixture: Tether loses peg in heavy selling')?.rule, 'stablecoin_depeg_headline');
  assert.equal(classify('Fixture: Bitcoin up 2% in quiet trading'), null);
  const claim = classify('Fixture: Bitcoin plunges 13.8% to $41,399')!;
  assert.equal(claim.rule, 'market_claim_-13.8pct_uncorroborated');
  const market = { btc_24h_pct: -15.4, eth_24h_pct: null, hbar_24h_pct: null, hbar_usd: null, usdc_usd: null, usdt_usd: null,
    total_cap_24h_pct: null, fear_greed: null };
  assert.equal(corroborate([claim], null, market)[0].rule, 'market_claim_-13.8pct_corroborated_by_market');
  assert.equal(corroborate([claim], null, { ...market, btc_24h_pct: -2 })[0].severity, 'info');
});

test('macro calendar: a high-impact US release within a day asks to act first, its release window halts', () => {
  const release = (offset: number, impact = 'High', country = 'USD') =>
    [{ title: 'CPI m/m', country, impact, date: new Date(now + offset).toISOString() }];
  const soon = macroSignals(release(5 * HOUR), now, []);
  assert.deepEqual(soon.map(s => [s.rule, s.severity, s.title]), [['macro_event_within_24h', 'elevated', 'USD CPI m/m']]);
  assert.deepEqual(assessPosture(soon, [], now).execute_before?.starts_at, iso(5 * HOUR));
  assert.equal(macroSignals(release(10 * 60_000), now, [])[0].rule, 'macro_release_window');
  assert.equal(macroSignals(release(-20 * 60_000), now, [])[0].severity, 'critical');
  assert.deepEqual(macroSignals(release(-HOUR), now, []), []);
  assert.deepEqual(macroSignals(release(HOUR, 'Medium'), now, []), []);
  assert.deepEqual(macroSignals(release(HOUR, 'High', 'EUR'), now, []), []);
  assert.deepEqual(macroSignals(null, now, [iso(3 * 24 * HOUR)]).map(s => [s.title, s.severity]),
    [['FOMC rate decision', 'info']]);
});

test('scan: a market-wide crash makes the treasury cautious even when Hedera itself is quiet', async () => {
  const crash = await scanMarketEvents(now, { read: chainReader(flat, {
    market_prices: { ...quiet.market_prices, bitcoin: { usd: 1, usd_24h_change: -15 } },
    market_global: { data: { market_cap_change_percentage_24h_usd: -14 } }, fear_greed: { data: [{ value: '9' }] },
    crypto_news: rss([['Fixture: Bitcoin plunges 13.8% as sell-off deepens', -HOUR]]) }) });
  assert.equal(crash.posture.level, 'cautious');
  assert.deepEqual(crash.posture.reasons, ['market_move_bitcoin_24h', 'market_move_crypto_market_24h', 'extreme_fear',
    'market_claim_-13.8pct_corroborated_by_market']);
  assert.equal(crash.market!.fear_greed, 9);
  const blind = await scanMarketEvents(now, { read: chainReader(flat, {}, ['market_prices']) });
  assert.deepEqual(blind.posture.reasons, ['event_source_unavailable']);
});
