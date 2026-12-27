'use strict';
/**
 * Fill-engine direct test (v3): drives orders.evaluateOrders with a stubbed
 * price function against a TEMP DB — deterministic, no network.
 * Run directly or via npm run smoke (smoke.js invokes it).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nhr-fill-')), 'test.db');
process.env.NHR_DB_PATH = tmpDb;

const { db, setSetting } = require('../server/db');
const paper = require('../server/paper');
const orders = require('../server/orders');

let passed = 0, failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name} ${extra}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
};

const prices = new Map(); // symbol -> {price, volume24hUsd}
const setPrice = (s, price, volume24hUsd = null) => prices.set(s, { price, volume24hUsd });
const priceFn = async (s) => prices.get(s) || null;

(async () => {
  console.log('Fill engine — direct stubbed-price test');
  try {
    ok('fresh account cash is $1,000', paper.cash() === 1000, `(${paper.cash()})`);

    // --- Limit buy fills when live price touches the limit ---
    setPrice('SHIB', 0.000004);
    const lim = await orders.placeOrder({ symbol: 'SHIB', side: 'buy', type: 'limit', qty: 1_000_000, limitPrice: 0.000005 }, { priceFn });
    ok('limit buy placed working (no fill at placement)', lim.order.status === 'working' && !lim.fill);
    let fills = await orders.evaluateOrders(priceFn);
    ok('limit buy fills on evaluation at live price', fills.length === 1 && fills[0].price === 0.000004, JSON.stringify(fills));
    ok('position + cash reflect the fill', paper.positionOf('SHIB')?.qty === 1_000_000 && Math.abs(paper.cash() - 996) < 1e-6, `(cash=${paper.cash()})`);
    const log = paper.tradeLog(5);
    ok('fill trade logged with order type + trigger reason', log[0].order_id === lim.order.id && /limit/i.test(log[0].rationale) && /Limit/.test(log[0].rationale));

    // --- Stop sell: no fill above stop, fills at/below ---
    const stop = await orders.placeOrder({ symbol: 'SHIB', side: 'sell', type: 'stop', qty: 1_000_000, stopPrice: 0.000003 }, { priceFn });
    fills = await orders.evaluateOrders(priceFn);
    ok('stop sell does not fill above the stop', fills.length === 0 && orders.getOrder(stop.order.id).status === 'working');
    setPrice('SHIB', 0.0000029);
    fills = await orders.evaluateOrders(priceFn);
    ok('stop sell fills when stop triggers', fills.length === 1 && !paper.positionOf('SHIB'), `(cash=${paper.cash().toFixed(2)})`);

    // --- Trailing stop follows the peak down ---
    setPrice('PEPE', 0.004);
    const mkt = await orders.placeOrder({ symbol: 'PEPE', side: 'buy', type: 'market', amountUsd: 100 }, { priceFn });
    ok('market buy fills immediately at live price', !!mkt.fill && paper.positionOf('PEPE')?.qty === 25000);
    const trail = await orders.placeOrder({ symbol: 'PEPE', side: 'sell', type: 'trailing-stop', qty: 25000, trailPct: 10 }, { priceFn });
    setPrice('PEPE', 0.005);
    fills = await orders.evaluateOrders(priceFn);
    ok('trailing stop rides the rise (peak updates, no fill)', fills.length === 0 && orders.getOrder(trail.order.id).peak_price === 0.005);
    setPrice('PEPE', 0.0044); // stop = 0.005 * 0.9 = 0.0045
    fills = await orders.evaluateOrders(priceFn);
    ok('trailing stop fills after a 10% pullback from peak', fills.length === 1 && !paper.positionOf('PEPE'));

    // --- Bracket: entry fills → OCO exit pair; target fills → stop cancelled ---
    setPrice('SOFI', 10);
    const brk = await orders.placeOrder({ symbol: 'SOFI', side: 'buy', type: 'bracket', qty: 10, takeProfitPrice: 12, stopLossPrice: 9 }, { priceFn });
    ok('bracket entry fills at market', !!brk.fill);
    const children = db.prepare('SELECT * FROM orders WHERE parent_id = ? ORDER BY id').all(brk.order.id);
    ok('bracket spawns take-profit + stop-loss children in one OCO group', children.length === 2 && children[0].oco_group === children[1].oco_group && children.some(c => c.type === 'limit') && children.some(c => c.type === 'stop'));
    setPrice('SOFI', 12);
    fills = await orders.evaluateOrders(priceFn);
    const stopChild = children.find(c => c.type === 'stop');
    ok('take-profit fills at target and OCO cancels the stop leg', fills.length === 1 && orders.getOrder(stopChild.id).status === 'cancelled' && !paper.positionOf('SOFI'));

    // --- OCO pair: first fill cancels the sibling ---
    setPrice('BONK', 0.0009);
    const oco = await orders.placeOco(
      { symbol: 'BONK', side: 'buy', type: 'limit', qty: 100000, limitPrice: 0.001 },
      { symbol: 'BONK', side: 'buy', type: 'limit', qty: 100000, limitPrice: 0.0008 },
      { priceFn });
    fills = await orders.evaluateOrders(priceFn);
    const sibling = oco.orders[1];
    ok('OCO: triggered leg fills, sibling cancelled', fills.length === 1 && orders.getOrder(sibling.id).status === 'cancelled');

    // --- Partial fills: liquidity model + IOC/FOK ---
    setPrice('XLM', 0.1, 1000); // $1,000 daily volume → per-cycle fill cap = max(0.5% * 1000, $50) = $50
    const fok = await orders.placeOrder({ symbol: 'XLM', side: 'buy', type: 'market', qty: 2000, timeInForce: 'fok' }, { priceFn });
    ok('FOK market order cancels when full qty exceeds liquidity', !fok.fill && orders.getOrder(fok.order.id).status === 'cancelled');
    const ioc = await orders.placeOrder({ symbol: 'XLM', side: 'buy', type: 'market', qty: 2000, timeInForce: 'ioc' }, { priceFn });
    ok('IOC fills what liquidity allows and cancels the rest', !!ioc.fill && Math.abs(ioc.fill.qty - 500) < 1e-6 && orders.getOrder(ioc.order.id).status === 'filled', `(filled ${ioc.fill?.qty})`);

    // --- Day order expiry ---
    const day = await orders.placeOrder({ symbol: 'XLM', side: 'buy', type: 'limit', qty: 10, limitPrice: 0.01, expiry: 'day' }, { priceFn });
    db.prepare('UPDATE orders SET expires_ts = ? WHERE id = ?').run(Date.now() - 1000, day.order.id);
    await orders.evaluateOrders(priceFn);
    ok('day order expires after 16:00 ET', orders.getOrder(day.order.id).status === 'expired');

    // --- Modify + cancel + order event timeline ---
    const mod = await orders.placeOrder({ symbol: 'XLM', side: 'buy', type: 'limit', qty: 10, limitPrice: 0.05 }, { priceFn });
    orders.modifyOrder(mod.order.id, { limitPrice: 0.06 });
    ok('modify updates the limit price', orders.getOrder(mod.order.id).limit_price === 0.06);
    orders.cancelOrder(mod.order.id);
    const evs = orders.orderEvents(mod.order.id).map(e => e.event);
    ok('order timeline records placed → modified → cancelled', evs.join(',') === 'placed,modified,cancelled', `(${evs.join(',')})`);

    // --- Slippage model applies to fill price ---
    setSetting('cfg:slippagePct', 0.5);
    setPrice('DOGE', 0.1, null);
    const slip = await orders.placeOrder({ symbol: 'DOGE', side: 'buy', type: 'market', qty: 100 }, { priceFn });
    ok('slippage 0.5% applied to buy fill', !!slip.fill && Math.abs(slip.fill.price - 0.1005) < 1e-9, `(${slip.fill?.price})`);
    setSetting('cfg:slippagePct', 0);

    // --- v8: fill reasons name the ACTUAL quote source, not a type guess ---
    // Regression for the MSI crew's first live trade: a fill priced by a
    // Coinbase WS quote was logged as "at live CoinGecko price" because the
    // market-fill string hardcoded CoinGecko/Yahoo by asset type.
    const srcPrices = new Map([['MON', { price: 0.01, volume24hUsd: null, source: 'Coinbase Exchange (WS)' }]]);
    const srcFn = async (s) => srcPrices.get(s) || null;
    const srcFill = await orders.placeOrder({ symbol: 'MON', side: 'buy', type: 'market', amountUsd: 50 }, { priceFn: srcFn });
    ok('market fill executes from a source-labelled quote', !!srcFill.fill && Math.abs(srcFill.fill.qty - 5000) < 1e-6, `(${srcFill.fill?.qty})`);
    const srcLog = paper.tradeLog(5).find(t => t.order_id === srcFill.order.id);
    ok('fill reason names Coinbase when the pricing quote came from Coinbase',
      !!srcLog && /Coinbase Exchange \(WS\)/.test(srcLog.rationale) && !/CoinGecko price/.test(srcLog.rationale),
      srcLog ? `(${srcLog.rationale})` : '(no trade row)');

    // --- Validation ---
    const rejects = async (input, label) => {
      try { await orders.placeOrder(input, { priceFn }); ok(label, false, '(placed!)'); }
      catch (e) { ok(label, e.status === 400, `(${e.message})`); }
    };
    await rejects({ symbol: 'SHIB', side: 'buy', type: 'limit', qty: 10 }, 'limit without limitPrice rejected');
    await rejects({ symbol: 'SHIB', side: 'buy', type: 'bracket', qty: 10 }, 'bracket without target/stop rejected');
    await rejects({ symbol: 'SHIB', side: 'buy', type: 'trailing-stop', qty: 10, trailPct: 10 }, 'trailing-stop buy rejected (sells only)');
    await rejects({ symbol: 'NOTREAL', side: 'buy', type: 'market', qty: 1 }, 'unknown symbol rejected');

    // --- Kill switch blocks buys when tripped ---
    paper.updateSettings({ maxDailyLossPct: 5 });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    setSetting('risk:dayStart', { date: today, accountId: 1, equity: 100000 }); // baseline far above current equity
    const ks = await orders.dailyLossState();
    ok('kill switch reports tripped', ks.enabled && ks.tripped, `(dayPnl=${ks.dayPnlPct?.toFixed(1)}%)`);
    await rejects({ symbol: 'DOGE', side: 'buy', type: 'market', qty: 1 }, 'kill switch blocks new buys');
    paper.updateSettings({ maxDailyLossPct: 0 });
    setSetting('risk:dayStart', null);
  } catch (e) {
    failed++;
    console.log('  ✗ fatal:', e.stack || e.message);
  } finally {
    try { fs.rmSync(path.dirname(tmpDb), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(`\nFill engine: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
