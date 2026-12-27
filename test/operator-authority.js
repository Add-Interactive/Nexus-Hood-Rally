'use strict';
/**
 * Operator-authority direct test (v9): deterministic, stubbed prices,
 * TEMP DB — no network (feeds.getQuote is stubbed where the agent cycle
 * needs live marks).
 *
 * Proves the two operator rulings of 2026-12-26:
 *  RULING 1 — positions tagged source='operator' are governed by their
 *             brackets + operator judgment ONLY; the house agent's exit
 *             rules never close them. Agent positions stay fully managed.
 *  RULING 2 — when a position closes, however it closes, its remaining
 *             working exit legs are cancelled automatically. No orphans.
 * Run directly or via npm run smoke (smoke.js invokes it).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nhr-opauth-')), 'test.db');
process.env.NHR_DB_PATH = tmpDb;

const { db } = require('../server/db');
const paper = require('../server/paper');
const orders = require('../server/orders');
const agent = require('../server/agent');
const feeds = require('../server/feeds');

let passed = 0, failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name} ${extra}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
};
const approx = (a, b, eps = 0.01) => Math.abs(a - b) < eps;

const prices = new Map();
const setPrice = (s, price, volume24hUsd = null) => prices.set(s, { price, volume24hUsd });
const priceFn = async (s) => prices.get(s) || null;

(async () => {
  console.log('Operator authority (v9) — direct stubbed-price test');
  try {
    ok('fresh account cash is $1,000', paper.cash() === 1000, `(${paper.cash()})`);
    ok('orders.cancelPositionLegs is exported (no-orphans sweep)', typeof orders.cancelPositionLegs === 'function');

    // ---------- (3) Operator flag round-trips: order -> trade -> position ----------
    setPrice('MON', 0.01);
    const opBuy = await orders.placeOrder(
      { symbol: 'MON', side: 'buy', type: 'market', amountUsd: 50, operator: true }, { priceFn });
    ok('placement with operator:true is tagged source=operator on the order',
      opBuy.order.source === 'operator' && !!opBuy.fill, `(source=${opBuy.order.source})`);
    ok('operator buy fills 5,000 MON @ 0.01', approx(paper.positionOf('MON')?.qty || 0, 5000, 1e-6));
    ok('position row carries the operator tag', paper.positionOf('MON')?.source === 'operator',
      `(source=${paper.positionOf('MON')?.source})`);
    const opTrade = paper.tradeLog(5).find(t => t.order_id === opBuy.order.id);
    ok('fill trade is logged with source=operator', !!opTrade && opTrade.source === 'operator');
    const pfA = await paper.portfolio().catch(() => null);
    const pfMon = pfA?.positions.find(p => p.symbol === 'MON');
    ok('portfolio payload exposes source=operator (dashboard reads this)',
      !!pfMon && pfMon.source === 'operator', pfMon ? `(source=${pfMon.source})` : '(position missing)');
    const plainBuy = await orders.placeOrder(
      { symbol: 'MON', side: 'buy', type: 'market', amountUsd: 10 }, { priceFn });
    ok('placement WITHOUT the flag stays source=manual (UI manual behaviour unchanged)',
      plainBuy.order.source === 'manual' && paper.positionOf('MON')?.source === 'operator',
      `(order=${plainBuy.order.source}, position still ${paper.positionOf('MON')?.source} — first writer wins)`);
    // Sell the manual top-up back off so the book matches the $50 scout for later steps.
    await orders.placeOrder({ symbol: 'MON', side: 'sell', type: 'market', qty: 1000 }, { priceFn });
    ok('book back to the 5,000 MON operator scout', approx(paper.positionOf('MON')?.qty || 0, 5000, 1e-6)
      && paper.positionOf('MON')?.source === 'operator');

    // ---------- (1) Agent exit skip: operator survives, agent position exits ----------
    setPrice('PEPE', 0.004);
    const agBuy = await orders.placeOrder(
      { symbol: 'PEPE', side: 'buy', type: 'market', amountUsd: 50, source: 'agent' }, { priceFn });
    ok('agent position opened + tagged agent', !!agBuy.fill && paper.positionOf('PEPE')?.source === 'agent');

    const monSellsBefore = paper.tradeLog(50).filter(t => t.symbol === 'MON' && t.side === 'sell').length;
    const realGetQuote = feeds.getQuote;
    feeds.getQuote = async (sym) => ({ price: sym === 'MON' ? 0.01 : 0.004, source: 'test-stub' });
    try {
      // Both positions marked at cost (no stop-loss / take-profit in play);
      // scanner score 5/100 is far below the momentum-collapse exit (< 25).
      await agent.agentCycle([
        { symbol: 'MON', name: 'Monad', type: 'crypto', price: 0.01, score: 5, climbing: false, rationale: 'stub' },
        { symbol: 'PEPE', name: 'Pepe', type: 'crypto', price: 0.004, score: 5, climbing: false, rationale: 'stub' },
      ]);
    } finally { feeds.getQuote = realGetQuote; }
    ok('RULING 1: operator position SURVIVES a forced momentum-collapse evaluation',
      !!paper.positionOf('MON') && approx(paper.positionOf('MON').qty, 5000, 1e-6));
    ok('RULING 1: agent position in the SAME evaluation IS exited (agent keeps full authority over its own)',
      !paper.positionOf('PEPE'));
    const pepeSell = paper.tradeLog(20).find(t => t.symbol === 'PEPE' && t.side === 'sell');
    ok('the exit that did happen is the agent sell of PEPE (momentum collapse)',
      !!pepeSell && pepeSell.source === 'agent' && /Momentum collapse/.test(pepeSell.rationale || ''),
      pepeSell ? `(${pepeSell.rationale})` : '(no PEPE sell)');
    ok('the agent evaluation added NO sell trade for MON (the one earlier sell was the test\'s own manual sell-back)',
      paper.tradeLog(50).filter(t => t.symbol === 'MON' && t.side === 'sell').length === monSellsBefore);

    // ---------- (2a) Close path: full market sell cancels the bracket legs ----------
    setPrice('BONK', 0.001);
    const brk = await orders.placeOrder(
      { symbol: 'BONK', side: 'buy', type: 'bracket', qty: 10000, takeProfitPrice: 0.0014, stopLossPrice: 0.00085, operator: true },
      { priceFn });
    const legs = db.prepare('SELECT * FROM orders WHERE parent_id = ? ORDER BY id').all(brk.order.id);
    ok('operator bracket entry filled + spawned 2 working legs', !!brk.fill && legs.length === 2
      && legs.every(l => l.status === 'working'), `(${legs.map(l => `${l.type}:${l.status}`).join(', ')})`);
    ok('bracket legs inherit the operator tag', legs.every(l => l.source === 'operator'));
    const mktSell = await orders.placeOrder(
      { symbol: 'BONK', side: 'sell', type: 'market', qty: 10000, operator: true }, { priceFn });
    ok('market sell fills + position is gone', !!mktSell.fill && !paper.positionOf('BONK'));
    const legsAfter = legs.map(l => orders.getOrder(l.id));
    ok('RULING 2: both bracket legs auto-cancelled when the position closed (market sell)',
      legsAfter.every(l => l.status === 'cancelled'), `(${legsAfter.map(l => l.status).join(', ')})`);
    ok('leg timelines record the no-orphans cancellation',
      legsAfter.every(l => orders.orderEvents(l.id).some(e => e.event === 'cancelled' && /no-orphans/.test(e.detail || ''))));

    // ---------- (2b) Close path: leg fill closes position + partial-fill resize ----------
    setPrice('XLM', 0.10);
    const brk2 = await orders.placeOrder(
      { symbol: 'XLM', side: 'buy', type: 'bracket', qty: 1000, takeProfitPrice: 0.12, stopLossPrice: 0.09, operator: true },
      { priceFn });
    const legs2 = db.prepare('SELECT * FROM orders WHERE parent_id = ? ORDER BY id').all(brk2.order.id);
    const tpLeg = legs2.find(l => l.type === 'limit');
    const slLeg = legs2.find(l => l.type === 'stop');
    ok('second bracket spawned TP + SL legs', !!tpLeg && !!slLeg && legs2.length === 2);
    // Partial TP fill: $10k daily volume -> per-cycle cap $50 -> ~416.67 units @ 0.12.
    setPrice('XLM', 0.12, 10000);
    let fills = await orders.evaluateOrders(priceFn);
    const xlmAfterPartial = paper.positionOf('XLM');
    ok('TP leg partially fills under the liquidity model', fills.length === 1
      && orders.getOrder(tpLeg.id).status === 'partial' && !!xlmAfterPartial,
      `(filled ${fills[0]?.qty?.toFixed(2)}, position left ${xlmAfterPartial?.qty?.toFixed(2)})`);
    ok('v9 resize: surviving SL leg qty now equals the remaining position qty (no overhang)',
      approx(orders.getOrder(slLeg.id).qty, xlmAfterPartial?.qty || -1, 0.01),
      `(sl qty=${orders.getOrder(slLeg.id).qty?.toFixed(2)}, position=${xlmAfterPartial?.qty?.toFixed(2)})`);
    // SL triggers with no liquidity cap -> fills the rest, position closes.
    setPrice('XLM', 0.09, null);
    fills = await orders.evaluateOrders(priceFn);
    ok('SL leg fills the remainder + position closes', fills.length === 1 && !paper.positionOf('XLM'));
    ok('the filling leg ends FILLED (not left partial on a closed position)',
      orders.getOrder(slLeg.id).status === 'filled', `(${orders.getOrder(slLeg.id).status})`);
    ok('RULING 2: the still-partial TP leg is auto-cancelled by the close',
      orders.getOrder(tpLeg.id).status === 'cancelled', `(${orders.getOrder(tpLeg.id).status})`);

    // ---------- (2c) Oversized standalone leg: clamped fill still ends FILLED ----------
    setPrice('DOGE', 0.10);
    await orders.placeOrder({ symbol: 'DOGE', side: 'buy', type: 'market', qty: 100 }, { priceFn });
    const bigStop = await orders.placeOrder(
      { symbol: 'DOGE', side: 'sell', type: 'stop', qty: 500, stopPrice: 0.09 }, { priceFn });
    setPrice('DOGE', 0.09);
    fills = await orders.evaluateOrders(priceFn);
    ok('oversized stop (500 vs 100 held) fills clamped to the position + closes it',
      fills.length === 1 && approx(fills[0].qty, 100, 1e-6) && !paper.positionOf('DOGE'));
    ok('clamped leg ends FILLED with a remainder-cancelled note (never a partial orphan)',
      orders.getOrder(bigStop.order.id).status === 'filled'
      && orders.orderEvents(bigStop.order.id).some(e => /Position fully closed/.test(e.detail || '')),
      `(${orders.getOrder(bigStop.order.id).status})`);

    // ---------- Sanity: no working sell order exists for any closed symbol ----------
    const orphans = db.prepare(`SELECT * FROM orders WHERE side = 'sell'
      AND status IN ('working','triggered','partial')
      AND symbol NOT IN (SELECT symbol FROM positions)`).all();
    ok('book-wide invariant: zero working sell orders on symbols with no open position',
      orphans.length === 0, orphans.length ? `(${orphans.map(o => `#${o.id}:${o.symbol}`).join(', ')})` : '');
  } catch (e) {
    failed++;
    console.log('  ✗ fatal:', e.stack || e.message);
  } finally {
    try { fs.rmSync(path.dirname(tmpDb), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(`\nOperator authority: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
