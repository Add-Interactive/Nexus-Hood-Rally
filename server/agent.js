'use strict';
/**
 * Scanner + agent engine.
 * Scan: score every Robinhood-universe asset priced under the ceiling on
 * 30d/7d/24h momentum, volume trend, and position inside its 30d range.
 * Agent: on each scan, paper-trade by fixed rules (position sizing, stop-loss,
 * take-profit, momentum-collapse exit). Everything is persisted + alerted.
 */
const { db, addAlert } = require('./db');
const feeds = require('./feeds');
const paper = require('./paper');
const orders = require('./orders');

let lastScan = null;      // { ts, maxPrice, results, suggestions, errors }
let scanning = false;
let timer = null;
const prevScanSymbols = new Set();

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function scoreAsset(a) {
  // a: { pct24h, pct7d, pct30d, volumeTrendPct, price, high30, low30 }
  let score = 0;
  const parts = [];
  if (a.pct30d != null) {
    const s = clamp(a.pct30d, -20, 120) / 120 * 35;
    score += s;
    parts.push(`30d ${a.pct30d >= 0 ? '+' : ''}${a.pct30d.toFixed(1)}%`);
  }
  if (a.pct7d != null) {
    const s = clamp(a.pct7d, -15, 60) / 60 * 20;
    score += s;
    parts.push(`7d ${a.pct7d >= 0 ? '+' : ''}${a.pct7d.toFixed(1)}%`);
  }
  if (a.pct24h != null) {
    const s = (clamp(a.pct24h, -10, 20) + 10) / 30 * 10;
    score += s;
    parts.push(`24h ${a.pct24h >= 0 ? '+' : ''}${a.pct24h.toFixed(1)}%`);
  }
  if (a.volumeTrendPct != null) {
    const s = (clamp(a.volumeTrendPct, -50, 100) + 50) / 150 * 15;
    score += s;
    parts.push(`volume ${a.volumeTrendPct >= 0 ? 'rising +' : 'falling '}${a.volumeTrendPct.toFixed(0)}%`);
  } else {
    score += 7.5; parts.push('volume trend n/a (neutral)');
  }
  if (a.high30 != null && a.low30 != null && a.high30 > a.low30) {
    const pos = (a.price - a.low30) / (a.high30 - a.low30);
    score += pos * 20;
    parts.push(`trading at ${(pos * 100).toFixed(0)}% of its 30d range`);
  } else {
    score += 10; parts.push('30d range n/a (neutral)');
  }
  score = Math.round(clamp(score, 0, 100));
  const climbing = a.pct30d != null && a.pct30d > 0;
  const rationale = `${a.symbol} is ${climbing ? 'climbing' : 'not climbing'} over 30 days — ${parts.join(', ')}. Momentum score ${score}/100.`;
  return { score, climbing, rationale };
}

/** Enrich a crypto candidate with 30d high/low + volume trend from market_chart.
 *  Plain history only (no OHLC) to stay inside CoinGecko's free rate limits. */
async function enrichCrypto(meta) {
  try {
    const hist = await feeds.cryptoHistory(meta.coingeckoId, 30, { withOhlc: false });
    const prices = hist.prices;
    if (!prices.length) return {};
    const high30 = Math.max(...prices.map(p => p.price));
    const low30 = Math.min(...prices.map(p => p.price));
    let volumeTrendPct = null;
    const vols = hist.volumes;
    if (vols.length >= 14) {
      const dayMs = 86400_000, now = Date.now();
      const recent = vols.filter(v => v.t >= now - 7 * dayMs);
      const prior = vols.filter(v => v.t >= now - 14 * dayMs && v.t < now - 7 * dayMs);
      if (recent.length && prior.length) {
        const avg = arr => arr.reduce((a, b) => a + b.volume, 0) / arr.length;
        if (avg(prior) > 0) volumeTrendPct = ((avg(recent) - avg(prior)) / avg(prior)) * 100;
      }
    }
    return { high30, low30, volumeTrendPct };
  } catch { return {}; }
}

async function runScan() {
  if (scanning) return lastScan;
  scanning = true;
  const cfg = paper.settings();
  const maxPrice = cfg.scannerMaxPrice;
  const results = [];
  const errors = [];
  try {
    // --- Crypto: one markets call, filter, enrich candidates ---
    let markets = [];
    try { markets = await feeds.cryptoMarkets(); }
    catch (e) { errors.push(`CoinGecko: ${e.message}`); }
    const candidates = markets.filter(m => m.price != null && m.price < maxPrice);
    // Sequential + small delay: CoinGecko's free tier rate-limits bursts.
    for (const m of candidates) {
      const meta = feeds.lookup(m.symbol);
      const extra = await enrichCrypto(meta);
      if (!extra.high30) await new Promise(r => setTimeout(r, 5000)); // likely rate-limited; back off
      else await new Promise(r => setTimeout(r, 2500)); // stay under CoinGecko free-tier call rate
      const row = { ...m, ...extra };
      const { score, climbing, rationale } = scoreAsset(row);
      results.push({ ...row, score, climbing, rationale });
    }
    // --- Stocks: per-symbol series (concurrency-limited) ---
    const stockList = feeds.universe.stocks;
    const queue = [...stockList];
    async function worker() {
      while (queue.length) {
        const s = queue.shift();
        try {
          const row = await feeds.stockScanRow(s);
          if (row.price != null && row.price < maxPrice) {
            const { score, climbing, rationale } = scoreAsset(row);
            results.push({ ...row, score, climbing, rationale });
          }
        } catch (e) { errors.push(`${s.symbol}: ${e.message}`); }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);

    results.sort((a, b) => b.score - a.score);

    // Record price points (for picks tracking + history fallback)
    const ins = db.prepare('INSERT OR REPLACE INTO price_points (symbol, ts, price) VALUES (?, ?, ?)');
    const now = Date.now();
    for (const r of results) ins.run(r.symbol, now, r.price);
    for (const m of markets) ins.run(m.symbol, now, m.price);

    // New-entrant alerts
    const nowSymbols = new Set(results.map(r => r.symbol));
    for (const sym of nowSymbols) {
      if (lastScan && !prevScanSymbols.has(sym)) {
        const r = results.find(x => x.symbol === sym);
        addAlert('scanner', sym, `New entrant on the under-${paper.fmtPrice(maxPrice)} climbers board: ${sym} @ ${paper.fmtPrice(r.price)} (score ${r.score}/100).`);
      }
    }
    prevScanSymbols.clear();
    nowSymbols.forEach(s => prevScanSymbols.add(s));

    const suggestions = results
      .filter(r => r.climbing)
      .map(r => ({ symbol: r.symbol, name: r.name, type: r.type, price: r.price, score: r.score, rationale: r.rationale }));

    lastScan = { ts: now, maxPrice, results, suggestions, errors, stale: errors.length > 0 && results.length === 0 };
    db.prepare('INSERT INTO scans (ts, max_price, result_count, payload) VALUES (?, ?, ?, ?)')
      .run(now, maxPrice, results.length, JSON.stringify({ results, errors }));

    await agentCycle(results);

    // v2: Utility Board grading + graded-pick sim entries (source='graded-pick').
    // Runs after the momentum cycle; shares the same exit rules in agentCycle.
    try {
      const utility = require('./utility');
      const { made } = await utility.runUtilityCycle();
      if (made.length) console.log('[utility] graded-pick sim entries:', made.join(', '));
    } catch (e) { errors.push(`Utility board: ${e.message}`); }

    return lastScan;
  } finally {
    scanning = false;
  }
}

async function agentCycle(results) {
  const cfg = paper.settings();
  const scoreBySymbol = new Map(results.map(r => [r.symbol, r]));
  const pf = await paper.portfolio().catch(() => null);
  if (!pf) return;

  // --- Sells: stop-loss / take-profit / score collapse (checked for every held position) ---
  for (const pos of pf.positions) {
    // v9 RULING 1 — OPERATOR EXEMPTION (operator ruling, 2026-12-26):
    // positions tagged source='operator' are governed by their brackets
    // and the operator's judgment ONLY. The house agent NEVER sells them —
    // no stop-loss, no take-profit, no momentum-collapse exit, no trim.
    // This exists because on 2026-12-26 the agent momentum-exited the
    // operator's MON scout ~73 seconds after its OCO bracket was placed
    // (score 17/100 vs the exit-below-25 rule), double-managing a position
    // whose bracket WAS its risk plan. The agent keeps FULL authority —
    // entries and exits — over positions it opens itself ('agent' and
    // 'graded-pick'); 'manual' positions (Jeff's own UI trades) keep
    // their pre-v9 behaviour and are still managed by these rules.
    if (pos.source === 'operator') continue;
    if (pos.currentPrice == null || pos.pnlPct == null) continue;
    const scanRow = scoreBySymbol.get(pos.symbol);
    let reason = null;
    if (pos.pnlPct <= cfg.stopLossPct) reason = `Stop-loss: position is ${pos.pnlPct.toFixed(1)}% (rule: exit at ${cfg.stopLossPct}%).`;
    else if (pos.pnlPct >= cfg.takeProfitPct) reason = `Take-profit: position is +${pos.pnlPct.toFixed(1)}% (rule: bank gains at +${cfg.takeProfitPct}%).`;
    else if (scanRow && scanRow.score < cfg.scoreCollapse) reason = `Momentum collapse: scanner score fell to ${scanRow.score}/100 (rule: exit below ${cfg.scoreCollapse}).`;
    if (reason) {
      const proceeds = pos.qty * pos.currentPrice;
      paper.applySell(pos.symbol, pos.qty);
      paper.setCash(paper.cash() + proceeds);
      paper.recordTrade({ side: 'sell', symbol: pos.symbol, name: pos.name, assetType: pos.type, qty: pos.qty, price: pos.currentPrice, source: 'agent', rationale: `Agent sell — ${reason}` });
      addAlert('agent-sell', pos.symbol, `Agent sold ${pos.symbol} @ ${paper.fmtPrice(pos.currentPrice)} — ${reason}`);
    }
  }

  if (!cfg.autoTrade) return;

  // v3 kill switch (#23): a tripped daily max-loss blocks agent buys too.
  const ks = await orders.dailyLossState().catch(() => null);
  if (ks && ks.tripped) {
    addAlert('system', null, `Kill switch: today's P/L ${ks.dayPnlPct.toFixed(2)}% breached the -${ks.maxDailyLossPct}% daily max-loss — agent buys paused until tomorrow.`);
    return;
  }

  // --- Buys: top-scoring climbers, sized at maxPositionPct of equity, capped positions ---
  const fresh = await paper.portfolio();
  const held = new Set(fresh.positions.map(p => p.symbol));
  let slots = cfg.maxPositions - fresh.positions.length;
  let cashAvail = fresh.cash;
  const equity = fresh.equity;
  for (const r of results) {
    if (slots <= 0 || cashAvail <= 1) break;
    if (!r.climbing || r.score < cfg.buyMinScore || held.has(r.symbol)) continue;
    const spend = Math.min(equity * (cfg.maxPositionPct / 100), cashAvail);
    if (spend < 10) break;
    const qty = spend / r.price;
    paper.setCash(paper.cash() - spend);
    paper.applyBuy(r.symbol, r.name, r.type, qty, r.price, 'agent');
    paper.recordTrade({ side: 'buy', symbol: r.symbol, name: r.name, assetType: r.type, qty, price: r.price, source: 'agent', rationale: `Agent buy — score ${r.score}/100. ${r.rationale}` });
    addAlert('agent-buy', r.symbol, `Agent paper-bought ${paper.fmtQty(qty)} ${r.symbol} @ ${paper.fmtPrice(r.price)} ($${spend.toFixed(2)}) — score ${r.score}/100.`);
    held.add(r.symbol); slots--; cashAvail -= spend;
  }

  // Suggestions = scored climbers the agent did NOT buy, with the reason why.
  if (lastScan) {
    const heldNow = new Set((await paper.portfolio()).positions.map(p => p.symbol));
    lastScan.suggestions = results.filter(r => r.climbing).map(r => {
      let whyNot = null;
      if (heldNow.has(r.symbol)) whyNot = 'Already held in the paper portfolio.';
      else if (r.score < cfg.buyMinScore) whyNot = `Score ${r.score} is below the agent buy threshold (${cfg.buyMinScore}). Watching.`;
      else if (!cfg.autoTrade) whyNot = 'Auto-trade is off — suggestion only.';
      else whyNot = 'Position cap or cash limit reached this cycle. Next in line.';
      return { symbol: r.symbol, name: r.name, type: r.type, price: r.price, score: r.score, rationale: r.rationale, whyNot, bought: heldNow.has(r.symbol) };
    });
  }
}

function start() {
  const cfg = paper.settings();
  const ms = Math.max(1, cfg.scanIntervalMin) * 60_000;
  setTimeout(() => { runScan().catch(e => console.error('[agent] scan failed:', e.message)); }, 1500);
  timer = setInterval(() => { runScan().catch(e => console.error('[agent] scan failed:', e.message)); }, ms);
  console.log(`[agent] scanner running every ${cfg.scanIntervalMin} min (ceiling $${cfg.scannerMaxPrice}, auto-trade ${cfg.autoTrade ? 'ON' : 'OFF'})`);
}
function restartTimer() {
  if (timer) clearInterval(timer);
  const cfg = paper.settings();
  timer = setInterval(() => { runScan().catch(() => {}); }, Math.max(1, cfg.scanIntervalMin) * 60_000);
}

module.exports = { runScan, start, restartTimer, getLastScan: () => lastScan, scoreAsset, agentCycle };
