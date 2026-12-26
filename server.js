'use strict';
/**
 * Nexus Hood Rally — server entrypoint.
 * Robinhood Legend-style paper-trading terminal + under-$0.05 momentum agent.
 * PAPER TRADING ONLY. Real market data, fake money. Not financial advice.
 */
require('./server/env');
const path = require('path');
const express = require('express');
const { db, addAlert } = require('./server/db');
const feeds = require('./server/feeds');
const paper = require('./server/paper');
const agent = require('./server/agent');
const utility = require('./server/utility');

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const wrap = (fn) => (req, res) => fn(req, res).catch(err => {
  console.error('[api]', req.method, req.path, err.message);
  res.status(err.status || 500).json({ error: err.message || 'Internal error' });
});
const badReq = (msg) => Object.assign(new Error(msg), { status: 400 });

app.get('/api/health', (req, res) => {
  res.json({
    ok: true, app: 'nexus-hood-rally', version: '1.0.0', time: new Date().toISOString(),
    paperOnly: true,
    feeds: feeds.feedHealth,
    lastScanTs: agent.getLastScan()?.ts || null,
  });
});

app.get('/api/status', (req, res) => {
  res.json({ market: feeds.marketStatus(), feeds: feeds.feedHealth, settings: paper.settings() });
});

app.get('/api/universe', (req, res) => {
  res.json({ assets: feeds.universeList(), note: feeds.universe.note });
});

/* ---------------- Scanner ---------------- */
app.get('/api/scanner', wrap(async (req, res) => {
  let scan = agent.getLastScan();
  if (!scan || req.query.refresh === '1') scan = await agent.runScan();
  res.json(scan || { ts: null, results: [], suggestions: [], errors: ['Scan has not run yet'] });
}));
app.post('/api/scanner/run', wrap(async (req, res) => {
  res.json(await agent.runScan());
}));

/* ---------------- Utility Board / Spotlight (v2) ---------------- */
app.get('/api/utility-board', wrap(async (req, res) => {
  if (req.query.refresh === '1') {
    const { board } = await utility.runUtilityCycle();
    return res.json(board);
  }
  res.json(await utility.evaluateBoard());
}));

/* ---------------- Full research report (v2) ---------------- */
app.get('/api/report/:symbol', wrap(async (req, res) => {
  res.json(await utility.reportFor(req.params.symbol));
}));

/* ---------------- Quotes & charts ---------------- */
app.get('/api/quote/:symbol', wrap(async (req, res) => {
  res.json(await feeds.getQuote(req.params.symbol));
}));
app.get('/api/history/:symbol', wrap(async (req, res) => {
  const days = [1, 7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const hist = await feeds.getHistory(req.params.symbol, days);
  const meta = feeds.lookup(req.params.symbol);
  // SMA(10) overlay computed server-side from closes
  const closes = hist.prices.map(p => p.price);
  const sma = hist.prices.map((p, i) => {
    if (i < 9) return { t: p.t, value: null };
    const slice = closes.slice(i - 9, i + 1);
    return { t: p.t, value: slice.reduce((a, b) => a + b, 0) / 10 };
  });
  res.json({ symbol: meta.symbol, name: meta.name, type: meta.type, days, ...hist, sma });
}));

/* ---------------- Paper trading ---------------- */
app.get('/api/portfolio', wrap(async (req, res) => res.json(await paper.portfolio())));
app.get('/api/trades', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  res.json({ trades: paper.tradeLog(limit) });
});
app.post('/api/trade', wrap(async (req, res) => {
  const { symbol, side, amountUsd, qty } = req.body || {};
  if (!symbol || typeof symbol !== 'string') throw badReq('symbol is required');
  if (!['buy', 'sell'].includes(side)) throw badReq("side must be 'buy' or 'sell'");
  const trade = await paper.manualTrade({ symbol: symbol.toUpperCase(), side, amountUsd, qty });
  res.json({ ok: true, trade, portfolio: await paper.portfolio() });
}));
app.post('/api/portfolio/reset', wrap(async (req, res) => {
  paper.resetAccount();
  res.json({ ok: true, portfolio: await paper.portfolio() });
}));
app.get('/api/suggestions', (req, res) => {
  const scan = agent.getLastScan();
  res.json({ ts: scan?.ts || null, suggestions: scan?.suggestions || [] });
});

/* ---------------- Alerts ---------------- */
app.get('/api/alerts', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const alerts = db.prepare('SELECT * FROM alerts ORDER BY ts DESC LIMIT ?').all(limit);
  const unread = db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE is_read = 0').get().n;
  res.json({ alerts, unread });
});
app.post('/api/alerts/read-all', (req, res) => {
  db.prepare('UPDATE alerts SET is_read = 1').run();
  res.json({ ok: true });
});
app.post('/api/alerts/:id/read', (req, res) => {
  db.prepare('UPDATE alerts SET is_read = 1 WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

/* ---------------- Your Picks ---------------- */
async function pickView(p) {
  let cur = null, stale = false;
  try { cur = (await feeds.getQuote(p.symbol)).price; } catch { stale = true; }
  const pct = cur != null ? ((cur - p.entry_price) / p.entry_price) * 100 : null;
  // Update best/worst trackers
  if (pct != null && (pct > p.best_pct || pct < p.worst_pct)) {
    db.prepare('UPDATE picks SET best_pct = MAX(best_pct, ?), worst_pct = MIN(worst_pct, ?) WHERE id = ?').run(pct, pct, p.id);
    p.best_pct = Math.max(p.best_pct, pct); p.worst_pct = Math.min(p.worst_pct, pct);
  }
  let verdict = 'Too early';
  if (pct != null) {
    if (pct >= 5) verdict = 'Good call';
    else if (pct <= -5) verdict = 'Bad call';
    // Threshold alerts once per crossing band
    if (pct >= 20 && p.best_pct - pct < 20) addAlert('pick', p.symbol, `Your pick ${p.symbol} is up +${pct.toFixed(1)}% since you picked it @ ${paper.fmtPrice(p.entry_price)}.`);
    if (pct <= -10 && p.worst_pct - pct > -10) addAlert('pick', p.symbol, `Your pick ${p.symbol} is down ${pct.toFixed(1)}% since you picked it @ ${paper.fmtPrice(p.entry_price)}.`);
  }
  return {
    id: p.id, symbol: p.symbol, name: p.name, type: p.asset_type,
    entryPrice: p.entry_price, entryTs: p.entry_ts, currentPrice: cur,
    pnlPct: pct, bestPct: p.best_pct, worstPct: p.worst_pct,
    verdict, note: p.note, stale,
  };
}
app.get('/api/picks', wrap(async (req, res) => {
  const rows = db.prepare('SELECT * FROM picks ORDER BY entry_ts DESC').all();
  const picks = [];
  for (const r of rows) picks.push(await pickView(r));
  res.json({ picks });
}));
app.post('/api/picks', wrap(async (req, res) => {
  const { symbol, note } = req.body || {};
  if (!symbol || typeof symbol !== 'string') throw badReq('symbol is required');
  const meta = feeds.lookup(symbol.toUpperCase());
  if (!meta) throw badReq(`Symbol ${symbol} is not tradable on Robinhood / not in the universe`);
  const quote = await feeds.getQuote(meta.symbol);
  const now = Date.now();
  try {
    db.prepare('INSERT INTO picks (symbol, name, asset_type, entry_price, entry_ts, note) VALUES (?,?,?,?,?,?)')
      .run(meta.symbol, meta.name, meta.type, quote.price, now, typeof note === 'string' ? note.slice(0, 200) : null);
  } catch { throw badReq(`${meta.symbol} is already in Your Picks`); }
  addAlert('pick', meta.symbol, `You picked ${meta.symbol} @ ${paper.fmtPrice(quote.price)} — now tracking it live.`);
  const row = db.prepare('SELECT * FROM picks WHERE symbol = ?').get(meta.symbol);
  res.json({ ok: true, pick: await pickView(row) });
}));
app.delete('/api/picks/:id', (req, res) => {
  db.prepare('DELETE FROM picks WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});
app.get('/api/picks/scoreboard', wrap(async (req, res) => {
  const rows = db.prepare('SELECT * FROM picks').all();
  const views = [];
  for (const r of rows) views.push(await pickView(r));
  const decided = views.filter(v => v.pnlPct != null);
  const wins = decided.filter(v => v.pnlPct > 0).length;
  res.json({
    total: views.length,
    wins, losses: decided.length - wins,
    winRatePct: decided.length ? (wins / decided.length) * 100 : null,
    avgReturnPct: decided.length ? decided.reduce((a, b) => a + b.pnlPct, 0) / decided.length : null,
    best: decided.length ? decided.reduce((a, b) => (b.pnlPct > a.pnlPct ? b : a)) : null,
    worst: decided.length ? decided.reduce((a, b) => (b.pnlPct < a.pnlPct ? b : a)) : null,
  });
}));

/* ---------------- Settings ---------------- */
app.get('/api/settings', (req, res) => res.json(paper.settings()));
app.put('/api/settings', (req, res) => {
  const next = paper.updateSettings(req.body || {});
  agent.restartTimer();
  res.json(next);
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

const PORT = Number(process.env.PORT || 4173);
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Nexus Hood Rally running at http://localhost:${PORT} (PAPER TRADING ONLY)`);
    agent.start();
  });
}
module.exports = app;
