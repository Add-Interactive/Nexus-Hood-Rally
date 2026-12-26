'use strict';
/**
 * Paper-trading engine. Fake money, real feed prices. Every trade is logged
 * with timestamp, price, quantity and a plain-English rationale.
 */
const { db, getSetting, setSetting, addAlert } = require('./db');
const feeds = require('./feeds');

const DEFAULTS = {
  startingCash: Number(process.env.STARTING_CASH || 10000),
  autoTrade: String(process.env.AGENT_AUTOTRADE || 'true') !== 'false',
  scanIntervalMin: Number(process.env.SCAN_INTERVAL_MIN || 5),
  scannerMaxPrice: Number(process.env.SCANNER_MAX_PRICE || 0.05),
  maxPositionPct: 10,     // % of equity per position
  maxPositions: 5,
  stopLossPct: -15,
  takeProfitPct: 40,
  buyMinScore: 55,
  scoreCollapse: 25,
};

function settings() {
  const out = {};
  for (const [k, d] of Object.entries(DEFAULTS)) out[k] = getSetting('cfg:' + k, d);
  return out;
}
function updateSettings(patch) {
  const allowed = Object.keys(DEFAULTS);
  for (const [k, v] of Object.entries(patch || {})) {
    if (allowed.includes(k) && (typeof v === 'number' || typeof v === 'boolean')) setSetting('cfg:' + k, v);
  }
  return settings();
}
function cash() { return getSetting('account:cash', settings().startingCash); }
function setCash(v) { setSetting('account:cash', v); }

function recordTrade({ side, symbol, name, assetType, qty, price, source, rationale }) {
  const total = qty * price;
  db.prepare('INSERT INTO trades (ts, side, symbol, name, asset_type, qty, price, total, source, rationale) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(Date.now(), side, symbol, name || symbol, assetType, qty, price, total, source, rationale || '');
  return { side, symbol, qty, price, total };
}

function applyBuy(symbol, name, assetType, qty, price) {
  const now = Date.now();
  const pos = db.prepare('SELECT * FROM positions WHERE symbol = ?').get(symbol);
  if (pos) {
    const newQty = pos.qty + qty;
    const avg = (pos.qty * pos.avg_cost + qty * price) / newQty;
    db.prepare('UPDATE positions SET qty = ?, avg_cost = ?, updated_ts = ? WHERE symbol = ?').run(newQty, avg, now, symbol);
  } else {
    db.prepare('INSERT INTO positions (symbol, name, asset_type, qty, avg_cost, opened_ts, updated_ts) VALUES (?,?,?,?,?,?,?)')
      .run(symbol, name || symbol, assetType, qty, price, now, now);
  }
}
function applySell(symbol, qty) {
  const pos = db.prepare('SELECT * FROM positions WHERE symbol = ?').get(symbol);
  if (!pos) return 0;
  const sellQty = Math.min(qty, pos.qty);
  const remaining = pos.qty - sellQty;
  if (remaining <= 1e-12) db.prepare('DELETE FROM positions WHERE symbol = ?').run(symbol);
  else db.prepare('UPDATE positions SET qty = ?, updated_ts = ? WHERE symbol = ?').run(remaining, Date.now(), symbol);
  return sellQty;
}

/** Manual paper trade from the UI. amountUsd for buys; qty or 'all' for sells. */
async function manualTrade({ symbol, side, amountUsd, qty }) {
  const meta = feeds.lookup(symbol);
  if (!meta) throw Object.assign(new Error(`Symbol ${symbol} is not in the Robinhood universe`), { status: 400 });
  const quote = await feeds.getQuote(meta.symbol);
  const price = quote.price;
  if (!(price > 0)) throw Object.assign(new Error('No live price available'), { status: 502 });

  if (side === 'buy') {
    const spend = Number(amountUsd);
    if (!(spend > 0)) throw Object.assign(new Error('amountUsd must be > 0'), { status: 400 });
    if (spend > cash()) throw Object.assign(new Error(`Insufficient paper cash ($${cash().toFixed(2)} available)`), { status: 400 });
    const q = spend / price;
    setCash(cash() - spend);
    applyBuy(meta.symbol, meta.name, meta.type, q, price);
    const t = recordTrade({ side, symbol: meta.symbol, name: meta.name, assetType: meta.type, qty: q, price, source: 'manual', rationale: `Manual paper buy of $${spend.toFixed(2)} at live ${quote.source} price.` });
    addAlert('trade', meta.symbol, `You paper-bought ${fmtQty(q)} ${meta.symbol} @ ${fmtPrice(price)} ($${spend.toFixed(2)})`);
    return t;
  }
  if (side === 'sell') {
    const pos = db.prepare('SELECT * FROM positions WHERE symbol = ?').get(meta.symbol);
    if (!pos) throw Object.assign(new Error(`No open position in ${meta.symbol}`), { status: 400 });
    const q = qty === 'all' || qty == null ? pos.qty : Math.min(Number(qty), pos.qty);
    if (!(q > 0)) throw Object.assign(new Error('qty must be > 0'), { status: 400 });
    const sold = applySell(meta.symbol, q);
    const proceeds = sold * price;
    setCash(cash() + proceeds);
    const pnlPct = ((price - pos.avg_cost) / pos.avg_cost) * 100;
    const t = recordTrade({ side, symbol: meta.symbol, name: meta.name, assetType: meta.type, qty: sold, price, source: 'manual', rationale: `Manual paper sell at live ${quote.source} price. P/L vs avg cost ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%.` });
    addAlert('trade', meta.symbol, `You paper-sold ${fmtQty(sold)} ${meta.symbol} @ ${fmtPrice(price)} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%)`);
    return t;
  }
  throw Object.assign(new Error("side must be 'buy' or 'sell'"), { status: 400 });
}

/** Live-valued portfolio: cash + positions marked to the latest feed prices. */
async function portfolio() {
  const rows = db.prepare('SELECT * FROM positions ORDER BY opened_ts').all();
  const positions = [];
  let positionsValue = 0, costBasis = 0, priceErrors = [];
  for (const p of rows) {
    let cur = null, stale = false;
    try { cur = (await feeds.getQuote(p.symbol)).price; }
    catch { stale = true; priceErrors.push(p.symbol); }
    const value = cur != null ? cur * p.qty : p.qty * p.avg_cost;
    const pnlPct = cur != null ? ((cur - p.avg_cost) / p.avg_cost) * 100 : null;
    positionsValue += value; costBasis += p.qty * p.avg_cost;
    positions.push({
      symbol: p.symbol, name: p.name, type: p.asset_type, qty: p.qty, avgCost: p.avg_cost,
      currentPrice: cur, value, pnlPct, pnlUsd: cur != null ? value - p.qty * p.avg_cost : null,
      openedTs: p.opened_ts, stale,
    });
  }
  const c = cash();
  const equity = c + positionsValue;
  const start = settings().startingCash;
  return {
    cash: c, positionsValue, equity, startingCash: start,
    totalReturnPct: ((equity - start) / start) * 100,
    unrealizedPnlUsd: positionsValue - costBasis,
    positions, priceErrors, asOf: Date.now(),
  };
}

function tradeLog(limit = 100) {
  return db.prepare('SELECT * FROM trades ORDER BY ts DESC LIMIT ?').all(Math.min(limit, 500));
}

function resetAccount() {
  db.exec('DELETE FROM positions; DELETE FROM trades;');
  setCash(settings().startingCash);
  addAlert('system', null, `Paper account reset to $${settings().startingCash.toFixed(2)} cash.`);
}

function fmtPrice(p) {
  if (p == null) return '—';
  if (p < 0.01) return '$' + p.toFixed(6);
  if (p < 1) return '$' + p.toFixed(4);
  return '$' + p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtQty(q) { return q >= 1000 ? Math.floor(q).toLocaleString('en-US') : Number(q.toFixed(4)).toString(); }

module.exports = { settings, updateSettings, cash, setCash, manualTrade, portfolio, tradeLog, resetAccount, recordTrade, applyBuy, applySell, fmtPrice, fmtQty, DEFAULTS };
