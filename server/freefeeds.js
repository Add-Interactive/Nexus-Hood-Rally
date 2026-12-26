'use strict';
/**
 * Free data stack (v4). Proper free APIs replacing fragile scraping where a
 * real free source exists — every quote still carries its source name and
 * feed health is tracked separately per feed (Data Freshness Centre).
 *
 *  - Coinbase Exchange public API (KEYLESS): live crypto ticker/stats,
 *    candles history, optional public websocket ticker. Primary crypto source.
 *  - Kraken public API (KEYLESS): bulk tickers — second crypto source /
 *    cross-check, used when Coinbase doesn't list a coin or is down.
 *  - Alpaca (FREE KEY, Basic plan): when ALPACA_API_KEY_ID /
 *    ALPACA_API_SECRET_KEY (or APCA_API_KEY_ID / APCA_API_SECRET_KEY) are in
 *    .env, stocks (feed=iex) become the PRIMARY stock source ahead of Yahoo,
 *    and Alpaca crypto is an additional quote source. No keys -> this module
 *    is cleanly inactive and Yahoo stays primary. No fake data either way.
 *  - CoinGecko demo key: COINGECKO_API_KEY in .env is sent as the
 *    x-cg-demo-api-key header (see feeds.js); anonymous access still works.
 *  - FRED (FREE KEY): FRED_API_KEY upgrades the Economic panel from an
 *    honest placeholder to real latest indicator values. No key -> the
 *    placeholder stays and says a free key exists.
 *
 * Nothing here fabricates a price: a source that doesn't answer simply
 * doesn't produce a quote, and the caller falls through to the next source.
 */
require('./env'); // make .env visible even when this module is required standalone (tests)
const universe = require('../data/robinhood-universe.json');

const UA = 'NexusHoodRally/4.0 (paper-trading terminal; free data stack)';
const COINBASE_BASE = 'https://api.exchange.coinbase.com';
const KRAKEN_BASE = 'https://api.kraken.com/0/public';
const ALPACA_DATA = 'https://data.alpaca.markets';
const FRED_BASE = 'https://api.stlouisfed.org/fred';

/* ---------------- per-feed health (merged into feeds.feedHealth) ---------------- */
const health = {
  coinbase: { ok: null, lastOk: null, lastError: null, note: 'Keyless public API — primary crypto source (REST stats + optional websocket ticker).' },
  kraken: { ok: null, lastOk: null, lastError: null, note: 'Keyless public API — second crypto source / cross-check (bulk tickers).' },
  alpaca: { ok: null, lastOk: null, lastError: null, configured: false, note: 'Not configured — add free keys (ALPACA_API_KEY_ID / ALPACA_API_SECRET_KEY) to make Alpaca the primary stock source.' },
  fred: { ok: null, lastOk: null, lastError: null, configured: false, note: 'Not configured — add a free FRED_API_KEY to light up the Economic panel with real indicator values.' },
};
function markOk(feed) { const h = health[feed]; if (h) { h.ok = true; h.lastOk = Date.now(); h.lastError = null; } }
function markErr(feed, err) { const h = health[feed]; if (h) { h.ok = false; h.lastError = String((err && err.message) || err); } }

/* ---------------- config (read at call time so tests can toggle env) ---------------- */
function alpacaKeys() {
  const id = process.env.ALPACA_API_KEY_ID || process.env.APCA_API_KEY_ID || null;
  const secret = process.env.ALPACA_API_SECRET_KEY || process.env.APCA_API_SECRET_KEY || null;
  return id && secret ? { id, secret } : null;
}
function coingeckoKey() { return process.env.COINGECKO_API_KEY || null; }
function fredKey() { return process.env.FRED_API_KEY || null; }

/** Refresh the configured flags + notes the Freshness Centre displays. */
function syncConfigHealth(feedHealthObj) {
  const a = alpacaKeys();
  health.alpaca.configured = !!a;
  health.alpaca.note = a
    ? 'Configured (free Basic, feed=iex) — primary stock source; crypto as an additional source.'
    : 'Not configured — add free keys (ALPACA_API_KEY_ID / ALPACA_API_SECRET_KEY) to make Alpaca the primary stock source. Yahoo remains primary until then.';
  const f = fredKey();
  health.fred.configured = !!f;
  health.fred.note = f
    ? 'Configured — Economic panel serves real FRED indicator values.'
    : 'Not configured — add a free FRED_API_KEY to light up the Economic panel with real indicator values.';
  if (feedHealthObj && feedHealthObj.coingecko) {
    feedHealthObj.coingecko.note = coingeckoKey()
      ? 'Demo API key configured (x-cg-demo-api-key header sent) — discovery / market-cap / metadata + fallback quotes.'
      : 'Anonymous access (no COINGECKO_API_KEY) — discovery / market-cap / metadata + fallback quotes. A free demo key raises the rate limits.';
  }
  return health;
}

/* ---------------- tiny cached JSON fetcher with health tracking ---------------- */
const cache = new Map();
function cacheGet(key) { const hit = cache.get(key); return hit && Date.now() - hit.ts < hit.ttl ? hit.data : null; }
function cacheSet(key, ttl, data) { cache.set(key, { ts: Date.now(), ttl, data }); return data; }

async function fetchJson(url, feed, { timeoutMs = 12000, headers = {} } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (feed) markOk(feed);
    return data;
  } catch (err) {
    if (feed) markErr(feed, err);
    throw err;
  } finally { clearTimeout(t); }
}

/* ================= COINBASE (keyless) ================= */
/** Build symbol -> productId map from the /products payload (USD-quoted, tradable). Pure. */
function buildCoinbaseMap(products) {
  const map = new Map();
  for (const p of products || []) {
    if (p.quote_currency !== 'USD' || p.trading_disabled) continue;
    if (p.status && p.status !== 'online') continue;
    map.set(String(p.base_currency).toUpperCase(), p.id);
  }
  return map;
}
let coinbaseMapPromise = null;
async function coinbaseProducts() {
  const hit = cacheGet('cb:products');
  if (hit) return hit;
  if (!coinbaseMapPromise) {
    coinbaseMapPromise = fetchJson(`${COINBASE_BASE}/products`, 'coinbase')
      .then(rows => cacheSet('cb:products', 3600_000, buildCoinbaseMap(rows)))
      .catch(err => { coinbaseMapPromise = null; throw err; });
  }
  return coinbaseMapPromise;
}
async function coinbaseProductFor(symbol) {
  const map = await coinbaseProducts();
  return map.get(String(symbol).toUpperCase()) || null;
}

/** Parse a Coinbase /products/{id}/stats payload into a quote row. Pure. */
function parseCoinbaseStats(symbol, stats, name) {
  const price = Number(stats && stats.last);
  if (!Number.isFinite(price) || price <= 0) return null;
  const open = Number(stats.open);
  const volumeBase = Number(stats.volume);
  return {
    symbol, name: name || symbol, type: 'crypto', source: 'Coinbase Exchange',
    price,
    pct24h: Number.isFinite(open) && open > 0 ? ((price - open) / open) * 100 : null,
    high24h: Number(stats.high) || null, low24h: Number(stats.low) || null,
    volume24h: Number.isFinite(volumeBase) ? volumeBase * price : null, // approx USD volume
    asOf: Date.now(),
  };
}

const wsPrices = new Map(); // symbol -> { price, ts }
async function coinbaseQuote(symbol) {
  const meta = universe.crypto.find(c => c.symbol === String(symbol).toUpperCase());
  if (!meta) return null;
  const product = await coinbaseProductFor(meta.symbol).catch(() => null);
  if (!product) return null; // not listed on Coinbase -> caller falls through
  const ws = wsPrices.get(meta.symbol);
  if (ws && Date.now() - ws.ts < 60_000) {
    return { symbol: meta.symbol, name: meta.name, type: 'crypto', source: 'Coinbase Exchange (WS)', price: ws.price, pct24h: null, asOf: ws.ts };
  }
  const stats = await fetchJson(`${COINBASE_BASE}/products/${product}/stats`, 'coinbase');
  return parseCoinbaseStats(meta.symbol, stats, meta.name);
}

/** Bulk Coinbase quotes with bounded concurrency (public rate limits). */
async function coinbaseQuotes(symbols) {
  const out = new Map();
  const list = [...new Set(symbols.map(s => String(s).toUpperCase()))];
  let idx = 0;
  async function worker() {
    while (idx < list.length) {
      const sym = list[idx++];
      try { const q = await coinbaseQuote(sym); if (q) out.set(sym, q); } catch { /* fall through per-coin */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, list.length || 1) }, worker));
  return out;
}

/** Parse Coinbase candles ([time, low, high, open, close, volume], newest first). Pure. */
function parseCoinbaseCandles(rows) {
  const sorted = [...(rows || [])].sort((a, b) => a[0] - b[0]);
  return {
    prices: sorted.map(r => ({ t: r[0] * 1000, price: r[4] })),
    candles: sorted.map(r => ({ t: r[0] * 1000, open: r[3], high: r[2], low: r[1], close: r[4] })),
    volumes: sorted.map(r => ({ t: r[0] * 1000, volume: r[5] })),
  };
}

/** Coinbase candle history, chunked so no request exceeds the 300-candle cap. */
async function coinbaseHistory(symbol, days) {
  const meta = universe.crypto.find(c => c.symbol === String(symbol).toUpperCase());
  if (!meta) return null;
  const product = await coinbaseProductFor(meta.symbol).catch(() => null);
  if (!product) return null;
  const granularity = days <= 1 ? 900 : days <= 7 ? 3600 : days <= 31 ? 21600 : 86400;
  const spanSec = 300 * granularity;
  const end = Math.floor(Date.now() / 1000);
  const start = end - days * 86400;
  const byTime = new Map();
  for (let wStart = start; wStart < end; wStart += spanSec) {
    const wEnd = Math.min(wStart + spanSec, end);
    const iso = (s) => new Date(s * 1000).toISOString();
    const rows = await fetchJson(`${COINBASE_BASE}/products/${product}/candles?start=${iso(wStart)}&end=${iso(wEnd)}&granularity=${granularity}`, 'coinbase');
    for (const r of rows || []) byTime.set(r[0], r);
  }
  if (!byTime.size) throw new Error(`Coinbase: no candles for ${product}`);
  return { ...parseCoinbaseCandles([...byTime.values()]), source: 'Coinbase Exchange' };
}

/* ---- Coinbase public websocket ticker (optional, REST fallback always on) ---- */
let wsState = { connected: false, lastMsgTs: null, symbols: 0, lastError: null, attempts: 0 };
function wsStatus() { return { ...wsState, freshSymbols: wsPrices.size }; }
function startCoinbaseWs(symbols) {
  if (typeof WebSocket === 'undefined' || process.env.COINBASE_WS === 'off') {
    wsState.lastError = typeof WebSocket === 'undefined' ? 'global WebSocket unavailable in this runtime' : 'disabled via COINBASE_WS=off';
    return wsState;
  }
  let closed = false;
  const connect = async () => {
    if (closed) return;
    try {
      const map = await coinbaseProducts();
      const wanted = (symbols && symbols.length ? symbols : universe.crypto.map(c => c.symbol))
        .map(s => map.get(String(s).toUpperCase())).filter(Boolean);
      if (!wanted.length) throw new Error('no Coinbase products to subscribe');
      const ws = new WebSocket('wss://ws-feed.exchange.coinbase.com');
      wsState.attempts++;
      ws.addEventListener('open', () => {
        wsState.connected = true; wsState.lastError = null; wsState.symbols = wanted.length;
        ws.send(JSON.stringify({ type: 'subscribe', product_ids: wanted, channels: ['ticker'] }));
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
          if (msg.type === 'ticker' && msg.product_id && msg.price) {
            const sym = msg.product_id.replace(/-USD$/, '');
            wsPrices.set(sym, { price: Number(msg.price), ts: Date.now() });
            wsState.lastMsgTs = Date.now();
          }
        } catch { /* ignore malformed frames */ }
      });
      const onDown = (err) => {
        wsState.connected = false;
        if (err) wsState.lastError = String((err && err.message) || 'socket closed');
        const backoff = Math.min(30_000, 2000 * wsState.attempts);
        const timer = setTimeout(connect, backoff);
        if (timer.unref) timer.unref();
      };
      ws.addEventListener('error', () => { try { ws.close(); } catch { /* already down */ } });
      ws.addEventListener('close', () => onDown());
    } catch (err) {
      wsState.lastError = String((err && err.message) || err);
      const timer = setTimeout(connect, 15_000);
      if (timer.unref) timer.unref();
    }
  };
  connect();
  return wsState;
}

/* ================= KRAKEN (keyless) ================= */
const KRAKEN_BASE_ALIASES = { XBT: 'BTC', XDG: 'DOGE' };
function normalizeKrakenBase(base) { return KRAKEN_BASE_ALIASES[base] || base; }
/** Build symbol -> Kraken pair code from the AssetPairs payload (USD pairs only). Pure. */
function buildKrakenMap(assetPairs) {
  const map = new Map();
  for (const [code, p] of Object.entries(assetPairs || {})) {
    const ws = p.wsname || '';
    const [base, quote] = ws.split('/');
    if (quote !== 'USD' || !base) continue;
    if (p.status && p.status !== 'online') continue;
    map.set(normalizeKrakenBase(base.toUpperCase()), code);
  }
  return map;
}
async function krakenPairs() {
  const hit = cacheGet('kr:pairs');
  if (hit) return hit;
  const data = await fetchJson(`${KRAKEN_BASE}/AssetPairs`, 'kraken');
  if (data.error && data.error.length) throw new Error(`Kraken: ${data.error.join('; ')}`);
  return cacheSet('kr:pairs', 3600_000, buildKrakenMap(data.result));
}
/** Parse one pair's Kraken ticker payload. Pure. (o = today's open, UTC — labelled via source.) */
function parseKrakenTicker(symbol, row, name) {
  if (!row) return null;
  const price = Number(row.c && row.c[0]);
  if (!Number.isFinite(price) || price <= 0) return null;
  const open = Number(row.o);
  const volBase = row.v ? Number(row.v[1]) : NaN; // v[1] = last 24h base volume
  return {
    symbol, name: name || symbol, type: 'crypto', source: 'Kraken',
    price,
    pct24h: Number.isFinite(open) && open > 0 ? ((price - open) / open) * 100 : null,
    high24h: row.h ? Number(row.h[1]) : null, low24h: row.l ? Number(row.l[1]) : null,
    volume24h: Number.isFinite(volBase) ? volBase * price : null,
    bid: row.b ? Number(row.b[0]) : null, ask: row.a ? Number(row.a[0]) : null,
    asOf: Date.now(),
  };
}
async function krakenTickerFor(symbols) {
  const pairs = await krakenPairs();
  const wanted = symbols.map(s => String(s).toUpperCase()).filter(s => pairs.has(s));
  if (!wanted.length) return new Map();
  const codes = wanted.map(s => pairs.get(s));
  const data = await fetchJson(`${KRAKEN_BASE}/Ticker?pair=${codes.join(',')}`, 'kraken');
  if (data.error && data.error.length) throw new Error(`Kraken: ${data.error.join('; ')}`);
  const out = new Map();
  for (const sym of wanted) {
    const meta = universe.crypto.find(c => c.symbol === sym);
    const q = parseKrakenTicker(sym, data.result[pairs.get(sym)], meta && meta.name);
    if (q) out.set(sym, q);
  }
  return out;
}
async function krakenQuote(symbol) {
  const map = await krakenTickerFor([symbol]);
  return map.get(String(symbol).toUpperCase()) || null;
}
async function krakenQuotes(symbols) { return krakenTickerFor(symbols); }

/* ================= ALPACA (free key — inactive until configured) ================= */
function alpacaConfigured() { return !!alpacaKeys(); }
function alpacaHeaders() {
  const k = alpacaKeys();
  return k ? { 'APCA-API-KEY-ID': k.id, 'APCA-API-SECRET-KEY': k.secret } : {};
}
/** Parse an Alpaca v2 stock snapshot (feed=iex) into a quote row. Pure. */
function parseAlpacaSnapshot(symbol, snap, name) {
  const price = snap && snap.latestTrade ? Number(snap.latestTrade.p) : NaN;
  if (!Number.isFinite(price) || price <= 0) return null;
  const prevClose = snap.prevDailyBar ? Number(snap.prevDailyBar.c) : null;
  return {
    symbol, name: name || symbol, type: 'stock', source: 'Alpaca (IEX)',
    price,
    pct24h: prevClose ? ((price - prevClose) / prevClose) * 100 : null,
    high24h: snap.dailyBar ? Number(snap.dailyBar.h) : null,
    low24h: snap.dailyBar ? Number(snap.dailyBar.l) : null,
    volume24h: snap.dailyBar ? Number(snap.dailyBar.v) : null,
    bid: snap.latestQuote ? Number(snap.latestQuote.bp) || null : null,
    ask: snap.latestQuote ? Number(snap.latestQuote.ap) || null : null,
    asOf: snap.latestTrade.t ? new Date(snap.latestTrade.t).getTime() : Date.now(),
  };
}
async function alpacaStockQuote(symbol) {
  if (!alpacaConfigured()) return null;
  const sym = String(symbol).toUpperCase();
  const data = await fetchJson(`${ALPACA_DATA}/v2/stocks/${encodeURIComponent(sym)}/snapshot?feed=iex`, 'alpaca', { headers: alpacaHeaders() });
  const meta = universe.stocks.find(s => s.symbol === sym);
  return parseAlpacaSnapshot(sym, data, meta && meta.name);
}
/** Parse Alpaca bars payload into prices/candles/volumes. Pure. */
function parseAlpacaBars(json) {
  const bars = (json && json.bars) || [];
  return {
    prices: bars.map(b => ({ t: new Date(b.t).getTime(), price: b.c })),
    candles: bars.map(b => ({ t: new Date(b.t).getTime(), open: b.o, high: b.h, low: b.l, close: b.c })),
    volumes: bars.map(b => ({ t: new Date(b.t).getTime(), volume: b.v })),
  };
}
async function alpacaStockBars(symbol, days) {
  if (!alpacaConfigured()) return null;
  const sym = String(symbol).toUpperCase();
  const intraday = days <= 2;
  const timeframe = intraday ? '30Min' : '1Day';
  const startMs = Date.now() - (intraday ? 5 : Math.max(days, 10)) * 86400_000;
  const start = new Date(startMs).toISOString();
  let url = `${ALPACA_DATA}/v2/stocks/${encodeURIComponent(sym)}/bars?timeframe=${timeframe}&start=${encodeURIComponent(start)}&limit=10000&adjustment=raw&feed=iex&sort=asc`;
  const all = [];
  for (let page = 0; page < 3; page++) {
    const data = await fetchJson(url, 'alpaca', { headers: alpacaHeaders() });
    all.push(...((data && data.bars) || []));
    if (!data || !data.next_page_token) break;
    url += `&page_token=${encodeURIComponent(data.next_page_token)}`;
  }
  if (!all.length) throw new Error(`Alpaca: no bars for ${sym}`);
  return { ...parseAlpacaBars({ bars: all }), source: 'Alpaca (IEX)' };
}
/** Parse an Alpaca v1beta3 crypto latest-trades payload. Pure. */
function parseAlpacaCryptoTrade(symbol, json) {
  const pair = `${String(symbol).toUpperCase()}/USD`;
  const trade = json && json.trades && json.trades[pair];
  const price = trade ? Number(trade.p) : NaN;
  if (!Number.isFinite(price) || price <= 0) return null;
  const meta = universe.crypto.find(c => c.symbol === String(symbol).toUpperCase());
  return {
    symbol: String(symbol).toUpperCase(), name: (meta && meta.name) || symbol, type: 'crypto', source: 'Alpaca',
    price, pct24h: null, asOf: trade.t ? new Date(trade.t).getTime() : Date.now(),
  };
}
async function alpacaCryptoQuote(symbol) {
  if (!alpacaConfigured()) return null;
  const sym = String(symbol).toUpperCase();
  const data = await fetchJson(`${ALPACA_DATA}/v1beta3/crypto/us/latest/trades?symbols=${encodeURIComponent(sym + '/USD')}`, 'alpaca', { headers: alpacaHeaders() });
  return parseAlpacaCryptoTrade(sym, data);
}

/* ================= FRED (free key — placeholder until configured) ================= */
const FRED_SERIES = [
  { id: 'FEDFUNDS', label: 'Federal Funds Rate', units: '%' },
  { id: 'CPIAUCSL', label: 'CPI (all items, index)', units: 'index 1982-84=100' },
  { id: 'UNRATE', label: 'Unemployment Rate', units: '%' },
  { id: 'DGS10', label: '10-Year Treasury Yield', units: '%' },
];
/** Parse FRED observations (desc order) -> latest real value ('.' = missing). Pure. */
function parseFredObservations(json) {
  for (const obs of (json && json.observations) || []) {
    const v = Number(obs.value);
    if (obs.value !== '.' && Number.isFinite(v)) return { value: v, date: obs.date };
  }
  return null;
}
async function fredIndicators() {
  const key = fredKey();
  if (!key) {
    return {
      available: false, configured: false, feature: 'Economic indicators',
      source: 'FRED (Federal Reserve Economic Data)',
      reason: 'FRED is not configured: no FRED_API_KEY in .env. A free key from fred.stlouisfed.org lights this panel up with real Federal Funds / CPI / unemployment / 10Y values — until then no indicator values are shown rather than invented ones.',
      asOf: Date.now(),
    };
  }
  const hit = cacheGet('fred:indicators');
  if (hit) return hit;
  const series = [];
  for (const def of FRED_SERIES) {
    const url = `${FRED_BASE}/series/observations?series_id=${def.id}&api_key=${encodeURIComponent(key)}&file_type=json&sort_order=desc&limit=5`;
    const data = await fetchJson(url, 'fred', { timeoutMs: 15000 });
    const latest = parseFredObservations(data);
    if (latest) series.push({ id: def.id, label: def.label, units: def.units, value: latest.value, date: latest.date });
  }
  if (!series.length) throw new Error('FRED answered but returned no usable observations');
  return cacheSet('fred:indicators', 6 * 3600_000, {
    available: true, configured: true, feature: 'Economic indicators',
    source: 'FRED (Federal Reserve Economic Data, St. Louis Fed)', series, asOf: Date.now(),
  });
}

module.exports = {
  health, syncConfigHealth,
  alpacaKeys, alpacaConfigured, coingeckoKey, fredKey,
  buildCoinbaseMap, coinbaseProducts, coinbaseProductFor, parseCoinbaseStats, coinbaseQuote, coinbaseQuotes,
  parseCoinbaseCandles, coinbaseHistory, startCoinbaseWs, wsStatus,
  buildKrakenMap, krakenPairs, parseKrakenTicker, krakenQuote, krakenQuotes, normalizeKrakenBase,
  parseAlpacaSnapshot, alpacaStockQuote, parseAlpacaBars, alpacaStockBars, parseAlpacaCryptoTrade, alpacaCryptoQuote,
  FRED_SERIES, parseFredObservations, fredIndicators,
};
