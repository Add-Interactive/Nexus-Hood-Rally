'use strict';
/**
 * Live market-data feeds. Keyless, real data only — never fabricated.
 *  - Crypto: CoinGecko public API (markets, market_chart, ohlc)
 *  - Stocks: Yahoo Finance chart API (query1.finance.yahoo.com), Stooq CSV as fallback quote
 * Responses are cached; feed health is tracked so the UI can mark data STALE honestly.
 */
const universe = require('../data/robinhood-universe.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const cache = new Map(); // key -> { ts, ttl, data }
const feedHealth = {
  coingecko: { ok: null, lastOk: null, lastError: null },
  yahoo: { ok: null, lastOk: null, lastError: null },
  stooq: { ok: null, lastOk: null, lastError: null },
};

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < hit.ttl) return hit.data;
  return null;
}
function cacheSet(key, ttl, data) { cache.set(key, { ts: Date.now(), ttl, data }); return data; }

async function fetchJson(url, feed, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (feedHealth[feed]) { feedHealth[feed].ok = true; feedHealth[feed].lastOk = Date.now(); feedHealth[feed].lastError = null; }
    return data;
  } catch (err) {
    if (feedHealth[feed]) { feedHealth[feed].ok = false; feedHealth[feed].lastError = String(err.message || err); }
    throw err;
  } finally { clearTimeout(t); }
}

const cryptoBySymbol = new Map(universe.crypto.map(c => [c.symbol, c]));
const stockBySymbol = new Map(universe.stocks.map(s => [s.symbol, s]));

function lookup(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (cryptoBySymbol.has(s)) return { ...cryptoBySymbol.get(s), type: 'crypto' };
  if (stockBySymbol.has(s)) return { ...stockBySymbol.get(s), type: 'stock' };
  return null;
}
function universeList() {
  return [
    ...universe.crypto.map(c => ({ ...c, type: 'crypto' })),
    ...universe.stocks.map(s => ({ ...s, type: 'stock' })),
  ];
}

/** One CoinGecko markets call for the whole crypto universe (cached 60s). */
async function cryptoMarkets() {
  const key = 'cg:markets';
  const hit = cacheGet(key);
  if (hit) return hit;
  const ids = universe.crypto.map(c => c.coingeckoId).join(',');
  const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids)}&price_change_percentage=24h,7d,30d&precision=full`;
  const rows = await fetchJson(url, 'coingecko');
  const byId = new Map(rows.map(r => [r.id, r]));
  const out = universe.crypto.map(c => {
    const r = byId.get(c.coingeckoId);
    if (!r) return null;
    return {
      symbol: c.symbol, name: c.name, type: 'crypto', source: 'CoinGecko',
      price: r.current_price,
      pct24h: r.price_change_percentage_24h_in_currency ?? r.price_change_percentage_24h,
      pct7d: r.price_change_percentage_7d_in_currency,
      pct30d: r.price_change_percentage_30d_in_currency,
      volume24h: r.total_volume, marketCap: r.market_cap,
      high24h: r.high_24h, low24h: r.low_24h,
      asOf: Date.now(),
    };
  }).filter(Boolean);
  return cacheSet(key, 60_000, out);
}

/** Crypto price history (market_chart) + optional OHLC candles. Cached 5 min. */
async function cryptoHistory(coingeckoId, days, { withOhlc = true } = {}) {
  const key = `cg:hist:${coingeckoId}:${days}:${withOhlc ? 'ohlc' : 'plain'}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const mc = await fetchJson(`https://api.coingecko.com/api/v3/coins/${coingeckoId}/market_chart?vs_currency=usd&days=${days}`, 'coingecko');
  const prices = (mc.prices || []).map(([t, p]) => ({ t, price: p }));
  const volumes = (mc.total_volumes || []).map(([t, v]) => ({ t, volume: v }));
  let candles = null;
  if (withOhlc) try {
    const ohlc = await fetchJson(`https://api.coingecko.com/api/v3/coins/${coingeckoId}/ohlc?vs_currency=usd&days=${days}`, 'coingecko');
    candles = (ohlc || []).map(([t, o, h, l, c]) => ({ t, open: o, high: h, low: l, close: c }));
  } catch { candles = null; /* line chart still works */ }
  return cacheSet(key, 300_000, { prices, volumes, candles, source: 'CoinGecko' });
}

/** Yahoo chart series for a stock symbol. rangeDays -> yahoo range string. */
async function yahooChart(symbol, rangeDays) {
  const range = rangeDays <= 2 ? '5d' : rangeDays <= 7 ? '5d' : rangeDays <= 31 ? '1mo' : rangeDays <= 92 ? '3mo' : '6mo';
  const interval = rangeDays <= 2 ? '30m' : '1d';
  const key = `yh:${symbol}:${range}:${interval}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`;
  const data = await fetchJson(url, 'yahoo');
  const result = data?.chart?.result?.[0];
  if (!result) throw new Error('Yahoo: empty chart result');
  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const points = [];
  const candles = [];
  for (let i = 0; i < ts.length; i++) {
    const close = q.close?.[i];
    if (close == null) continue;
    points.push({ t: ts[i] * 1000, price: close });
    if (q.open?.[i] != null) candles.push({ t: ts[i] * 1000, open: q.open[i], high: q.high[i], low: q.low[i], close });
  }
  const volumes = ts.map((t, i) => ({ t: t * 1000, volume: q.volume?.[i] || 0 })).filter(v => v.volume > 0);
  const meta = result.meta || {};
  return cacheSet(key, 60_000, {
    prices: points, candles, volumes, source: 'Yahoo Finance',
    metaPrice: meta.regularMarketPrice, metaPrevClose: meta.chartPreviousClose,
  });
}

/** Stooq daily CSV fallback (quote + recent closes) if Yahoo is unreachable. */
async function stooqQuote(symbol) {
  const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(symbol.toLowerCase())}.us&i=d`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const lines = text.trim().split('\n').slice(1).filter(Boolean);
    if (!lines.length) throw new Error('Stooq: no rows');
    const rows = lines.map(l => { const p = l.split(','); return { date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5] }; });
    feedHealth.stooq.ok = true; feedHealth.stooq.lastOk = Date.now(); feedHealth.stooq.lastError = null;
    return rows;
  } catch (err) {
    feedHealth.stooq.ok = false; feedHealth.stooq.lastError = String(err.message || err);
    throw err;
  } finally { clearTimeout(t); }
}

/**
 * Full stock scan row: price + 24h/7d/30d changes + 30d high/low + volume trend,
 * computed from the Yahoo 3mo daily series (Stooq fallback for the series).
 */
async function stockScanRow(stock) {
  let series = null, source = 'Yahoo Finance';
  try {
    const chart = await yahooChart(stock.symbol, 92);
    series = chart.candles.length ? chart.candles : chart.prices.map(p => ({ t: p.t, close: p.price, high: p.price, low: p.price, open: p.price }));
  } catch {
    const rows = await stooqQuote(stock.symbol);
    series = rows.map(r => ({ t: new Date(r.date).getTime(), close: r.close, high: r.high, low: r.low, open: r.open, volume: r.volume }));
    source = 'Stooq';
  }
  if (!series || series.length < 2) throw new Error('insufficient series');
  const last = series[series.length - 1];
  const price = last.close;
  const at = (daysAgo) => {
    const target = Date.now() - daysAgo * 86400_000;
    let best = series[0];
    for (const p of series) { if (p.t <= target) best = p; else break; }
    return best;
  };
  const pct = (from) => from && from.close ? ((price - from.close) / from.close) * 100 : null;
  const last30 = series.filter(p => p.t >= Date.now() - 30 * 86400_000);
  const high30 = Math.max(...last30.map(p => p.high));
  const low30 = Math.min(...last30.map(p => p.low));
  const vols = series.filter(p => p.volume != null);
  let volumeTrendPct = null;
  if (vols.length >= 14) {
    const recent = vols.slice(-7).reduce((a, b) => a + b.volume, 0) / 7;
    const prior = vols.slice(-14, -7).reduce((a, b) => a + b.volume, 0) / 7;
    if (prior > 0) volumeTrendPct = ((recent - prior) / prior) * 100;
  }
  return {
    symbol: stock.symbol, name: stock.name, type: 'stock', source,
    price, pct24h: pct(series[series.length - 2]), pct7d: pct(at(7)), pct30d: pct(at(30)),
    high30, low30, volumeTrendPct, volume24h: vols.length ? vols[vols.length - 1].volume : null,
    asOf: Date.now(),
  };
}

/** Latest price for any universe asset (used by trades, picks, positions). */
async function getQuote(symbol) {
  const meta = lookup(symbol);
  if (!meta) throw new Error(`Unknown symbol: ${symbol}`);
  if (meta.type === 'crypto') {
    const markets = await cryptoMarkets();
    const row = markets.find(m => m.symbol === meta.symbol);
    if (!row) throw new Error(`No CoinGecko market for ${meta.symbol}`);
    return row;
  }
  const chart = await yahooChart(meta.symbol, 5);
  const last = chart.prices[chart.prices.length - 1];
  const prev = chart.prices[chart.prices.length - 2];
  return {
    symbol: meta.symbol, name: meta.name, type: 'stock', source: 'Yahoo Finance',
    price: chart.metaPrice ?? last.price,
    pct24h: prev ? ((last.price - prev.price) / prev.price) * 100 : null,
    asOf: Date.now(),
  };
}

/** History for the main chart widget. days: 1, 7, 30, 90. */
async function getHistory(symbol, days) {
  const meta = lookup(symbol);
  if (!meta) throw new Error(`Unknown symbol: ${symbol}`);
  if (meta.type === 'crypto') return cryptoHistory(meta.coingeckoId, days);
  const chart = await yahooChart(meta.symbol, days);
  return { prices: chart.prices, candles: chart.candles, volumes: chart.volumes, source: chart.source };
}

/** NYSE regular-session status (Mon–Fri 9:30–16:00 America/New_York). Crypto trades 24/7. */
function marketStatus() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now);
  const get = (t) => parts.find(p => p.type === t)?.value;
  const weekday = get('weekday');
  const mins = parseInt(get('hour'), 10) * 60 + parseInt(get('minute'), 10);
  const open = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday) && mins >= 570 && mins < 960;
  return { stocksOpen: open, cryptoOpen: true, label: open ? 'Market Open' : 'Market Closed · Crypto 24/7', asOf: Date.now() };
}

module.exports = { cryptoMarkets, cryptoHistory, yahooChart, stockScanRow, getQuote, getHistory, lookup, universeList, feedHealth, marketStatus, universe };
