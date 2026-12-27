'use strict';
/**
 * Paper-trading engine. Fake money, real feed prices. Every trade is logged
 * with timestamp, price, quantity and a plain-English rationale.
 */
const { db, getSetting, setSetting, addAlert } = require('./db');
const feeds = require('./feeds');

const DEFAULTS = {
  startingCash: Number(process.env.STARTING_CASH || 1000),
  autoTrade: String(process.env.AGENT_AUTOTRADE || 'true') !== 'false',
  scanIntervalMin: Number(process.env.SCAN_INTERVAL_MIN || 5),
  scannerMaxPrice: Number(process.env.SCANNER_MAX_PRICE || 0.05),
  maxPositionPct: 10,     // % of equity per position
  maxPositions: 5,
  stopLossPct: -15,
  takeProfitPct: 40,
  buyMinScore: 55,
  scoreCollapse: 25,
  maxDailyLossPct: 0,   // v3 kill switch: 0 = off; else block new buys when today's P/L <= -x%
  alertOnTrade: true,   // v3 #58: alert on agent / graded-pick sim executions
  alertDigest: false,   // v3 #59: batch rule alerts into one digest per cycle
};

function activeAccountId() { return Number(getSetting('account:activeId', 1)) || 1; }
function accountRow(id) { return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id || activeAccountId()); }

function settings() {
  const out = {};
  for (const [k, d] of Object.entries(DEFAULTS)) out[k] = getSetting('cfg:' + k, d);
  const acct = accountRow();
  if (acct) out.startingCash = acct.starting_cash; // per-account starting balance (v3 #92)
  out.activeAccountId = activeAccountId();
  return out;
}
function updateSettings(patch) {
  const allowed = Object.keys(DEFAULTS);
  for (const [k, v] of Object.entries(patch || {})) {
    if (allowed.includes(k) && (typeof v === 'number' || typeof v === 'boolean')) setSetting('cfg:' + k, v);
  }
  return settings();
}
function cashKey(id) { return id === 1 ? 'account:cash' : `acct:${id}:cash`; }
function cash() {
  const id = activeAccountId();
  const acct = accountRow(id);
  return getSetting(cashKey(id), acct ? acct.starting_cash : settings().startingCash);
}
function setCash(v) { setSetting(cashKey(activeAccountId()), v); }
function ledger(kind, amount, note) {
  db.prepare('INSERT INTO cash_ledger (account_id, ts, kind, amount, note) VALUES (?,?,?,?,?)')
    .run(activeAccountId(), Date.now(), kind, amount, note || null);
}

function recordTrade({ side, symbol, name, assetType, qty, price, source, rationale, orderId, ts }) {
  const total = qty * price;
  const info = db.prepare('INSERT INTO trades (ts, side, symbol, name, asset_type, qty, price, total, source, rationale, account_id, order_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(ts || Date.now(), side, symbol, name || symbol, assetType, qty, price, total, source, rationale || '', activeAccountId(), orderId || null);
  ledger(side === 'buy' ? 'trade-buy' : 'trade-sell', side === 'buy' ? -total : total, `${side} ${qty} ${symbol} @ ${price}`);
  // #58: alert on any agent / graded-pick sim execution (manual trades already alert in manualTrade)
  if (source !== 'manual' && settings().alertOnTrade) {
    addAlert('sim-trade', symbol, `Sim trade executed (${source}): ${side} ${fmtQty(qty)} ${symbol} @ ${fmtPrice(price)}.`);
  }
  return { id: Number(info.lastInsertRowid), side, symbol, qty, price, total };
}

function applyBuy(symbol, name, assetType, qty, price, source) {
  const now = Date.now();
  const acct = activeAccountId();
  const pos = db.prepare('SELECT * FROM positions WHERE symbol = ? AND account_id = ?').get(symbol, acct);
  if (pos) {
    // Adding to an open position does NOT retag it: the position keeps the
    // source of the trade that OPENED it (first writer wins, v9). Positions
    // are fungible in one account; the tag is a governance label, not lots.
    const newQty = pos.qty + qty;
    const avg = (pos.qty * pos.avg_cost + qty * price) / newQty;
    db.prepare('UPDATE positions SET qty = ?, avg_cost = ?, updated_ts = ? WHERE symbol = ? AND account_id = ?').run(newQty, avg, now, symbol, acct);
  } else {
    db.prepare('INSERT INTO positions (account_id, symbol, name, asset_type, qty, avg_cost, opened_ts, updated_ts, source) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(acct, symbol, name || symbol, assetType, qty, price, now, now, source || 'manual');
  }
}
function applySell(symbol, qty, opts = {}) {
  const acct = activeAccountId();
  const pos = db.prepare('SELECT * FROM positions WHERE symbol = ? AND account_id = ?').get(symbol, acct);
  if (!pos) return 0;
  const sellQty = Math.min(qty, pos.qty);
  const remaining = pos.qty - sellQty;
  if (remaining <= 1e-12) {
    db.prepare('DELETE FROM positions WHERE symbol = ? AND account_id = ?').run(symbol, acct);
    // v9 RULING 2 — NO ORPHANS: the moment a position ceases to exist, its
    // still-working exit legs (bracket legs, OCO siblings, trailing stops)
    // are cancelled. EVERY close path funnels through applySell (agent
    // exit, manual close, order fills, CSV import), so enforcing it here
    // makes the orphaned-leg state impossible rather than cleaned up.
    // opts.exceptOrderId spares the leg whose own fill caused this close;
    // the fill engine finalises that order's status itself.
    try {
      require('./orders').cancelPositionLegs(symbol,
        'Position closed — exit legs cancelled automatically (v9 no-orphans rule).',
        opts.exceptOrderId || null);
    } catch { /* orders module unavailable (bare paper tests) — position close still stands */ }
  }
  else db.prepare('UPDATE positions SET qty = ?, updated_ts = ? WHERE symbol = ? AND account_id = ?').run(remaining, Date.now(), symbol, acct);
  return sellQty;
}
function positionOf(symbol) {
  return db.prepare('SELECT * FROM positions WHERE symbol = ? AND account_id = ?').get(symbol, activeAccountId());
}

/** Manual paper trade from the UI. amountUsd for buys; qty or 'all' for sells. */
async function manualTrade({ symbol, side, amountUsd, qty }) {
  const meta = await feeds.lookupAsync(symbol);
  if (!meta) throw Object.assign(new Error(`Symbol ${symbol} is not in the universe and could not be validated as a US-listed stock`), { status: 400 });
  const quote = await feeds.getQuote(meta.symbol);
  const price = quote.price;
  if (!(price > 0)) throw Object.assign(new Error('No live price available'), { status: 502 });

  if (side === 'buy') {
    const spend = Number(amountUsd);
    if (!(spend > 0)) throw Object.assign(new Error('amountUsd must be > 0'), { status: 400 });
    if (spend > cash()) throw Object.assign(new Error(`Insufficient paper cash ($${cash().toFixed(2)} available)`), { status: 400 });
    const q = spend / price;
    setCash(cash() - spend);
    applyBuy(meta.symbol, meta.name, meta.type, q, price, 'manual');
    const t = recordTrade({ side, symbol: meta.symbol, name: meta.name, assetType: meta.type, qty: q, price, source: 'manual', rationale: `Manual paper buy of $${spend.toFixed(2)} at live ${quote.source} price.` });
    addAlert('trade', meta.symbol, `You paper-bought ${fmtQty(q)} ${meta.symbol} @ ${fmtPrice(price)} ($${spend.toFixed(2)})`);
    return t;
  }
  if (side === 'sell') {
    const pos = positionOf(meta.symbol);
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
  const rows = db.prepare('SELECT * FROM positions WHERE account_id = ? ORDER BY opened_ts').all(activeAccountId());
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
      source: p.source || 'manual', // v9: who opened it ('operator' | 'agent' | 'graded-pick' | 'manual')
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
  return db.prepare('SELECT * FROM trades WHERE account_id = ? ORDER BY ts DESC LIMIT ?').all(activeAccountId(), Math.min(limit, 500));
}
function allTrades() {
  return db.prepare('SELECT * FROM trades WHERE account_id = ? ORDER BY ts ASC').all(activeAccountId());
}

function resetAccount() {
  const acct = activeAccountId();
  db.prepare('DELETE FROM positions WHERE account_id = ?').run(acct);
  db.prepare('DELETE FROM trades WHERE account_id = ?').run(acct);
  db.prepare("UPDATE orders SET status = 'cancelled', updated_ts = ? WHERE account_id = ? AND status IN ('working','triggered','partial')").run(Date.now(), acct);
  setCash(settings().startingCash);
  ledger('reset', settings().startingCash, 'Account reset to starting balance');
  addAlert('system', null, `Paper account reset to $${settings().startingCash.toFixed(2)} cash.`);
}

function fmtPrice(p) {
  if (p == null) return '—';
  if (p < 0.01) return '$' + p.toFixed(6);
  if (p < 1) return '$' + p.toFixed(4);
  return '$' + p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtQty(q) { return q >= 1000 ? Math.floor(q).toLocaleString('en-US') : Number(q.toFixed(4)).toString(); }

module.exports = { settings, updateSettings, cash, setCash, manualTrade, portfolio, tradeLog, allTrades, resetAccount, recordTrade, applyBuy, applySell, positionOf, activeAccountId, accountRow, ledger, fmtPrice, fmtQty, DEFAULTS };
