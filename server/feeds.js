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
  const range = rangeDays <= 2 ? '5d' : rangeDays <= 7 ? '5d' : rangeDays <= 31 ? '1mo' : rangeDays <= 92 ? '3mo' : rangeDays <= 182 ? '6mo' : '1y';
  const interval = rangeDays <= 2 ? '30m' : '1d';
  const key = `yh:${symbol}:${range}:${interval}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false&events=div,split`;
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
  const ev = result.events || {};
  const dividends = Object.values(ev.dividends || {}).map(d => ({ t: d.date * 1000, amount: d.amount }));
  const splits = Object.values(ev.splits || {}).map(sp => ({ t: sp.date * 1000, numerator: sp.numerator, denominator: sp.denominator, splitRatio: sp.splitRatio }));
  return cacheSet(key, 60_000, {
    prices: points, candles, volumes, source: 'Yahoo Finance',
    metaPrice: meta.regularMarketPrice, metaPrevClose: meta.chartPreviousClose,
    meta: {
      price: meta.regularMarketPrice, prevClose: meta.chartPreviousClose,
      dayHigh: meta.regularMarketDayHigh, dayLow: meta.regularMarketDayLow,
      volume: meta.regularMarketVolume, fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh,
      fiftyTwoWeekLow: meta.fiftyTwoWeekLow, name: meta.longName || meta.shortName || symbol,
      exchange: meta.fullExchangeName || meta.exchangeName,
    },
    dividends, splits,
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

/** Generic Yahoo quote for ANY Yahoo symbol (indices, futures, forex, ETFs).
 *  Real chart-API data; used by the market strips. Cached via yahooChart. */
async function yahooQuote(symbol, rangeDays = 5) {
  const chart = await yahooChart(symbol, rangeDays);
  const last = chart.prices[chart.prices.length - 1];
  const prev = chart.prices[chart.prices.length - 2];
  if (!last) throw new Error(`Yahoo: no data for ${symbol}`);
  const price = chart.metaPrice ?? last.price;
  const prevClose = chart.metaPrevClose ?? (prev ? prev.price : null);
  return {
    symbol, name: chart.meta?.name || symbol, source: 'Yahoo Finance',
    price, prevClose,
    pct24h: prevClose ? ((price - prevClose) / prevClose) * 100 : null,
    dayHigh: chart.meta?.dayHigh ?? null, dayLow: chart.meta?.dayLow ?? null,
    volume: chart.meta?.volume ?? null,
    fiftyTwoWeekHigh: chart.meta?.fiftyTwoWeekHigh ?? null,
    fiftyTwoWeekLow: chart.meta?.fiftyTwoWeekLow ?? null,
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

/* ================= v3 feeds =================
 * Options / earnings / analyst data: Yahoo's quoteSummary + options APIs
 * require a cookie crumb that Yahoo refuses to issue to this client
 * (verified live: "Unauthorized / Invalid Crumb"), and Nasdaq's calendar
 * API does not answer keyless requests from here. Those endpoints return
 * an HONEST unavailable state — never fabricated rows. */

/** Options chain attempt (Yahoo v7). Returns {available:false, reason} when blocked. */
async function getOptions(symbol) {
  const key = `opt:${symbol}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  try {
    const data = await fetchJson(`https://query1.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}`, 'yahoo');
    const result = data?.optionChain?.result?.[0];
    if (!result) throw new Error('empty option chain');
    const exp = (result.expirationDates || []).map(t => new Date(t * 1000).toISOString().slice(0, 10));
    const o = (result.options || [])[0] || {};
    const mapOpt = (x) => ({ strike: x.strike, last: x.lastPrice, bid: x.bid, ask: x.ask, iv: x.impliedVolatility != null ? x.impliedVolatility * 100 : null, openInterest: x.openInterest, volume: x.volume, inTheMoney: x.inTheMoney });
    return cacheSet(key, 300_000, { available: true, symbol, source: 'Yahoo Finance', expirations: exp, calls: (o.calls || []).map(mapOpt), puts: (o.puts || []).map(mapOpt), asOf: Date.now() });
  } catch (err) {
    return cacheSet(key, 300_000, { available: false, symbol, source: 'Yahoo Finance', reason: `Options feed unavailable from free source: Yahoo's options API requires a session crumb it will not issue to keyless clients (${err.message}). No chain data is shown rather than invented data.`, asOf: Date.now() });
  }
}

/** Earnings calendar attempt (Nasdaq public calendar API), next 14 days.
 *  Returns real rows when Nasdaq answers; otherwise honest unavailable. */
async function getEarnings(symbols) {
  const key = 'earn:14d';
  const hit = cacheGet(key);
  if (hit) return hit;
  const wanted = symbols ? new Set(symbols.map(x => x.toUpperCase())) : null;
  const rows = [];
  let answered = false;
  for (let d = 0; d < 14; d++) {
    const date = new Date(Date.now() + d * 86400_000).toISOString().slice(0, 10);
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(`https://api.nasdaq.com/api/calendar/earnings?date=${date}`, { headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://www.nasdaq.com/market-activity/earnings' }, signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) continue;
      const data = await res.json().catch(() => null);
      const dayRows = data?.data?.rows;
      if (!Array.isArray(dayRows)) continue;
      answered = true;
      for (const r of dayRows) {
        if (wanted && !wanted.has(String(r.symbol || '').toUpperCase())) continue;
        rows.push({ date, symbol: r.symbol, name: r.name, time: r.time || null, epsForecast: r.epsForecast || null, source: 'Nasdaq' });
      }
    } catch { /* try next day */ }
  }
  const out = answered
    ? { available: true, source: 'Nasdaq earnings calendar', rows, asOf: Date.now() }
    : { available: false, source: 'Nasdaq earnings calendar', rows: [], reason: 'Earnings feed unavailable from free source: the Nasdaq calendar API did not answer keyless requests. No earnings dates are shown rather than invented dates.', asOf: Date.now() };
  return cacheSet(key, 6 * 3600_000, out);
}

/** Standing market news from public RSS (CNBC markets + CoinTelegraph).
 *  Both verified live from this environment; CoinDesk RSS is bot-walled. */
const NEWS_SOURCES = [
  { name: 'CNBC Markets', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html' },
  { name: 'CoinTelegraph', url: 'https://cointelegraph.com/rss' },
];
function parseRss(xml, sourceName) {
  const items = [];
  const blocks = xml.split('<item>').slice(1, 40);
  for (const b of blocks) {
    const pick = (tag) => {
      const m = b.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`));
      return m ? m[1].trim() : null;
    };
    const title = pick('title');
    const link = pick('link');
    const date = pick('pubDate');
    if (title && link) items.push({ title: title.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'), url: link, source: sourceName, ts: date ? new Date(date).getTime() : null });
  }
  return items;
}
async function getNews(limit = 30) {
  const key = 'news:rss';
  const hit = cacheGet(key);
  if (hit) return hit;
  const all = [];
  const errors = [];
  for (const src of NEWS_SOURCES) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 12000);
      const res = await fetch(src.url, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      if (!xml.includes('<item>')) throw new Error('no RSS items (possibly bot-walled)');
      all.push(...parseRss(xml, src.name));
    } catch (e) { errors.push(`${src.name}: ${e.message}`); }
  }
  all.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return cacheSet(key, 600_000, { items: all.slice(0, limit), errors, sources: NEWS_SOURCES.map(x => x.name), asOf: Date.now() });
}

/** Crypto market context: BTC/ETH dominance + totals (CoinGecko /global). */
async function cryptoGlobal() {
  const key = 'cg:global';
  const hit = cacheGet(key);
  if (hit) return hit;
  const data = await fetchJson('https://api.coingecko.com/api/v3/global', 'coingecko');
  const d = data.data || {};
  return cacheSet(key, 300_000, {
    source: 'CoinGecko',
    btcDominance: d.market_cap_percentage?.btc ?? null,
    ethDominance: d.market_cap_percentage?.eth ?? null,
    totalMarketCapUsd: d.total_market_cap?.usd ?? null,
    totalVolumeUsd: d.total_volume?.usd ?? null,
    marketCapChange24hPct: d.market_cap_change_percentage_24h_usd ?? null,
    asOf: Date.now(),
  });
}

/** Crypto Fear & Greed index (alternative.me free API — verified live). */
async function fearGreed() {
  const key = 'fng';
  const hit = cacheGet(key);
  if (hit) return hit;
  const data = await fetchJson('https://api.alternative.me/fng/?limit=1', 'coingecko').catch(() => null);
  const row = data?.data?.[0];
  if (!row) return { available: false, source: 'alternative.me', reason: 'Fear & Greed feed did not answer.' };
  return cacheSet(key, 1800_000, { available: true, source: 'alternative.me', value: Number(row.value), classification: row.value_classification, asOf: Number(row.timestamp) * 1000 });
}

/** CoinGecko coin detail: supply + ATH block for reports (#71). */
async function cryptoDetail(coingeckoId) {
  const key = `cg:detail:${coingeckoId}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const d = await fetchJson(`https://api.coingecko.com/api/v3/coins/${coingeckoId}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`, 'coingecko');
  const md = d.market_data || {};
  return cacheSet(key, 600_000, {
    source: 'CoinGecko',
    circulatingSupply: md.circulating_supply ?? null,
    totalSupply: md.total_supply ?? null,
    maxSupply: md.max_supply ?? null,
    ath: md.ath?.usd ?? null,
    athChangePct: md.ath_change_percentage?.usd ?? null,
    athDate: md.ath_date?.usd ?? null,
    marketCapRank: d.market_cap_rank ?? null,
    asOf: Date.now(),
  });
}

/* --- SEC EDGAR (keyless, real): CIK map, filing links, Form 4 insider --- */
let edgarMap = null;
async function edgarTickers() {
  if (edgarMap) return edgarMap;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  const res = await fetch('https://www.sec.gov/files/company_tickers.json', { headers: { 'User-Agent': 'NexusHoodRally research contact@example.com' }, signal: ctrl.signal });
  clearTimeout(t);
  if (!res.ok) throw new Error(`EDGAR tickers HTTP ${res.status}`);
  const rows = await res.json();
  edgarMap = new Map(Object.values(rows).map(r => [r.ticker, { cik: r.cik_str, title: r.title }]));
  return edgarMap;
}
async function edgarFor(symbol) {
  const map = await edgarTickers();
  const row = map.get(String(symbol).toUpperCase());
  if (!row) return null;
  const cikPadded = String(row.cik).padStart(10, '0');
  return {
    cik: row.cik, company: row.title, source: 'SEC EDGAR',
    filingsUrl: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cikPadded}&type=&dateb=&owner=include&count=40`,
    browseUrl: `https://www.sec.gov/edgar/browse/?CIK=${row.cik}&owner=exclude`,
    cikPadded,
  };
}
async function edgarInsider(symbol, limit = 10) {
  let info = null;
  try { info = await edgarFor(symbol); } catch (e) { return { available: false, source: 'SEC EDGAR', reason: `EDGAR lookup failed: ${e.message}` }; }
  if (!info) return { available: false, reason: `No EDGAR CIK found for ${symbol}.` };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  const res = await fetch(`https://data.sec.gov/submissions/CIK${info.cikPadded}.json`, { headers: { 'User-Agent': 'NexusHoodRally research contact@example.com' }, signal: ctrl.signal });
  clearTimeout(t);
  if (!res.ok) throw new Error(`EDGAR submissions HTTP ${res.status}`);
  const data = await res.json();
  const recent = data.filings?.recent || {};
  const out = [];
  for (let i = 0; i < (recent.form || []).length && out.length < limit; i++) {
    if (recent.form[i] === '4') {
      out.push({
        form: '4', filed: recent.filingDate[i], reportDate: recent.reportDate[i] || null,
        url: `https://www.sec.gov/Archives/edgar/data/${info.cik}/${String(recent.accessionNumber[i]).replace(/-/g, '')}/${recent.primaryDocument[i]}`,
      });
    }
  }
  return { available: true, source: 'SEC EDGAR Form 4', company: info.company, filings: out, asOf: Date.now() };
}

module.exports = { cryptoMarkets, cryptoHistory, yahooChart, yahooQuote, stockScanRow, getQuote, getHistory, getOptions, getEarnings, getNews, cryptoGlobal, fearGreed, cryptoDetail, edgarFor, edgarInsider, lookup, universeList, feedHealth, marketStatus, universe };
