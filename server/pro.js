'use strict';
/**
 * Pro workstation services (v3): watchlists, screener, portfolio analytics,
 * alert-rule engine, trade journal, paper accounts, checklists, compare.
 * All data is real (feeds) or derived from the paper DB. Nothing fabricated.
 */
const fs = require('fs');
const path = require('path');
const { db, getSetting, setSetting, addAlert } = require('./db');
const feeds = require('./feeds');
const paper = require('./paper');
const indicators = require('./indicators');

const stockResearch = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'stock-research.json'), 'utf8'));
const utilityResearch = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'utility-research.json'), 'utf8'));
const sectorBySymbol = new Map((stockResearch.stocks || []).map(s => [s.symbol, s.sector || null]));
const categoryBySymbol = new Map((utilityResearch.coins || []).map(c => [c.symbol, c.category || null]));
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* ================= Watchlists ================= */
function listWatchlists() {
  return db.prepare(`SELECT w.*, (SELECT COUNT(*) FROM watchlist_items i WHERE i.watchlist_id = w.id) AS count
                     FROM watchlists w ORDER BY w.id`).all();
}
function createWatchlist(name) {
  name = String(name || '').trim().slice(0, 60);
  if (!name) throw bad('name is required');
  try {
    const info = db.prepare('INSERT INTO watchlists (name, created_ts) VALUES (?, ?)').run(name, Date.now());
    return { id: Number(info.lastInsertRowid), name };
  } catch { throw bad(`Watchlist "${name}" already exists`); }
}
function deleteWatchlist(id) {
  db.prepare('DELETE FROM watchlist_items WHERE watchlist_id = ?').run(Number(id));
  db.prepare('DELETE FROM watchlists WHERE id = ?').run(Number(id));
  return { ok: true };
}
function watchlistItems(id) {
  return db.prepare('SELECT * FROM watchlist_items WHERE watchlist_id = ? ORDER BY added_ts').all(Number(id));
}
async function addWatchItem(id, symbol, note) {
  // v10: dynamic stocks (validated live against Yahoo) can be watched too.
  const meta = await feeds.lookupAsync(String(symbol || '').toUpperCase());
  if (!meta) throw bad(`Symbol ${symbol} is not in the universe and could not be validated as a US-listed stock`);
  db.prepare('INSERT INTO watchlist_items (watchlist_id, symbol, note, added_ts) VALUES (?,?,?,?) ON CONFLICT(watchlist_id, symbol) DO UPDATE SET note = excluded.note')
    .run(Number(id), meta.symbol, note ? String(note).slice(0, 200) : null, Date.now());
  return { ok: true, symbol: meta.symbol, dynamic: !!meta.dynamic };
}
function removeWatchItem(id, symbol) {
  db.prepare('DELETE FROM watchlist_items WHERE watchlist_id = ? AND symbol = ?').run(Number(id), String(symbol).toUpperCase());
  return { ok: true };
}
async function importWatchlist(id, text) {
  const syms = String(text || '').split(/[\s,;]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
  const added = [], skipped = [];
  for (const s of syms.slice(0, 100)) {
    if (await feeds.lookupAsync(s)) { const r = await addWatchItem(id, s); added.push(r.symbol); } else skipped.push(s);
  }
  return { added, skipped };
}
async function watchlistView(id, { spark = false } = {}) {
  const wl = db.prepare('SELECT * FROM watchlists WHERE id = ?').get(Number(id));
  if (!wl) throw bad('Watchlist not found');
  const items = watchlistItems(id);
  const rows = [];
  for (const it of items) {
    let quote = null, stale = false;
    try { quote = await feeds.getQuote(it.symbol); } catch { stale = true; }
    let sparkline = null;
    if (spark && quote) {
      try {
        const hist = await feeds.getHistory(it.symbol, 30);
        const pts = hist.prices.map(p => p.price);
        const step = Math.max(1, Math.floor(pts.length / 20));
        sparkline = pts.filter((_, i) => i % step === 0).slice(-20);
      } catch { sparkline = null; }
    }
    rows.push({
      symbol: it.symbol, name: quote?.name || feeds.lookup(it.symbol)?.name || it.symbol,
      type: feeds.lookup(it.symbol)?.type, dynamic: !!feeds.lookup(it.symbol)?.dynamic,
      note: it.note, addedTs: it.added_ts,
      price: quote?.price ?? null, pct24h: quote?.pct24h ?? null, stale, sparkline,
    });
  }
  const valid = rows.filter(r => r.pct24h != null);
  const summary = valid.length ? {
    avgPct24h: valid.reduce((a, r) => a + r.pct24h, 0) / valid.length,
    best: valid.reduce((a, r) => (r.pct24h > a.pct24h ? r : a)),
    worst: valid.reduce((a, r) => (r.pct24h < a.pct24h ? r : a)),
  } : null;
  return { id: wl.id, name: wl.name, rows, summary };
}
function touchRecent(symbol) {
  const meta = feeds.lookup(String(symbol || '').toUpperCase());
  if (!meta) return;
  db.prepare('INSERT INTO recent_symbols (symbol, ts) VALUES (?, ?) ON CONFLICT(symbol) DO UPDATE SET ts = excluded.ts').run(meta.symbol, Date.now());
}
function listRecent() {
  return db.prepare('SELECT symbol FROM recent_symbols ORDER BY ts DESC LIMIT 12').all().map(r => r.symbol);
}

/* ================= Screener ================= */
let screenerCache = { ts: 0, rows: [] };
async function screenerBaseRows() {
  if (Date.now() - screenerCache.ts < 60_000 && screenerCache.rows.length) return screenerCache.rows;
  const rows = [];
  try {
    const markets = await feeds.cryptoMarkets();
    for (const m of markets) rows.push({
      symbol: m.symbol, name: m.name, type: 'crypto', price: m.price,
      pct24h: m.pct24h, pct7d: m.pct7d, pct30d: m.pct30d,
      volume24h: m.volume24h, marketCap: m.marketCap,
      category: categoryBySymbol.get(m.symbol) || 'crypto', sector: null,
      rsi: null, relVolume: null, gapPct: null, high52: null, low52: null, maState: null,
      source: 'CoinGecko',
    });
  } catch { /* crypto feed down: rows stay stock-only, freshness shows it */ }
  for (const s of feeds.universe.stocks) {
    try {
      const chart = await feeds.yahooChart(s.symbol, 365);
      const candles = chart.candles;
      if (candles.length < 30) continue;
      const closes = candles.map(c => c.close);
      const last = candles[candles.length - 1];
      const prev = candles[candles.length - 2];
      const at = (n) => candles[Math.max(0, candles.length - 1 - n)];
      const pct = (from) => from ? ((last.close - from.close) / from.close) * 100 : null;
      const vols = candles.map(c => c.volume || 0);
      const avgVol = vols.slice(-30).reduce((a, b) => a + b, 0) / Math.min(30, vols.length);
      const sma50 = indicators.sma(closes, 50);
      const sma200 = indicators.sma(closes, 200);
      let maState = null;
      if (sma50[candles.length - 1] != null && sma200[candles.length - 1] != null) {
        maState = sma50[candles.length - 1] > sma200[candles.length - 1] ? 'above' : 'below';
        for (let i = candles.length - 5; i < candles.length; i++) {
          if (sma50[i - 1] != null && sma200[i - 1] != null && sma50[i] != null && sma200[i] != null) {
            if (sma50[i - 1] <= sma200[i - 1] && sma50[i] > sma200[i]) maState = 'golden-cross';
            if (sma50[i - 1] >= sma200[i - 1] && sma50[i] < sma200[i]) maState = 'death-cross';
          }
        }
      }
      rows.push({
        symbol: s.symbol, name: s.name, type: 'stock', price: chart.metaPrice ?? last.close,
        pct24h: pct(prev), pct7d: pct(at(7)), pct30d: pct(at(30)),
        volume24h: last.volume || null, marketCap: null,
        category: null, sector: sectorBySymbol.get(s.symbol) || null,
        rsi: indicators.rsi(closes, 14)[closes.length - 1],
        relVolume: avgVol > 0 && last.volume ? last.volume / avgVol : null,
        gapPct: prev ? ((last.open - prev.close) / prev.close) * 100 : null,
        high52: chart.meta?.fiftyTwoWeekHigh ?? Math.max(...closes),
        low52: chart.meta?.fiftyTwoWeekLow ?? Math.min(...closes),
        maState, source: 'Yahoo Finance',
      });
    } catch { /* skip unreachable stock */ }
  }
  screenerCache = { ts: Date.now(), rows };
  return rows;
}

const MCAP_TIERS = { mega: [200e9, Infinity], large: [10e9, 200e9], mid: [2e9, 10e9], small: [300e6, 2e9], micro: [0, 300e6] };
async function runScreener(params = {}) {
  let rows = await screenerBaseRows();
  if (params.type) rows = rows.filter(r => r.type === params.type);
  const num = (v) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : null);
  const minPrice = num(params.minPrice), maxPrice = num(params.maxPrice);
  if (minPrice != null) rows = rows.filter(r => r.price >= minPrice);
  if (maxPrice != null) rows = rows.filter(r => r.price <= maxPrice);
  for (const [key, field] of [['minPct24h', 'pct24h'], ['minPct7d', 'pct7d'], ['minPct30d', 'pct30d']]) {
    const v = num(params[key]);
    if (v != null) rows = rows.filter(r => r[field] != null && r[field] >= v);
  }
  const minVol = num(params.minVolume);
  if (minVol != null) rows = rows.filter(r => r.volume24h != null && r.volume24h >= minVol);
  const minMcap = num(params.minMcap), maxMcap = num(params.maxMcap);
  if (minMcap != null) rows = rows.filter(r => r.marketCap != null && r.marketCap >= minMcap);
  if (maxMcap != null) rows = rows.filter(r => r.marketCap != null && r.marketCap <= maxMcap);
  if (params.mcapTier && MCAP_TIERS[params.mcapTier]) {
    const [lo, hi] = MCAP_TIERS[params.mcapTier];
    rows = rows.filter(r => r.marketCap != null && r.marketCap >= lo && r.marketCap < hi);
  }
  if (params.sector) rows = rows.filter(r => (r.sector || '').toLowerCase().includes(String(params.sector).toLowerCase()));
  if (params.category) rows = rows.filter(r => (r.category || '').toLowerCase() === String(params.category).toLowerCase());
  const minRvol = num(params.minRelVolume);
  if (minRvol != null) rows = rows.filter(r => r.relVolume != null && r.relVolume >= minRvol);
  const minGap = num(params.minGapPct);
  if (minGap != null) rows = rows.filter(r => r.gapPct != null && Math.abs(r.gapPct) >= minGap);
  if (params.near52 === 'high') rows = rows.filter(r => r.high52 && r.price >= 0.98 * r.high52);
  if (params.near52 === 'low') rows = rows.filter(r => r.low52 && r.price <= 1.02 * r.low52);
  const rsiMin = num(params.rsiMin), rsiMax = num(params.rsiMax);
  if (rsiMin != null) rows = rows.filter(r => r.rsi != null && r.rsi >= rsiMin);
  if (rsiMax != null) rows = rows.filter(r => r.rsi != null && r.rsi <= rsiMax);
  if (params.maCross) rows = rows.filter(r => r.maState === params.maCross);
  const sortField = ['price', 'pct24h', 'pct7d', 'pct30d', 'volume24h', 'marketCap', 'rsi', 'relVolume'].includes(params.sort) ? params.sort : 'pct30d';
  const dir = params.dir === 'asc' ? 1 : -1;
  rows.sort((a, b) => ((a[sortField] ?? -Infinity) - (b[sortField] ?? -Infinity)) * dir);
  return { rows, asOf: Date.now(), note: 'Stock rows carry full technicals from the Yahoo 1y series. Crypto technicals (RSI/MA/52w) are not published by the free CoinGecko markets endpoint, so those filters apply to stocks; crypto rows are filtered on price/change/volume/market-cap.' };
}
const SCREENER_PRESETS = {
  'utility-climbers': { label: 'Utility climbers (v2 board criteria, screener view)', params: { type: 'crypto', minPrice: 0.005, maxPrice: 0.05, minPct30d: 0, sort: 'pct30d' } },
  'top-movers': { label: 'Top movers (30d)', params: { sort: 'pct30d', dir: 'desc' } },
  'high-volume-under-1': { label: 'High volume under $1', params: { maxPrice: 1, sort: 'volume24h', dir: 'desc' } },
};
function listScreenerPresets() {
  const saved = db.prepare('SELECT * FROM screener_presets ORDER BY name').all()
    .map(r => ({ id: r.id, name: r.name, params: JSON.parse(r.params), saved: true }));
  const builtins = Object.entries(SCREENER_PRESETS).map(([key, v]) => ({ id: key, name: v.label, params: v.params, saved: false }));
  return [...builtins, ...saved];
}
function saveScreenerPreset(name, params) {
  name = String(name || '').trim().slice(0, 60);
  if (!name) throw bad('name is required');
  db.prepare('INSERT INTO screener_presets (name, params) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET params = excluded.params')
    .run(name, JSON.stringify(params || {}));
  return { ok: true, name };
}
function deleteScreenerPreset(id) { db.prepare('DELETE FROM screener_presets WHERE id = ?').run(Number(id)); return { ok: true }; }
function rowsToCsv(rows) {
  const head = 'symbol,name,type,price,pct24h,pct7d,pct30d,volume24h,marketCap,rsi,relVolume,sector,category';
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [head, ...rows.map(r => [r.symbol, r.name, r.type, r.price, r.pct24h, r.pct7d, r.pct30d, r.volume24h, r.marketCap, r.rsi, r.relVolume, r.sector, r.category].map(esc).join(','))].join('\n');
}
async function sectorRotation() {
  const rows = (await screenerBaseRows()).filter(r => r.type === 'stock' && r.sector);
  const by = new Map();
  for (const r of rows) {
    const arr = by.get(r.sector) || [];
    arr.push(r); by.set(r.sector, arr);
  }
  return [...by.entries()].map(([sector, arr]) => ({
    sector, count: arr.length,
    avgPct7d: arr.reduce((a, r) => a + (r.pct7d || 0), 0) / arr.length,
    avgPct30d: arr.reduce((a, r) => a + (r.pct30d || 0), 0) / arr.length,
    leaders: arr.sort((a, b) => (b.pct30d || 0) - (a.pct30d || 0)).slice(0, 3).map(r => r.symbol),
  })).sort((a, b) => b.avgPct30d - a.avgPct30d);
}

/* ================= FIFO journal + stats ================= */
function fifo(trades) {
  const lotsBySymbol = new Map();
  const pairs = [];
  for (const t of trades) {
    const lots = lotsBySymbol.get(t.symbol) || [];
    if (t.side === 'buy') {
      lots.push({ qty: t.qty, price: t.price, ts: t.ts, tradeId: t.id, source: t.source, name: t.name, assetType: t.asset_type });
    } else {
      let remaining = t.qty;
      while (remaining > 1e-12 && lots.length) {
        const lot = lots[0];
        const take = Math.min(lot.qty, remaining);
        const pnl = (t.price - lot.price) * take;
        pairs.push({
          symbol: t.symbol, name: t.name, assetType: t.asset_type, qty: take,
          entryPrice: lot.price, exitPrice: t.price, entryTs: lot.ts, exitTs: t.ts,
          holdingMs: t.ts - lot.ts, pnl, pnlPct: lot.price ? ((t.price - lot.price) / lot.price) * 100 : 0,
          entryTradeId: lot.tradeId, exitTradeId: t.id, entrySource: lot.source, source: t.source,
        });
        lot.qty -= take; remaining -= take;
        if (lot.qty <= 1e-12) lots.shift();
      }
    }
    lotsBySymbol.set(t.symbol, lots);
  }
  const openLots = [];
  for (const [symbol, lots] of lotsBySymbol) for (const l of lots) openLots.push({ symbol, ...l });
  return { pairs, openLots };
}
function tradeStats(pairs) {
  const wins = pairs.filter(p => p.pnl > 0);
  const losses = pairs.filter(p => p.pnl <= 0);
  const perSource = {};
  for (const src of ['agent', 'manual', 'graded-pick']) {
    const ps = pairs.filter(p => p.source === src);
    if (!ps.length) continue;
    const w = ps.filter(p => p.pnl > 0);
    perSource[src] = {
      trades: ps.length, winRatePct: (w.length / ps.length) * 100,
      realizedPnl: ps.reduce((a, p) => a + p.pnl, 0),
      avgPnlPct: ps.reduce((a, p) => a + p.pnlPct, 0) / ps.length,
    };
  }
  return {
    closedTrades: pairs.length,
    wins: wins.length, losses: losses.length,
    winRatePct: pairs.length ? (wins.length / pairs.length) * 100 : null,
    avgWinPct: wins.length ? wins.reduce((a, p) => a + p.pnlPct, 0) / wins.length : null,
    avgLossPct: losses.length ? losses.reduce((a, p) => a + p.pnlPct, 0) / losses.length : null,
    realizedPnl: pairs.reduce((a, p) => a + p.pnl, 0),
    best: pairs.length ? pairs.reduce((a, p) => (p.pnl > a.pnl ? p : a)) : null,
    worst: pairs.length ? pairs.reduce((a, p) => (p.pnl < a.pnl ? p : a)) : null,
    perSource,
  };
}
function journal() {
  const { pairs, openLots } = fifo(paper.allTrades());
  const notes = new Map(db.prepare('SELECT * FROM trade_notes').all().map(n => [n.trade_id, n]));
  const withNotes = pairs.map(p => ({
    ...p,
    note: notes.get(p.exitTradeId)?.note || null,
    tags: notes.get(p.exitTradeId)?.tags ? notes.get(p.exitTradeId).tags.split(',').filter(Boolean) : [],
  }));
  return { pairs: withNotes.sort((a, b) => b.exitTs - a.exitTs), openLots, stats: tradeStats(pairs) };
}
function setTradeNote(tradeId, note, tags) {
  db.prepare('INSERT INTO trade_notes (trade_id, note, tags) VALUES (?,?,?) ON CONFLICT(trade_id) DO UPDATE SET note = excluded.note, tags = excluded.tags')
    .run(Number(tradeId), note != null ? String(note).slice(0, 500) : null, Array.isArray(tags) ? tags.map(t => String(t).slice(0, 30)).join(',') : (tags || null));
  return { ok: true };
}
function tradesCsv() {
  const head = 'id,ts,side,symbol,name,asset_type,qty,price,total,source,rationale,account_id,order_id';
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [head, ...paper.allTrades().map(t => [t.id, new Date(t.ts).toISOString(), t.side, t.symbol, t.name, t.asset_type, t.qty, t.price, t.total, t.source, t.rationale, t.account_id, t.order_id].map(esc).join(','))].join('\n');
}
function importTradesCsv(text) {
  const lines = String(text || '').trim().split(/\r?\n/).slice(1).filter(Boolean);
  let imported = 0;
  const errors = [];
  for (const [i, line] of lines.entries()) {
    const parts = line.split(',').map(x => x.trim());
    // expected: ts,side,symbol,qty,price[,source]
    const [tsRaw, side, symbolRaw, qtyRaw, priceRaw, sourceRaw] = parts;
    const symbol = String(symbolRaw || '').toUpperCase();
    const meta = feeds.lookup(symbol);
    const qty = Number(qtyRaw), price = Number(priceRaw);
    const ts = tsRaw ? new Date(tsRaw).getTime() : Date.now();
    if (!meta || !['buy', 'sell'].includes(side) || !(qty > 0) || !(price > 0)) { errors.push(`row ${i + 2}: invalid (symbol/side/qty/price)`); continue; }
    const source = ['agent', 'manual', 'graded-pick', 'operator'].includes(sourceRaw) ? sourceRaw : 'manual';
    if (side === 'buy') {
      if (qty * price > paper.cash()) { errors.push(`row ${i + 2}: insufficient paper cash`); continue; }
      paper.setCash(paper.cash() - qty * price);
      paper.applyBuy(symbol, meta.name, meta.type, qty, price, source);
    } else {
      const sold = paper.applySell(symbol, qty);
      if (!(sold > 0)) { errors.push(`row ${i + 2}: no open position to sell`); continue; }
      paper.setCash(paper.cash() + sold * price);
    }
    paper.recordTrade({ side, symbol, name: meta.name, assetType: meta.type, qty, price, source, rationale: 'Imported from CSV (paper history import).', ts });
    imported++;
  }
  return { imported, errors };
}

/* ================= Analytics ================= */
let lastSnapshotTs = 0;
async function snapshotEquity(force = false) {
  if (!force && Date.now() - lastSnapshotTs < 55_000) return null;
  const pf = await paper.portfolio();
  db.prepare('INSERT INTO equity_snapshots (account_id, ts, equity, cash) VALUES (?,?,?,?)')
    .run(paper.activeAccountId(), Date.now(), pf.equity, pf.cash);
  lastSnapshotTs = Date.now();
  return pf;
}
function equityCurve() {
  return db.prepare('SELECT ts, equity, cash FROM equity_snapshots WHERE account_id = ? ORDER BY ts ASC').all(paper.activeAccountId());
}
function equityCsv() {
  return ['ts,equity,cash', ...equityCurve().map(r => `${new Date(r.ts).toISOString()},${r.equity},${r.cash}`)].join('\n');
}
function curveStats(curve) {
  if (curve.length < 2) return { sharpe: null, maxDrawdownPct: 0, note: 'Equity curve needs at least 2 snapshots (recorded every live cycle).' };
  let peak = -Infinity, maxDd = 0;
  for (const p of curve) { peak = Math.max(peak, p.equity); if (peak > 0) maxDd = Math.min(maxDd, ((p.equity - peak) / peak) * 100); }
  // Daily returns for Sharpe (last snapshot per ET day)
  const byDay = new Map();
  for (const p of curve) byDay.set(new Date(p.ts).toISOString().slice(0, 10), p.equity);
  const days = [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, v]) => v);
  const rets = [];
  for (let i = 1; i < days.length; i++) if (days[i - 1] > 0) rets.push((days[i] - days[i - 1]) / days[i - 1]);
  let sharpe = null;
  if (rets.length >= 2) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));
    if (sd > 0) sharpe = (mean / sd) * Math.sqrt(252);
  }
  return { sharpe, maxDrawdownPct: maxDd, days: days.length, note: sharpe == null ? 'Sharpe needs >= 3 days of snapshots.' : 'Sharpe from daily equity snapshots, risk-free rate 0 (estimate).' };
}
async function dailyCloses(symbol, days = 90) {
  const meta = await feeds.lookupAsync(symbol);
  if (!meta) return new Map();
  try {
    if (meta.type === 'stock') {
      const chart = await feeds.yahooChart(meta.symbol, days + 2);
      return new Map(chart.candles.map(c => [new Date(c.t).toISOString().slice(0, 10), c.close]));
    }
    const hist = await feeds.cryptoHistory(meta.coingeckoId, days, { withOhlc: false });
    const byDay = new Map();
    for (const p of hist.prices) byDay.set(new Date(p.t).toISOString().slice(0, 10), p.price);
    return byDay;
  } catch { return new Map(); }
}
async function analytics() {
  const pf = await paper.portfolio();
  const { pairs } = fifo(paper.allTrades());
  const stats = tradeStats(pairs);
  const curve = equityCurve();
  const cs = curveStats(curve);
  // Allocation by asset + by sector/class
  const byAsset = pf.positions.map(p => ({ symbol: p.symbol, value: p.value, weightPct: pf.equity ? (p.value / pf.equity) * 100 : 0 }));
  const byClass = { crypto: 0, stock: 0, cash: pf.cash };
  const bySector = {};
  for (const p of pf.positions) {
    byClass[p.type] = (byClass[p.type] || 0) + p.value;
    const key = p.type === 'crypto' ? 'Crypto' : (sectorBySymbol.get(p.symbol) || 'Other stocks');
    bySector[key] = (bySector[key] || 0) + p.value;
  }
  // Beta + correlation for held symbols (90d daily closes vs ^GSPC)
  const spx = new Map();
  try {
    const chart = await feeds.yahooChart('^GSPC', 92);
    for (const c of chart.candles) spx.set(new Date(c.t).toISOString().slice(0, 10), c.close);
  } catch { /* benchmark unavailable */ }
  const held = pf.positions.slice(0, 8);
  const seriesBySymbol = {};
  const betas = {};
  for (const p of held) {
    const series = await dailyCloses(p.symbol, 90);
    seriesBySymbol[p.symbol] = series;
    const dates = [...series.keys()].filter(d => spx.has(d)).sort();
    if (dates.length >= 10) {
      const ra = dates.slice(1).map((d, i) => (series.get(d) - series.get(dates[i])) / series.get(dates[i]));
      const rb = dates.slice(1).map((d, i) => (spx.get(d) - spx.get(dates[i])) / spx.get(dates[i]));
      const meanB = rb.reduce((a, b) => a + b, 0) / rb.length;
      const varB = rb.reduce((a, b) => a + (b - meanB) ** 2, 0);
      const meanA = ra.reduce((a, b) => a + b, 0) / ra.length;
      const cov = ra.reduce((a, v, i) => a + (v - meanA) * (rb[i] - meanB), 0);
      betas[p.symbol] = varB > 0 ? cov / varB : null;
    } else betas[p.symbol] = null;
  }
  const corrSymbols = held.map(p => p.symbol);
  const correlation = {};
  for (const a of corrSymbols) {
    correlation[a] = {};
    for (const b of corrSymbols) {
      const sa = seriesBySymbol[a], sb = seriesBySymbol[b];
      const dates = [...sa.keys()].filter(d => sb.has(d)).sort();
      if (dates.length < 10) { correlation[a][b] = a === b ? 1 : null; continue; }
      const ra = dates.slice(1).map((d, i) => (sa.get(d) - sa.get(dates[i])) / sa.get(dates[i]));
      const rb = dates.slice(1).map((d, i) => (sb.get(d) - sb.get(dates[i])) / sb.get(dates[i]));
      const ma = ra.reduce((x, y) => x + y, 0) / ra.length, mb = rb.reduce((x, y) => x + y, 0) / rb.length;
      const cov = ra.reduce((x, v, i) => x + (v - ma) * (rb[i] - mb), 0);
      const va = Math.sqrt(ra.reduce((x, v) => x + (v - ma) ** 2, 0)), vb = Math.sqrt(rb.reduce((x, v) => x + (v - mb) ** 2, 0));
      correlation[a][b] = va > 0 && vb > 0 ? cov / (va * vb) : null;
    }
  }
  // Risk meter: concentration (HHI) + realised vol of held names
  const weights = pf.positions.map(p => (pf.equity ? p.value / pf.equity : 0));
  const hhi = weights.reduce((a, w) => a + w * w, 0);
  const maxWeight = weights.length ? Math.max(...weights) : 0;
  const riskScore = Math.round(clamp(hhi * 60 + maxWeight * 40, 0, 100));
  // Dividends (trailing 12m from Yahoo chart events, held stocks)
  const dividends = [];
  for (const p of pf.positions.filter(x => x.type === 'stock')) {
    try {
      const chart = await feeds.yahooChart(p.symbol, 365);
      const cutoff = Date.now() - 365 * 86400_000;
      const perShare = (chart.dividends || []).filter(d => d.t >= cutoff).reduce((a, d) => a + d.amount, 0);
      dividends.push({ symbol: p.symbol, perShare12m: perShare, estIncome12m: perShare * p.qty, events: (chart.dividends || []).filter(d => d.t >= cutoff).length, source: 'Yahoo Finance chart events' });
    } catch { dividends.push({ symbol: p.symbol, perShare12m: null, estIncome12m: null, events: 0, source: 'unavailable' }); }
  }
  // Daily realized P/L calendar
  const dailyPnl = {};
  for (const p of pairs) {
    const day = new Date(p.exitTs).toISOString().slice(0, 10);
    dailyPnl[day] = (dailyPnl[day] || 0) + p.pnl;
  }
  return {
    asOf: Date.now(), portfolio: pf, stats,
    realizedPnl: stats.realizedPnl, unrealizedPnl: pf.unrealizedPnlUsd,
    allocation: { byAsset, byClass, bySector },
    exposure: { cryptoPct: pf.equity ? (byClass.crypto / pf.equity) * 100 : 0, stockPct: pf.equity ? (byClass.stock / pf.equity) * 100 : 0, cashPct: pf.equity ? (pf.cash / pf.equity) * 100 : 0 },
    curve, curveStats: cs, betas, correlation,
    risk: { score: riskScore, label: riskScore >= 66 ? 'High' : riskScore >= 33 ? 'Moderate' : 'Low', maxWeightPct: maxWeight * 100, hhi },
    dividends, dailyPnl,
    benchmarkNote: 'Beta/correlation vs S&P 500 (^GSPC) from 90d daily closes — estimates from free data.',
  };
}
async function benchmark(days = 30) {
  const chart = await feeds.yahooChart('^GSPC', days);
  const pts = chart.prices;
  if (!pts.length) throw bad('Benchmark data unavailable');
  const first = pts[0].price;
  const series = pts.map(p => ({ t: p.t, value: ((p.price - first) / first) * 100 }));
  const curve = equityCurve().filter(p => p.ts >= pts[0].t);
  let portfolioSeries = [];
  if (curve.length >= 2) {
    const startEq = curve[0].equity;
    portfolioSeries = curve.map(p => ({ t: p.ts, value: startEq ? ((p.equity - startEq) / startEq) * 100 : 0 }));
  }
  return {
    symbol: '^GSPC', name: 'S&P 500', source: 'Yahoo Finance', days,
    benchmarkReturnPct: series[series.length - 1].value,
    portfolioReturnPct: portfolioSeries.length ? portfolioSeries[portfolioSeries.length - 1].value : null,
    series, portfolioSeries,
    note: portfolioSeries.length ? undefined : 'Portfolio curve needs live-cycle snapshots; benchmark shown alone until then.',
  };
}
async function whatIf(pct, useBeta = false) {
  const pf = await paper.portfolio();
  const a = await analytics().catch(() => null);
  let shocked = pf.cash;
  const perPosition = pf.positions.map(p => {
    const beta = useBeta && a ? (a.betas[p.symbol] ?? 1) : 1;
    const newValue = p.value * (1 + (pct / 100) * beta);
    shocked += newValue;
    return { symbol: p.symbol, valueNow: p.value, valueShocked: newValue, betaUsed: beta };
  });
  return { shockPct: pct, useBeta, equityNow: pf.equity, equityShocked: shocked, impactUsd: shocked - pf.equity, impactPct: pf.equity ? ((shocked - pf.equity) / pf.equity) * 100 : 0, perPosition };
}
function weeklyReport() {
  const since = Date.now() - 7 * 86400_000;
  const trades = paper.allTrades().filter(t => t.ts >= since);
  const { pairs } = fifo(paper.allTrades());
  const weekPairs = pairs.filter(p => p.exitTs >= since);
  const curve = equityCurve().filter(p => p.ts >= since);
  return {
    periodDays: 7, generatedAt: Date.now(),
    tradesExecuted: trades.length,
    buys: trades.filter(t => t.side === 'buy').length,
    sells: trades.filter(t => t.side === 'sell').length,
    closedTrades: weekPairs.length,
    realizedPnl: weekPairs.reduce((a, p) => a + p.pnl, 0),
    winRatePct: weekPairs.length ? (weekPairs.filter(p => p.pnl > 0).length / weekPairs.length) * 100 : null,
    equityStart: curve.length ? curve[0].equity : null,
    equityEnd: curve.length ? curve[curve.length - 1].equity : null,
    equityChangePct: curve.length >= 2 && curve[0].equity ? ((curve[curve.length - 1].equity - curve[0].equity) / curve[0].equity) * 100 : null,
    bySource: ['agent', 'manual', 'graded-pick'].map(src => ({ source: src, trades: trades.filter(t => t.source === src).length })),
    note: 'Auto-generated from the paper trade log + equity snapshots. Paper only.',
  };
}

/* ================= Alert rules engine ================= */
const RULE_KINDS = ['price_above', 'price_below', 'pct24h_move', 'volume_spike', 'grade_change', 'indicator_cross', 'new_52w', 'earnings_within', 'watchlist_move'];
function listRules() { return db.prepare('SELECT * FROM alert_rules ORDER BY ts DESC').all().map(r => ({ ...r, params: JSON.parse(r.params || '{}') })); }
function createRule(input) {
  if (!RULE_KINDS.includes(input.kind)) throw bad(`kind must be one of ${RULE_KINDS.join(', ')}`);
  const symbol = input.symbol ? String(input.symbol).toUpperCase() : null;
  if (symbol && !feeds.lookup(symbol)) throw bad(`Symbol ${symbol} is not in the universe — open its quote or report once so it can be validated as a US-listed stock, then create the rule`);
  if (input.kind === 'watchlist_move' && !input.watchlistId) throw bad('watchlist_move rules require watchlistId');
  if (input.kind !== 'watchlist_move' && !symbol) throw bad('symbol is required for this rule kind');
  const info = db.prepare('INSERT INTO alert_rules (ts, symbol, watchlist_id, kind, params, label) VALUES (?,?,?,?,?,?)')
    .run(Date.now(), symbol, input.watchlistId || null, input.kind, JSON.stringify(input.params || {}), input.label ? String(input.label).slice(0, 120) : null);
  return getRule(Number(info.lastInsertRowid));
}
function getRule(id) {
  const r = db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(Number(id));
  return r ? { ...r, params: JSON.parse(r.params || '{}') } : null;
}
function updateRule(id, patch) {
  const r = getRule(id);
  if (!r) throw bad('Rule not found');
  if (patch.active !== undefined) db.prepare('UPDATE alert_rules SET active = ? WHERE id = ?').run(patch.active ? 1 : 0, r.id);
  if (patch.snoozeHours) db.prepare('UPDATE alert_rules SET snoozed_until = ? WHERE id = ?').run(Date.now() + Number(patch.snoozeHours) * 3600_000, r.id);
  if (patch.unsnooze) db.prepare('UPDATE alert_rules SET snoozed_until = NULL WHERE id = ?').run(r.id);
  if (patch.params) db.prepare('UPDATE alert_rules SET params = ? WHERE id = ?').run(JSON.stringify(patch.params), r.id);
  return getRule(id);
}
function deleteRule(id) { db.prepare('DELETE FROM alert_rules WHERE id = ?').run(Number(id)); return { ok: true }; }

/**
 * Evaluate all rules. ctx getters are injectable for tests:
 *  quoteFn(symbol) -> { price, pct24h, volume24h, fiftyTwoWeekHigh, fiftyTwoWeekLow } | null
 *  historyFn(symbol) -> candles [{close, volume}] (oldest→newest)
 *  gradesFn(symbol) -> { gradeScore, grade } | null
 *  earningsFn() -> { available, rows: [{symbol, date}] }
 */
async function evaluateAlertRules(ctx = {}) {
  const quoteFn = ctx.quoteFn || (async (s) => {
    try {
      const meta = feeds.lookup(s);
      if (meta && meta.type === 'stock') return await feeds.yahooQuote(s);
      return await feeds.getQuote(s);
    } catch { return null; }
  });
  const historyFn = ctx.historyFn || (async (s) => { try { const h = await feeds.getHistory(s, 90); return h.candles?.length ? h.candles : h.prices.map(p => ({ close: p.price, volume: 0 })); } catch { return []; } });
  const gradesFn = ctx.gradesFn || (async () => null);
  const earningsFn = ctx.earningsFn || (async () => ({ available: false, rows: [] }));
  const digest = !!getSetting('cfg:alertDigest', false);
  const fired = [];
  const pending = [];
  const emit = (rule, symbol, message) => {
    fired.push({ ruleId: rule.id, symbol, message });
    if (digest) pending.push(message);
    else addAlert('rule', symbol, message);
    db.prepare('UPDATE alert_rules SET last_fired_ts = ? WHERE id = ?').run(Date.now(), rule.id);
  };
  const setState = (rule, state) => db.prepare('UPDATE alert_rules SET last_state = ? WHERE id = ?').run(state, rule.id);

  for (const rule of listRules()) {
    if (!rule.active) continue;
    if (rule.snoozed_until && rule.snoozed_until > Date.now()) continue;
    const P = rule.params || {};
    try {
      if (rule.kind === 'watchlist_move') {
        const items = watchlistItems(rule.watchlist_id);
        for (const it of items) {
          const q = await quoteFn(it.symbol);
          if (!q || q.pct24h == null) continue;
          const key = `fired:${it.symbol}:${new Date().toISOString().slice(0, 10)}`;
          if (Math.abs(q.pct24h) >= Number(P.pct || 10) && rule.last_state !== key) {
            emit(rule, it.symbol, `Watchlist move: ${it.symbol} moved ${q.pct24h >= 0 ? '+' : ''}${q.pct24h.toFixed(1)}% in 24h (rule threshold ${P.pct || 10}%).`);
            setState(rule, key);
          }
        }
        continue;
      }
      const q = await quoteFn(rule.symbol);
      if (!q || !(q.price > 0)) continue;
      const price = q.price;
      if (rule.kind === 'price_above' || rule.kind === 'price_below') {
        const target = Number(P.price);
        if (!(target > 0)) continue;
        const hit = rule.kind === 'price_above' ? price >= target : price <= target;
        const state = hit ? 'hit' : 'clear';
        if (hit && rule.last_state !== 'hit') emit(rule, rule.symbol, `Alert: ${rule.symbol} is ${rule.kind === 'price_above' ? 'at/above' : 'at/below'} your $${target} level — live price ${price}.`);
        setState(rule, state);
      } else if (rule.kind === 'pct24h_move') {
        if (q.pct24h == null) continue;
        const hit = Math.abs(q.pct24h) >= Number(P.pct || 10);
        const state = hit ? 'hit' : 'clear';
        if (hit && rule.last_state !== 'hit') emit(rule, rule.symbol, `Alert: ${rule.symbol} moved ${q.pct24h >= 0 ? '+' : ''}${q.pct24h.toFixed(1)}% in 24h (threshold ${P.pct || 10}%).`);
        setState(rule, state);
      } else if (rule.kind === 'volume_spike') {
        const candles = await historyFn(rule.symbol);
        const vols = candles.map(c => c.volume || 0).filter(v => v > 0);
        if (vols.length < 10 || q.volume24h == null) continue;
        const avg = vols.slice(-21, -1).reduce((a, b) => a + b, 0) / Math.min(20, vols.length - 1);
        const ratio = avg > 0 ? q.volume24h / avg : 0;
        const hit = ratio >= Number(P.multiple || 2);
        const state = hit ? 'hit' : 'clear';
        if (hit && rule.last_state !== 'hit') emit(rule, rule.symbol, `Volume spike: ${rule.symbol} 24h volume is ${ratio.toFixed(1)}× its 20-day average.`);
        setState(rule, state);
      } else if (rule.kind === 'indicator_cross') {
        const candles = await historyFn(rule.symbol);
        const closes = candles.map(c => c.close);
        if (closes.length < 25) continue;
        const period = Number(P.period || 20);
        const series = P.indicator === 'ema' ? indicators.ema(closes, period) : indicators.sma(closes, period);
        const nowLine = series[series.length - 1];
        const prevLine = series[series.length - 2];
        const prevClose = closes[closes.length - 2];
        if (nowLine == null || prevLine == null) continue;
        const crossedUp = prevClose <= prevLine && price > nowLine;
        const crossedDown = prevClose >= prevLine && price < nowLine;
        const dir = P.direction || 'above';
        if ((dir === 'above' && crossedUp) || (dir === 'below' && crossedDown)) {
          const key = `cross:${new Date().toISOString().slice(0, 10)}:${dir}`;
          if (rule.last_state !== key) { emit(rule, rule.symbol, `Indicator cross: ${rule.symbol} crossed ${dir} its ${period}-period ${P.indicator === 'ema' ? 'EMA' : 'SMA'} (${nowLine.toFixed(6)}) at live price ${price}.`); setState(rule, key); }
        }
      } else if (rule.kind === 'new_52w') {
        let hi = q.fiftyTwoWeekHigh, lo = q.fiftyTwoWeekLow, rangeLabel = '52-week';
        if (hi == null) {
          const candles = await historyFn(rule.symbol);
          if (candles.length) { hi = Math.max(...candles.map(c => c.high ?? c.close)); lo = Math.min(...candles.map(c => c.low ?? c.close)); rangeLabel = 'tracked-range (90d history — free feed publishes no 52w range for crypto)'; }
        }
        if (hi != null && price >= hi && rule.last_state !== 'high') { emit(rule, rule.symbol, `New ${rangeLabel} high: ${rule.symbol} at ${price} (prior high ${hi}).`); setState(rule, 'high'); }
        else if (lo != null && price <= lo && rule.last_state !== 'low') { emit(rule, rule.symbol, `New ${rangeLabel} low: ${rule.symbol} at ${price} (prior low ${lo}).`); setState(rule, 'low'); }
        else if (hi != null && price < hi && lo != null && price > lo) setState(rule, 'inside');
      } else if (rule.kind === 'grade_change') {
        const g = await gradesFn(rule.symbol);
        if (!g) continue;
        const key = `${g.grade}:${g.gradeScore}`;
        if (rule.last_state && rule.last_state !== key) emit(rule, rule.symbol, `Utility grade change for ${rule.symbol}: ${rule.last_state} → ${key}.`);
        setState(rule, key);
      } else if (rule.kind === 'earnings_within') {
        const earn = await earningsFn();
        if (!earn || !earn.available) continue; // honest: no data, no fire
        const days = Number(P.days || 7);
        const hit = earn.rows.find(r => r.symbol === rule.symbol && (new Date(r.date).getTime() - Date.now()) <= days * 86400_000 && new Date(r.date).getTime() >= Date.now() - 86400_000);
        if (hit && rule.last_state !== `earn:${hit.date}`) {
          emit(rule, rule.symbol, `Earnings soon: ${rule.symbol} reports on ${hit.date} (within ${days} days).`);
          setState(rule, `earn:${hit.date}`);
        }
      }
    } catch { /* one bad rule never breaks the cycle */ }
  }
  if (digest && pending.length) addAlert('rule-digest', null, `Alert digest (${pending.length}): ${pending.join(' · ')}`);
  return fired;
}
function listAlertsFiltered({ kind, q, limit = 50 } = {}) {
  let sql = 'SELECT * FROM alerts';
  const conds = [], vals = [];
  if (kind) { conds.push('kind = ?'); vals.push(kind); }
  if (q) { conds.push('(message LIKE ? OR symbol LIKE ?)'); vals.push(`%${q}%`, `%${q}%`); }
  if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
  sql += ' ORDER BY ts DESC LIMIT ?';
  vals.push(Math.min(Number(limit) || 50, 300));
  return db.prepare(sql).all(...vals);
}

/* ================= Accounts (#91-95) ================= */
function listAccounts() {
  return db.prepare('SELECT * FROM accounts ORDER BY id').all().map(a => ({ ...a, active: a.id === paper.activeAccountId() }));
}
function createAccount(name, startingCash) {
  name = String(name || '').trim().slice(0, 40);
  const start = Number(startingCash);
  if (!name) throw bad('name is required');
  if (!(start > 0)) throw bad('startingCash must be > 0');
  try {
    const info = db.prepare('INSERT INTO accounts (name, starting_cash, created_ts) VALUES (?,?,?)').run(name, start, Date.now());
    const id = Number(info.lastInsertRowid);
    setSetting(`acct:${id}:cash`, start);
    db.prepare('INSERT INTO cash_ledger (account_id, ts, kind, amount, note) VALUES (?,?,?,?,?)').run(id, Date.now(), 'open', start, `Account opened with $${start}`);
    return { id, name, startingCash: start };
  } catch { throw bad(`Account "${name}" already exists`); }
}
function switchAccount(id) {
  const acct = db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(id));
  if (!acct) throw bad('Account not found');
  setSetting('account:activeId', acct.id);
  return acct;
}
function cashActivity(amount, kind) {
  const amt = Number(amount);
  if (!(amt > 0)) throw bad('amount must be > 0');
  if (kind === 'withdraw' && amt > paper.cash()) throw bad('Insufficient paper cash to withdraw');
  paper.setCash(kind === 'deposit' ? paper.cash() + amt : paper.cash() - amt);
  paper.ledger(kind, kind === 'deposit' ? amt : -amt, `Fake-cash ${kind} (paper only)`);
  return { cash: paper.cash() };
}
function listLedger(limit = 100) {
  return db.prepare('SELECT * FROM cash_ledger WHERE account_id = ? ORDER BY ts DESC LIMIT ?').all(paper.activeAccountId(), Math.min(Number(limit) || 100, 500));
}

/* ================= Checklists / thesis / annotations / compare ================= */
const CHECKLIST_DEFAULTS = ['Business model understood', 'Checked recent news', 'Liquidity acceptable (volume)', 'Position size within risk rules', 'Stop / exit level decided', 'Not a meme (or meme risk accepted)'];
function getChecklist(symbol) {
  symbol = String(symbol).toUpperCase();
  const stored = new Map(db.prepare('SELECT * FROM checklists WHERE symbol = ?').all(symbol).map(r => [r.item, !!r.checked]));
  return CHECKLIST_DEFAULTS.map(item => ({ item, checked: stored.get(item) || false }));
}
function setChecklistItem(symbol, item, checked) {
  if (!CHECKLIST_DEFAULTS.includes(item)) throw bad('Unknown checklist item');
  db.prepare('INSERT INTO checklists (symbol, item, checked) VALUES (?,?,?) ON CONFLICT(symbol, item) DO UPDATE SET checked = excluded.checked')
    .run(String(symbol).toUpperCase(), item, checked ? 1 : 0);
  return { ok: true };
}
function setThesis(symbol, thesis) {
  db.prepare('INSERT INTO position_notes (symbol, thesis, updated_ts) VALUES (?,?,?) ON CONFLICT(symbol) DO UPDATE SET thesis = excluded.thesis, updated_ts = excluded.updated_ts')
    .run(String(symbol).toUpperCase(), String(thesis || '').slice(0, 1000), Date.now());
  return { ok: true };
}
function getThesis(symbol) {
  const r = db.prepare('SELECT * FROM position_notes WHERE symbol = ?').get(String(symbol).toUpperCase());
  return r ? r.thesis : null;
}
function listAnnotations(symbol) { return db.prepare('SELECT * FROM annotations WHERE symbol = ? ORDER BY ts DESC').all(String(symbol).toUpperCase()); }
function addAnnotation(symbol, text, price) {
  const info = db.prepare('INSERT INTO annotations (symbol, ts, price, text) VALUES (?,?,?,?)')
    .run(String(symbol).toUpperCase(), Date.now(), price != null ? Number(price) : null, String(text || '').slice(0, 300));
  return { id: Number(info.lastInsertRowid) };
}
function deleteAnnotation(id) { db.prepare('DELETE FROM annotations WHERE id = ?').run(Number(id)); return { ok: true }; }
async function compareAssets(aSym, bSym) {
  const one = async (sym) => {
    const meta = await feeds.lookupAsync(String(sym || '').toUpperCase());
    if (!meta) throw bad(`Unknown symbol ${sym}`);
    const q = await feeds.getQuote(meta.symbol).catch(() => null);
    const rows = await screenerBaseRows().catch(() => []);
    const row = rows.find(r => r.symbol === meta.symbol) || null;
    return {
      symbol: meta.symbol, name: meta.name, type: meta.type,
      sector: sectorBySymbol.get(meta.symbol) || null, category: categoryBySymbol.get(meta.symbol) || null,
      price: q?.price ?? null, pct24h: row?.pct24h ?? q?.pct24h ?? null,
      pct7d: row?.pct7d ?? null, pct30d: row?.pct30d ?? null,
      volume24h: row?.volume24h ?? null, marketCap: row?.marketCap ?? null,
      rsi: row?.rsi ?? null, high52: row?.high52 ?? null, low52: row?.low52 ?? null,
      source: q?.source || row?.source || null,
    };
  };
  return { a: await one(aSym), b: await one(bSym), asOf: Date.now() };
}

module.exports = {
  listWatchlists, createWatchlist, deleteWatchlist, watchlistItems, addWatchItem, removeWatchItem, importWatchlist, watchlistView, touchRecent, listRecent,
  runScreener, screenerBaseRows, listScreenerPresets, saveScreenerPreset, deleteScreenerPreset, rowsToCsv, sectorRotation, SCREENER_PRESETS,
  fifo, tradeStats, journal, setTradeNote, tradesCsv, importTradesCsv,
  snapshotEquity, equityCurve, equityCsv, curveStats, analytics, benchmark, whatIf, weeklyReport,
  RULE_KINDS, listRules, createRule, getRule, updateRule, deleteRule, evaluateAlertRules, listAlertsFiltered,
  listAccounts, createAccount, switchAccount, cashActivity, listLedger,
  CHECKLIST_DEFAULTS, getChecklist, setChecklistItem, setThesis, getThesis, listAnnotations, addAnnotation, deleteAnnotation,
  compareAssets, sectorBySymbol, categoryBySymbol,
};
