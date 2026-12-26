'use strict';
/**
 * Live engine (v3): a server cycle that refreshes quotes for everything
 * Jeff holds/watches, evaluates working orders + alert rules against live
 * prices, snapshots the equity curve, and pushes it all to the UI over
 * Server-Sent Events (/api/stream). Freshness is always labelled — the UI
 * shows LIVE only when a cycle completed recently, STALE otherwise.
 */
const { db } = require('./db');
const feeds = require('./feeds');
const paper = require('./paper');
const orders = require('./orders');
const pro = require('./pro');

const clients = new Set();
let lastCycle = null;
let cycleTimer = null;
let cycling = false;

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) { try { res.write(payload); } catch { clients.delete(res); } }
}

function sseHandler(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(`event: hello\ndata: ${JSON.stringify({ ts: Date.now(), lastCycleTs: lastCycle?.ts || null, paperOnly: true })}\n\n`);
  clients.add(res);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 25_000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

async function watchedSymbols() {
  const set = new Set();
  for (const p of db.prepare('SELECT symbol FROM positions').all()) set.add(p.symbol);
  for (const i of db.prepare('SELECT symbol FROM watchlist_items').all()) set.add(i.symbol);
  for (const p of db.prepare('SELECT symbol FROM picks').all()) set.add(p.symbol);
  return [...set].slice(0, 48);
}

async function cycle() {
  if (cycling) return lastCycle;
  cycling = true;
  try {
    const symbols = await watchedSymbols();
    const quotes = {};
    for (const sym of symbols) {
      try { const q = await feeds.getQuote(sym); quotes[sym] = { price: q.price, pct24h: q.pct24h, source: q.source, asOf: q.asOf }; }
      catch { quotes[sym] = { price: null, error: 'unavailable' }; }
    }
    const fills = await orders.evaluateOrders().catch(() => []);
    // Alert rules: only pay for grade/earnings context when such rules exist.
    const kinds = new Set(db.prepare('SELECT DISTINCT kind FROM alert_rules WHERE active = 1').all().map(r => r.kind));
    const ctx = {};
    if (kinds.has('grade_change')) {
      ctx.gradesFn = async (symbol) => {
        try {
          const utility = require('./utility');
          const board = await utility.evaluateBoard();
          const row = [...(board.picks || []), ...(board.evaluated || [])].find(r => r.symbol === symbol);
          return row ? { grade: row.grade, gradeScore: row.gradeScore } : null;
        } catch { return null; }
      };
    }
    if (kinds.has('earnings_within')) {
      ctx.earningsFn = async () => feeds.getEarnings().catch(() => ({ available: false, rows: [] }));
    }
    const fired = await pro.evaluateAlertRules(ctx).catch(() => []);
    await pro.snapshotEquity().catch(() => null);
    const pf = await paper.portfolio().catch(() => null);
    lastCycle = {
      ts: Date.now(), quotes, fills, fired,
      equity: pf ? pf.equity : null, cash: pf ? pf.cash : null,
      feeds: feeds.feedHealth, market: feeds.marketStatus(),
    };
    broadcast('tick', lastCycle);
    if (fills.length) broadcast('fills', fills);
    if (fired.length) broadcast('alerts', fired);
    return lastCycle;
  } finally { cycling = false; }
}

function start() {
  const sec = Math.max(20, Number(process.env.LIVE_CYCLE_SEC || 60));
  setTimeout(() => cycle().catch(e => console.error('[live] cycle failed:', e.message)), 4000);
  cycleTimer = setInterval(() => cycle().catch(e => console.error('[live] cycle failed:', e.message)), sec * 1000);
  console.log(`[live] SSE cycle every ${sec}s`);
}

function freshness() {
  feeds.freefeeds.syncConfigHealth(feeds.feedHealth);
  return {
    asOf: Date.now(),
    lastCycleTs: lastCycle?.ts || null,
    cycleAgeSec: lastCycle ? Math.round((Date.now() - lastCycle.ts) / 1000) : null,
    live: !!lastCycle && Date.now() - lastCycle.ts < 150_000,
    feeds: feeds.feedHealth,
    coinbaseWs: feeds.freefeeds.wsStatus(),
    sseClients: clients.size,
    note: 'Free data stack (v4): crypto quotes run Coinbase (keyless, optional websocket ticker) -> Kraken -> Alpaca (if keyed) -> CoinGecko; stocks run Alpaca (free Basic keys, IEX) when configured, else Yahoo. Prices update on each feed\'s cache cadence (60s markets, 5m history); the LIVE badge means the server cycle is running, not exchange-grade streaming.',
  };
}

module.exports = { sseHandler, cycle, start, freshness, getLastCycle: () => lastCycle, broadcast };
