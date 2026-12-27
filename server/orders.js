'use strict';
/**
 * Pro sim order types + fill engine (v3). PAPER ONLY.
 * Working orders (limit / stop / stop-limit / trailing-stop / bracket) are
 * evaluated against LIVE feed prices on every live cycle. Fills execute at
 * the live price that triggered them (plus the optional slippage model),
 * are partial when the order is large vs the asset's real 24h liquidity,
 * and are logged with order type + trigger reason.
 */
const { db, getSetting, setSetting, addAlert } = require('./db');
const feeds = require('./feeds');
const paper = require('./paper');

{ // expires_ts column (added after the db.js v3 table shipped)
  const cols = db.prepare('PRAGMA table_info(orders)').all().map(r => r.name);
  if (!cols.includes('expires_ts')) db.exec('ALTER TABLE orders ADD COLUMN expires_ts INTEGER');
}

const TYPES = ['market', 'limit', 'stop', 'stop-limit', 'trailing-stop', 'bracket'];
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

function slippagePct() {
  const v = Number(getSetting('cfg:slippagePct', 0));
  return [0, 0.1, 0.5].includes(v) ? v : 0;
}
function orderEvent(orderId, event, detail) {
  db.prepare('INSERT INTO order_events (order_id, ts, event, detail) VALUES (?,?,?,?)').run(orderId, Date.now(), event, detail || null);
}
function getOrder(id) { return db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(id)); }
function listOrders(status) {
  const acct = paper.activeAccountId();
  if (status) return db.prepare('SELECT * FROM orders WHERE account_id = ? AND status = ? ORDER BY created_ts DESC').all(acct, status);
  return db.prepare('SELECT * FROM orders WHERE account_id = ? ORDER BY created_ts DESC LIMIT 200').all(acct);
}
function orderEvents(id) { return db.prepare('SELECT * FROM order_events WHERE order_id = ? ORDER BY ts ASC').all(Number(id)); }

/* v9 RULING 2 — NO ORPHANS: cancel every still-working SELL order for a
 * symbol in the active account (bracket legs, OCO siblings, trailing stops
 * — the exit orders that "belong" to a position). Called from
 * paper.applySell the moment a position closes, so no close path can leave
 * legs working on a position that no longer exists. Buy orders are NOT
 * touched: a working buy is a future entry, not part of this position.
 * exceptOrderId spares the leg whose own fill caused the close. */
function cancelPositionLegs(symbol, reason, exceptOrderId = null) {
  const rows = db.prepare(`SELECT * FROM orders WHERE account_id = ? AND symbol = ? AND side = 'sell'
    AND status IN ('working','triggered','partial')`).all(paper.activeAccountId(), symbol);
  const cancelled = [];
  for (const o of rows) {
    if (exceptOrderId != null && o.id === Number(exceptOrderId)) continue;
    db.prepare("UPDATE orders SET status='cancelled', updated_ts=? WHERE id=?").run(Date.now(), o.id);
    orderEvent(o.id, 'cancelled', reason || 'Position closed — leg cancelled automatically (v9 no-orphans rule).');
    cancelled.push(o.id);
  }
  return cancelled;
}

/** Day-order expiry: 16:00 America/New_York on the creation day. */
function dayExpiryTs(fromTs) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(fromTs));
  const g = (t) => parts.find(p => p.type === t).value;
  // 16:00 ET = 20:00/21:00 UTC depending on DST; approximate via 21:00 UTC then
  // refine: use Date with ET offset by checking both candidate instants.
  const base = Date.UTC(Number(g('year')), Number(g('month')) - 1, Number(g('day')), 21, 0, 0);
  const etHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(new Date(base)));
  return base + (16 - etHour) * 3600_000;
}

/* ---------------- Kill switch (#23) ---------------- */
async function dailyLossState() {
  const cfg = paper.settings();
  const max = Number(cfg.maxDailyLossPct || 0);
  if (!(max > 0)) return { enabled: false, tripped: false, maxDailyLossPct: 0 };
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  let start = getSetting('risk:dayStart', null);
  const pf = await paper.portfolio();
  if (!start || start.date !== today || start.accountId !== paper.activeAccountId()) {
    start = { date: today, accountId: paper.activeAccountId(), equity: pf.equity };
    setSetting('risk:dayStart', start);
  }
  const dayPnlPct = start.equity > 0 ? ((pf.equity - start.equity) / start.equity) * 100 : 0;
  return { enabled: true, maxDailyLossPct: max, baselineEquity: start.equity, equity: pf.equity, dayPnlPct, tripped: dayPnlPct <= -max };
}

/* ---------------- Fill core ----------------
 * priceFn(symbol) -> { price, volume24hUsd } | number | null.
 * Injectable so tests can drive the engine with controlled prices. */
async function quoteVia(priceFn, symbol) {
  const q = await priceFn(symbol);
  if (q == null) return null;
  if (typeof q === 'number') return { price: q, volume24hUsd: null, source: null };
  return q;
}

async function livePriceFn(symbol) {
  try {
    const q = await feeds.getQuote(symbol);
    return { price: q.price, volume24hUsd: q.volume24h != null && q.price ? q.volume24h * q.price : null, source: q.source || null };
  } catch { return null; }
}

/* v8: fill reasons name the feed that ACTUALLY priced the fill (quote.source,
   e.g. 'Coinbase Exchange (WS)') — never a source guessed from the asset
   type. The old market-fill string hardcoded CoinGecko/Yahoo by type and
   lied whenever the free-stack priority served a different feed. */
const via = (q) => (q && q.source ? ` via ${q.source}` : '');

function liquidityFillQty(order, remainingQty, price, volume24hUsd) {
  if (!(volume24hUsd > 0)) return remainingQty;
  const maxFillValue = Math.max(0.005 * volume24hUsd, 50); // ≤0.5% of daily $ volume per cycle
  return Math.min(remainingQty, maxFillValue / price);
}

async function attemptFill(order, price, reason, quote) {
  const remaining = order.qty - order.filled_qty;
  if (remaining <= 1e-12) return null;
  let fillQty = liquidityFillQty(order, remaining, price, quote?.volume24hUsd);
  const isMarketRemainderCancel = order.type === 'market';

  if (order.time_in_force === 'fok' && fillQty < remaining - 1e-12) {
    db.prepare("UPDATE orders SET status='cancelled', updated_ts=? WHERE id=?").run(Date.now(), order.id);
    orderEvent(order.id, 'cancelled', `Fill-or-kill: full qty not available under the liquidity model (${fillQty.toFixed(6)} of ${remaining}). No fill.`);
    return null;
  }

  const slip = slippagePct();
  const effPrice = order.side === 'buy' ? price * (1 + slip / 100) : price * (1 - slip / 100);

  if (order.side === 'buy') {
    const afford = paper.cash() / effPrice;
    if (afford < fillQty) fillQty = afford;
    if (!(fillQty > 1e-9)) {
      db.prepare("UPDATE orders SET status='cancelled', updated_ts=? WHERE id=?").run(Date.now(), order.id);
      orderEvent(order.id, 'cancelled', 'Insufficient paper cash at fill time.');
      return null;
    }
    paper.setCash(paper.cash() - fillQty * effPrice);
    paper.applyBuy(order.symbol, order.name, order.asset_type, fillQty, effPrice, order.source || 'manual');
  } else {
    const pos = paper.positionOf(order.symbol);
    if (!pos || pos.qty <= 1e-12) {
      db.prepare("UPDATE orders SET status='cancelled', updated_ts=? WHERE id=?").run(Date.now(), order.id);
      orderEvent(order.id, 'cancelled', 'No open position at fill time.');
      return null;
    }
    fillQty = Math.min(fillQty, pos.qty);
    // exceptOrderId: if this fill closes the position, applySell's
    // no-orphans sweep must not cancel THIS leg mid-fill — its final
    // status is written just below.
    const sold = paper.applySell(order.symbol, fillQty, { exceptOrderId: order.id });
    fillQty = sold;
    paper.setCash(paper.cash() + fillQty * effPrice);
  }

  const trade = paper.recordTrade({
    side: order.side, symbol: order.symbol, name: order.name, assetType: order.asset_type,
    qty: fillQty, price: effPrice, source: order.source || 'manual', orderId: order.id,
    rationale: `Order #${order.id} (${order.type}) filled — ${reason}${slip ? ` Slippage model ${slip}% applied.` : ''}`,
  });

  const newFilled = order.filled_qty + fillQty;
  const newAvg = order.avg_fill_price ? (order.avg_fill_price * order.filled_qty + effPrice * fillQty) / newFilled : effPrice;
  const complete = newFilled >= order.qty - 1e-9;
  // v9: a SELL fill clamped to the position can close the position without
  // completing the leg's own qty (the leg was sized to a larger position).
  // The leg's work is done — mark it filled with the remainder cancelled
  // instead of leaving it 'partial' on a position that no longer exists.
  const posAfter = order.side === 'sell' ? paper.positionOf(order.symbol) : null;
  const closedPosition = order.side === 'sell' && !posAfter;
  let status = complete ? 'filled' : 'partial';
  let remainderNote = null;
  if (!complete && closedPosition) {
    status = 'filled';
    remainderNote = `Position fully closed by this fill: unfilled remainder ${(order.qty - newFilled).toFixed(6)} cancelled — no position remains (v9 no-orphans rule).`;
  } else if (!complete && (isMarketRemainderCancel || order.time_in_force === 'ioc')) {
    status = 'filled';
    remainderNote = `${order.time_in_force === 'ioc' ? 'IOC' : 'Market'}: unfilled remainder ${(order.qty - newFilled).toFixed(6)} cancelled after partial fill.`;
  }
  db.prepare('UPDATE orders SET filled_qty=?, avg_fill_price=?, status=?, updated_ts=? WHERE id=?')
    .run(newFilled, newAvg, status, Date.now(), order.id);
  orderEvent(order.id, complete || remainderNote ? 'filled' : 'partial-fill',
    `${order.side} ${fillQty} @ ${effPrice} — ${reason}${remainderNote ? ' ' + remainderNote : ''}`);
  addAlert('order-fill', order.symbol, `Order #${order.id} (${order.type}) ${order.side} ${paper.fmtQty(fillQty)} ${order.symbol} @ ${paper.fmtPrice(effPrice)} — ${reason}`);

  // v9 partial-fill leg sizing: a partially filled OCO leg shrinks the
  // position, so an untouched sibling leg would overhang what's left.
  // Resize still-working siblings so their REMAINING qty equals the
  // remaining position qty (fills are also clamped to the position at
  // fill time, so an overhang could never oversell — this keeps the
  // book honest instead of relying on the clamp).
  if (order.side === 'sell' && !closedPosition && posAfter && order.oco_group) {
    const siblings = db.prepare("SELECT * FROM orders WHERE oco_group = ? AND id != ? AND status IN ('working','triggered','partial')").all(order.oco_group, order.id);
    for (const sib of siblings) {
      const target = sib.filled_qty + posAfter.qty;
      if (target < sib.qty - 1e-9) {
        db.prepare('UPDATE orders SET qty=?, updated_ts=? WHERE id=?').run(target, Date.now(), sib.id);
        orderEvent(sib.id, 'modified', `Leg resized to remaining position qty (${target}) after sibling order #${order.id} partially filled (v9).`);
      }
    }
  }

  const fresh = getOrder(order.id);
  // Bracket: entry filled → place OCO exit pair sized to the filled qty.
  if (order.type === 'bracket' && fresh.status === 'filled') spawnBracketChildren(fresh);
  // OCO: a full fill cancels siblings in the group.
  if (fresh.status === 'filled' && fresh.oco_group) {
    const siblings = db.prepare("SELECT * FROM orders WHERE oco_group = ? AND id != ? AND status IN ('working','triggered','partial')").all(fresh.oco_group, fresh.id);
    for (const sib of siblings) {
      db.prepare("UPDATE orders SET status='cancelled', updated_ts=? WHERE id=?").run(Date.now(), sib.id);
      orderEvent(sib.id, 'cancelled', `OCO: sibling order #${fresh.id} filled, this leg cancelled.`);
    }
  }
  return { orderId: order.id, symbol: order.symbol, side: order.side, qty: fillQty, price: effPrice, reason, tradeId: trade.id };
}

function spawnBracketChildren(entry) {
  const group = `bracket-${entry.id}`;
  const now = Date.now();
  const mk = (type, price, label) => {
    if (!(price > 0)) return;
    const info = db.prepare(`INSERT INTO orders (ts, account_id, symbol, name, asset_type, side, type, qty, limit_price, stop_price, expiry, status, parent_id, oco_group, source, created_ts, updated_ts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(now, entry.account_id, entry.symbol, entry.name, entry.asset_type, 'sell', type, entry.filled_qty,
        type === 'limit' ? price : null, type === 'stop' ? price : null, 'gtc', 'working', entry.id, group, entry.source, now, now);
    orderEvent(Number(info.lastInsertRowid), 'placed', `Bracket ${label} leg from entry order #${entry.id} (OCO group ${group}).`);
  };
  mk('limit', entry.take_profit_price, 'take-profit');
  mk('stop', entry.stop_loss_price, 'stop-loss');
}

/* ---------------- Placement ---------------- */
async function placeOrder(input, opts = {}) {
  const priceFn = opts.priceFn || livePriceFn;
  // v10: dynamic stocks (validated live against Yahoo) are tradeable in the
  // paper sim through the operator/manual order paths. The house agent and
  // graded-pick engine still trade ONLY the curated universe — they never
  // consult lookupAsync (their candidate lists come from the static files).
  const meta = await feeds.lookupAsync(String(input.symbol || '').toUpperCase());
  if (!meta) throw bad(`Symbol ${input.symbol} is not in the universe and could not be validated as a US-listed stock`);
  const side = input.side;
  if (!['buy', 'sell'].includes(side)) throw bad("side must be 'buy' or 'sell'");
  const type = input.type || 'market';
  if (!TYPES.includes(type)) throw bad(`type must be one of ${TYPES.join(', ')}`);
  const expiry = input.expiry === 'day' ? 'day' : 'gtc';
  const tif = ['ioc', 'fok'].includes(input.timeInForce) ? input.timeInForce : null;
  if (tif && type !== 'market') throw bad('IOC/FOK apply to market orders only');

  const num = (v) => (v != null && v !== '' && Number(v) > 0 ? Number(v) : null);
  const limitPrice = num(input.limitPrice);
  const stopPrice = num(input.stopPrice);
  if (type === 'limit' && !limitPrice) throw bad('limit orders require limitPrice > 0');
  if (type === 'stop' && !stopPrice) throw bad('stop orders require stopPrice > 0');
  if (type === 'stop-limit' && (!stopPrice || !limitPrice)) throw bad('stop-limit orders require stopPrice and limitPrice');
  let trailPct = null;
  if (type === 'trailing-stop') {
    trailPct = Number(input.trailPct);
    if (!(trailPct > 0 && trailPct < 90)) throw bad('trailing-stop requires trailPct in (0, 90)');
    if (side !== 'sell') throw bad('trailing-stop is supported for sells (protecting a position)');
  }
  let takeProfitPrice = null, stopLossPrice = null;
  if (type === 'bracket') {
    takeProfitPrice = num(input.takeProfitPrice);
    stopLossPrice = num(input.stopLossPrice);
    if (side !== 'buy') throw bad('bracket orders are buy entries with sell exits');
    if (!takeProfitPrice || !stopLossPrice) throw bad('bracket orders require takeProfitPrice and stopLossPrice');
  }

  // Quantity: explicit qty wins; else size from amountUsd at a reference price.
  let qty = num(input.qty);
  if (!qty) {
    const amountUsd = num(input.amountUsd);
    if (!amountUsd) throw bad('qty or amountUsd is required');
    const ref = limitPrice || stopPrice || (await quoteVia(priceFn, meta.symbol))?.price;
    if (!(ref > 0)) throw bad('No live reference price to size amountUsd');
    qty = amountUsd / ref;
  }

  // Kill switch blocks new buys (agent path checks separately in agent.js).
  if (side === 'buy' && !opts.bypassKill) {
    const ks = await dailyLossState().catch(() => null);
    if (ks && ks.tripped) throw bad(`Kill switch: today's P/L ${ks.dayPnlPct.toFixed(2)}% breached the -${ks.maxDailyLossPct}% daily max-loss. New buys blocked until tomorrow.`);
  }
  if (side === 'sell' && type !== 'market') {
    // working sell orders are allowed to exceed current position (position may grow); fill engine clamps.
  }
  if (side === 'buy' && type === 'market') {
    const q = await quoteVia(priceFn, meta.symbol);
    if (!q) throw bad('No live price available for market order');
    if (qty * q.price > paper.cash()) throw bad(`Insufficient paper cash ($${paper.cash().toFixed(2)} available)`);
  }

  // v9 RULING 1 — OPERATOR TAGGING: an order is operator-tagged ONLY when
  // the placement explicitly carries the operator flag (operator: true, or
  // source: 'operator') — that's the operator's own tooling via the API.
  // The UI's manual-trade flow never sets it, so Jeff's own manual trades
  // stay source='manual' and keep their existing behaviour. The tag flows
  // order -> trade -> position (set when the position is opened) and into
  // bracket legs (spawnBracketChildren inherits the entry's source).
  const source = input.operator === true || input.source === 'operator' ? 'operator' : (input.source || 'manual');

  const now = Date.now();
  const info = db.prepare(`INSERT INTO orders (ts, account_id, symbol, name, asset_type, side, type, qty, amount_usd, limit_price, stop_price, trail_pct, take_profit_price, stop_loss_price, expiry, expires_ts, time_in_force, status, peak_price, oco_group, source, note, created_ts, updated_ts)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(now, paper.activeAccountId(), meta.symbol, meta.name, meta.type, side, type, qty, num(input.amountUsd),
      limitPrice, stopPrice, trailPct, takeProfitPrice, stopLossPrice, expiry,
      expiry === 'day' ? dayExpiryTs(now) : null, tif, 'working',
      type === 'trailing-stop' ? (await quoteVia(priceFn, meta.symbol))?.price ?? null : null,
      input.ocoGroup || null, source, input.note ? String(input.note).slice(0, 200) : null, now, now);
  const order = getOrder(Number(info.lastInsertRowid));
  orderEvent(order.id, 'placed', `${side} ${type} ${qty} ${meta.symbol}${limitPrice ? ` limit ${limitPrice}` : ''}${stopPrice ? ` stop ${stopPrice}` : ''} (${expiry}${tif ? ', ' + tif.toUpperCase() : ''})`);

  if (type === 'market' || (type === 'bracket' && !limitPrice)) {
    const q = await quoteVia(priceFn, meta.symbol);
    if (!q) throw bad('No live price available for market order');
    const fill = await attemptFill(order, q.price, `Market fill at live price${via(q)}.`, q);
    return { order: getOrder(order.id), fill };
  }
  if (type === 'bracket' && limitPrice) {
    db.prepare('UPDATE orders SET limit_price=? WHERE id=?').run(limitPrice, order.id);
    return { order: getOrder(order.id), fill: null };
  }
  return { order, fill: null };
}

/** Place an OCO pair (#18): two working orders; first full fill cancels the other. */
async function placeOco(a, b, opts = {}) {
  const group = `oco-${Date.now()}`;
  const ra = await placeOrder({ ...a, ocoGroup: group }, opts);
  const rb = await placeOrder({ ...b, ocoGroup: group }, opts);
  return { group, orders: [ra.order, rb.order] };
}

function cancelOrder(id) {
  const o = getOrder(id);
  if (!o) throw bad('Order not found');
  if (!['working', 'triggered', 'partial'].includes(o.status)) throw bad(`Order is ${o.status}, cannot cancel`);
  db.prepare("UPDATE orders SET status='cancelled', updated_ts=? WHERE id=?").run(Date.now(), o.id);
  orderEvent(o.id, 'cancelled', 'Cancelled by user.');
  return getOrder(id);
}

function modifyOrder(id, patch) {
  const o = getOrder(id);
  if (!o) throw bad('Order not found');
  if (!['working', 'triggered', 'partial'].includes(o.status)) throw bad(`Order is ${o.status}, cannot modify`);
  const fields = [];
  const vals = [];
  const map = { limitPrice: 'limit_price', stopPrice: 'stop_price', trailPct: 'trail_pct', takeProfitPrice: 'take_profit_price', stopLossPrice: 'stop_loss_price', qty: 'qty', expiry: 'expiry' };
  for (const [k, col] of Object.entries(map)) {
    if (patch[k] !== undefined) {
      if (k === 'expiry') { fields.push('expiry=?', 'expires_ts=?'); vals.push(patch[k] === 'day' ? 'day' : 'gtc', patch[k] === 'day' ? dayExpiryTs(Date.now()) : null); }
      else { fields.push(`${col}=?`); vals.push(Number(patch[k])); }
    }
  }
  if (!fields.length) throw bad('No modifiable fields supplied');
  fields.push('updated_ts=?'); vals.push(Date.now(), o.id);
  db.prepare(`UPDATE orders SET ${fields.join(', ')} WHERE id=?`).run(...vals);
  orderEvent(o.id, 'modified', JSON.stringify(patch));
  return getOrder(id);
}

/* ---------------- Evaluation cycle ---------------- */
async function evaluateOrders(priceFn = livePriceFn) {
  const rows = db.prepare("SELECT * FROM orders WHERE status IN ('working','triggered','partial') ORDER BY created_ts ASC").all();
  const fills = [];
  const now = Date.now();
  for (const order of rows) {
    if (order.expires_ts && now > order.expires_ts) {
      db.prepare("UPDATE orders SET status='expired', updated_ts=? WHERE id=?").run(now, order.id);
      orderEvent(order.id, 'expired', 'Day order expired at 16:00 ET.');
      continue;
    }
    if (order.type === 'market') continue; // market orders fill at placement
    if (order.type === 'bracket' && !order.limit_price && order.status === 'partial') {
      // v8: this branch previously referenced `price`/`q`/`fill` before they
      // were defined (TDZ crash if a bracket entry ever went partial). It now
      // fetches its own quote — and names that quote's source like every
      // other fill path.
      const bq = await quoteVia(priceFn, order.symbol).catch(() => null);
      if (bq && bq.price > 0) {
        const bf = await attemptFill(order, bq.price, `Bracket entry remainder filled at live price${via(bq)}.`, bq);
        if (bf) fills.push(bf);
      }
      continue;
    }
    const q = await quoteVia(priceFn, order.symbol).catch(() => null);
    if (!q || !(q.price > 0)) continue;
    const price = q.price;
    let fill = null;
    if (order.type === 'limit' || (order.type === 'bracket' && order.limit_price)) {
      const hit = order.side === 'buy' ? price <= order.limit_price : price >= order.limit_price;
      if (hit) fill = await attemptFill(order, price, `Limit ${order.limit_price} ${order.side === 'buy' ? 'touched' : 'reached'} — live price ${price}${via(q)}.`, q);
    } else if (order.type === 'stop') {
      const hit = order.side === 'sell' ? price <= order.stop_price : price >= order.stop_price;
      if (hit) fill = await attemptFill(order, price, `Stop ${order.stop_price} triggered — live price ${price}${via(q)}.`, q);
    } else if (order.type === 'stop-limit') {
      let cur = order;
      if (order.status !== 'triggered') {
        const stopHit = order.side === 'sell' ? price <= order.stop_price : price >= order.stop_price;
        if (stopHit) {
          db.prepare("UPDATE orders SET status='triggered', updated_ts=? WHERE id=?").run(now, order.id);
          orderEvent(order.id, 'triggered', `Stop ${order.stop_price} triggered at ${price}; now working as limit ${order.limit_price}.`);
          cur = getOrder(order.id);
        }
      }
      if (cur.status === 'triggered') {
        const limitHit = order.side === 'buy' ? price <= order.limit_price : price >= order.limit_price;
        if (limitHit) fill = await attemptFill(cur, price, `Stop-limit: stop ${order.stop_price} triggered, limit ${order.limit_price} satisfied at ${price}${via(q)}.`, q);
      }
    } else if (order.type === 'trailing-stop') {
      const peak = Math.max(order.peak_price || price, price);
      if (peak !== order.peak_price) db.prepare('UPDATE orders SET peak_price=?, updated_ts=? WHERE id=?').run(peak, now, order.id);
      const stopPx = peak * (1 - order.trail_pct / 100);
      if (price <= stopPx) fill = await attemptFill(order, price, `Trailing stop: peaked at ${peak}, trail ${order.trail_pct}% → stop ${stopPx.toFixed(8)}; live price ${price}${via(q)}.`, q);
    }
    if (fill) fills.push(fill);
  }
  return fills;
}

module.exports = { placeOrder, placeOco, cancelOrder, modifyOrder, evaluateOrders, attemptFill, listOrders, getOrder, orderEvents, dailyLossState, slippagePct, TYPES, cancelPositionLegs };
