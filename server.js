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
const indicators = require('./server/indicators');
const orders = require('./server/orders');
const pro = require('./server/pro');
const market = require('./server/market');
const live = require('./server/live');
const gizmo = require('./server/gizmo');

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
    ok: true, app: 'nexus-hood-rally', version: '8.0.0', time: new Date().toISOString(),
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
  const days = [1, 7, 30, 90, 180, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const hist = await feeds.getHistory(req.params.symbol, days);
  const meta = feeds.lookup(req.params.symbol);
  // SMA(10) overlay computed server-side from closes
  const closes = hist.prices.map(p => p.price);
  const sma = hist.prices.map((p, i) => {
    if (i < 9) return { t: p.t, value: null };
    const slice = closes.slice(i - 9, i + 1);
    return { t: p.t, value: slice.reduce((a, b) => a + b, 0) / 10 };
  });
  // v3: full indicator bundle when candles exist
  let bundle = null;
  if (hist.candles && hist.candles.length) {
    const volByT = new Map((hist.volumes || []).map(v => [v.t, v.volume]));
    const candles = hist.candles.map(c => ({ ...c, volume: volByT.get(c.t) || 0 }));
    bundle = indicators.bundle(candles);
  }
  res.json({ symbol: meta.symbol, name: meta.name, type: meta.type, days, ...hist, sma, indicators: bundle });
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

/* ================= v3: Live stream (SSE) ================= */
app.get('/api/stream', (req, res) => live.sseHandler(req, res));
app.get('/api/freshness', (req, res) => res.json(live.freshness()));
app.post('/api/live/cycle', wrap(async (req, res) => res.json(await live.cycle())));

/* ================= v3: Orders + fill engine ================= */
app.get('/api/orders', (req, res) => res.json({ orders: orders.listOrders(req.query.status), slippagePct: orders.slippagePct(), types: orders.TYPES }));
app.post('/api/orders', wrap(async (req, res) => {
  const { order, fill } = await orders.placeOrder(req.body || {});
  res.json({ ok: true, order, fill, portfolio: await paper.portfolio() });
}));
app.post('/api/orders/oco', wrap(async (req, res) => {
  const { a, b } = req.body || {};
  if (!a || !b) throw badReq('OCO requires two order legs {a, b}');
  res.json({ ok: true, ...(await orders.placeOco(a, b)) });
}));
app.get('/api/orders/:id/events', (req, res) => res.json({ events: orders.orderEvents(req.params.id) }));
app.post('/api/orders/:id/cancel', (req, res) => {
  try { res.json({ ok: true, order: orders.cancelOrder(req.params.id) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.patch('/api/orders/:id', (req, res) => {
  try { res.json({ ok: true, order: orders.modifyOrder(req.params.id, req.body || {}) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/orders/evaluate', wrap(async (req, res) => res.json({ fills: await orders.evaluateOrders() })));
app.get('/api/risk/kill-switch', wrap(async (req, res) => res.json(await orders.dailyLossState())));
app.put('/api/risk/slippage', (req, res) => {
  const v = Number((req.body || {}).slippagePct);
  if (![0, 0.1, 0.5].includes(v)) return res.status(400).json({ error: 'slippagePct must be 0, 0.1 or 0.5' });
  const { setSetting } = require('./server/db');
  setSetting('cfg:slippagePct', v);
  res.json({ ok: true, slippagePct: v });
});

/* ================= v3: Watchlists ================= */
app.get('/api/watchlists', (req, res) => res.json({ watchlists: pro.listWatchlists() }));
app.post('/api/watchlists', (req, res) => {
  try { res.json({ ok: true, watchlist: pro.createWatchlist((req.body || {}).name) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.delete('/api/watchlists/:id', (req, res) => res.json(pro.deleteWatchlist(req.params.id)));
app.get('/api/watchlists/:id', wrap(async (req, res) => res.json(await pro.watchlistView(req.params.id, { spark: req.query.spark === '1' }))));
app.post('/api/watchlists/:id/items', (req, res) => {
  try { res.json(pro.addWatchItem(req.params.id, (req.body || {}).symbol, (req.body || {}).note)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.delete('/api/watchlists/:id/items/:symbol', (req, res) => res.json(pro.removeWatchItem(req.params.id, req.params.symbol)));
app.post('/api/watchlists/:id/import', (req, res) => {
  try { res.json(pro.importWatchlist(req.params.id, (req.body || {}).text)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/watchlists/:id/export', (req, res) => {
  const items = pro.watchlistItems(req.params.id);
  res.type('text/plain').send(items.map(i => i.symbol).join('\n'));
});
app.get('/api/recent', (req, res) => res.json({ symbols: pro.listRecent() }));
app.post('/api/recent', (req, res) => { pro.touchRecent((req.body || {}).symbol); res.json({ ok: true }); });

/* ================= v3: Screener ================= */
app.get('/api/screener/presets', (req, res) => res.json({ presets: pro.listScreenerPresets() }));
app.post('/api/screener/presets', (req, res) => {
  try { res.json(pro.saveScreenerPreset((req.body || {}).name, (req.body || {}).params)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.delete('/api/screener/presets/:id', (req, res) => res.json(pro.deleteScreenerPreset(req.params.id)));
app.get('/api/screener', wrap(async (req, res) => {
  let params = { ...req.query };
  if (req.query.preset && pro.SCREENER_PRESETS[req.query.preset]) params = { ...pro.SCREENER_PRESETS[req.query.preset].params, ...params };
  delete params.preset;
  res.json(await pro.runScreener(params));
}));
app.get('/api/screener/export.csv', wrap(async (req, res) => {
  const { rows } = await pro.runScreener({ ...req.query });
  res.type('text/csv').send(pro.rowsToCsv(rows));
}));
app.get('/api/market/sector-rotation', wrap(async (req, res) => res.json({ sectors: await pro.sectorRotation() })));

/* ================= v3: Market sections ================= */
app.get('/api/market/overview', wrap(async (req, res) => res.json(await market.overview())));
app.get('/api/market/strips', wrap(async (req, res) => res.json(await market.strips())));
app.get('/api/market/options/:symbol', wrap(async (req, res) => res.json(await feeds.getOptions(req.params.symbol.toUpperCase()))));
app.get('/api/market/earnings', wrap(async (req, res) => {
  const syms = req.query.symbols ? String(req.query.symbols).split(',') : null;
  res.json(await feeds.getEarnings(syms));
}));
app.get('/api/market/events/:symbol', wrap(async (req, res) => res.json(await market.stockEvents(req.params.symbol))));
app.get('/api/market/news', wrap(async (req, res) => {
  const data = await feeds.getNews();
  let items = data.items;
  if (req.query.source) items = items.filter(i => i.source === req.query.source);
  if (req.query.q) items = items.filter(i => i.title.toLowerCase().includes(String(req.query.q).toLowerCase()));
  res.json({ ...data, items });
}));
app.get('/api/market/analyst/:symbol', (req, res) => res.json({ symbol: req.params.symbol.toUpperCase(), ...market.HONEST.analyst }));
app.get('/api/market/short-interest/:symbol', (req, res) => res.json({ symbol: req.params.symbol.toUpperCase(), ...market.HONEST.shortInterest }));
app.get('/api/market/ipo-calendar', (req, res) => res.json(market.HONEST.ipo));
app.get('/api/market/splits-calendar', (req, res) => res.json(market.HONEST.splitsForward));
app.get('/api/market/economic-calendar', wrap(async (req, res) => {
  // v4: with a free FRED key this serves real indicator values; without one
  // it stays the honest placeholder (which now names the free-key option).
  const fred = await feeds.freefeeds.fredIndicators().catch(e => ({ available: false, configured: !!feeds.freefeeds.fredKey(), feature: 'Economic indicators', source: 'FRED (Federal Reserve Economic Data)', reason: `FRED request failed: ${e.message}. No indicator values are shown rather than invented ones.`, asOf: Date.now() }));
  if (fred.configured) return res.json(fred);
  res.json(market.HONEST.economicCalendar);
}));
app.get('/api/market/economic', wrap(async (req, res) => {
  const fred = await feeds.freefeeds.fredIndicators().catch(e => ({ available: false, configured: !!feeds.freefeeds.fredKey(), feature: 'Economic indicators', source: 'FRED (Federal Reserve Economic Data)', reason: `FRED request failed: ${e.message}`, asOf: Date.now() }));
  res.json(fred);
}));
app.get('/api/market/edgar/:symbol', wrap(async (req, res) => {
  try {
    const info = await feeds.edgarFor(req.params.symbol);
    if (!info) return res.json({ available: false, symbol: req.params.symbol.toUpperCase(), reason: `No EDGAR-listed company matches ${req.params.symbol} (crypto or not SEC-registered).` });
    res.json({ available: true, ...info });
  } catch (e) {
    res.json({ available: false, symbol: req.params.symbol.toUpperCase(), reason: `EDGAR lookup failed: ${e.message}` });
  }
}));
app.get('/api/market/insider/:symbol', wrap(async (req, res) => res.json(await feeds.edgarInsider(req.params.symbol.toUpperCase()))));
app.get('/api/crypto-detail/:symbol', wrap(async (req, res) => {
  const meta = feeds.lookup(req.params.symbol.toUpperCase());
  if (!meta || meta.type !== 'crypto') throw badReq('Not a crypto symbol in the universe');
  res.json({ symbol: meta.symbol, ...(await feeds.cryptoDetail(meta.coingeckoId)) });
}));

/* ================= v3: Analytics ================= */
app.get('/api/analytics', wrap(async (req, res) => res.json(await pro.analytics())));
app.get('/api/analytics/benchmark', wrap(async (req, res) => {
  const days = [7, 30, 90, 180, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  res.json(await pro.benchmark(days));
}));
app.get('/api/analytics/equity.csv', (req, res) => res.type('text/csv').send(pro.equityCsv()));
app.post('/api/analytics/whatif', wrap(async (req, res) => {
  const pct = Number((req.body || {}).pct);
  if (Number.isNaN(pct) || Math.abs(pct) > 90) throw badReq('pct must be a number in [-90, 90]');
  res.json(await pro.whatIf(pct, !!(req.body || {}).useBeta));
}));
app.get('/api/reports/weekly', (req, res) => res.json(pro.weeklyReport()));

/* ================= v3: Alert rules ================= */
app.get('/api/alert-rules', (req, res) => res.json({ rules: pro.listRules(), kinds: pro.RULE_KINDS }));
app.post('/api/alert-rules', (req, res) => {
  try { res.json({ ok: true, rule: pro.createRule(req.body || {}) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.patch('/api/alert-rules/:id', (req, res) => {
  try { res.json({ ok: true, rule: pro.updateRule(req.params.id, req.body || {}) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.delete('/api/alert-rules/:id', (req, res) => res.json(pro.deleteRule(req.params.id)));
app.post('/api/alert-rules/evaluate', wrap(async (req, res) => res.json({ fired: await pro.evaluateAlertRules() })));
app.get('/api/alerts/search', (req, res) => {
  res.json({ alerts: pro.listAlertsFiltered({ kind: req.query.kind, q: req.query.q, limit: req.query.limit }) });
});

/* ================= v3: Journal ================= */
app.get('/api/journal', (req, res) => res.json(pro.journal()));
app.get('/api/journal/export.csv', (req, res) => res.type('text/csv').send(pro.tradesCsv()));
app.put('/api/trades/:id/note', (req, res) => res.json(pro.setTradeNote(req.params.id, (req.body || {}).note, (req.body || {}).tags)));
app.post('/api/journal/import', (req, res) => {
  try { res.json(pro.importTradesCsv((req.body || {}).csv)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/journal/review/:exitTradeId', wrap(async (req, res) => {
  const j = pro.journal();
  const pair = j.pairs.find(p => p.exitTradeId === Number(req.params.exitTradeId));
  if (!pair) throw badReq('Closed trade not found');
  const hist = await feeds.getHistory(pair.symbol, 90).catch(() => null);
  res.json({ pair, history: hist });
}));

/* ================= v3: Accounts ================= */
app.get('/api/accounts', (req, res) => res.json({ accounts: pro.listAccounts(), activeAccountId: paper.activeAccountId() }));
app.post('/api/accounts', (req, res) => {
  try { res.json({ ok: true, account: pro.createAccount((req.body || {}).name, (req.body || {}).startingCash) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/accounts/switch', wrap(async (req, res) => {
  pro.switchAccount((req.body || {}).id);
  res.json({ ok: true, portfolio: await paper.portfolio() });
}));
app.post('/api/accounts/cash', (req, res) => {
  try { res.json({ ok: true, ...pro.cashActivity((req.body || {}).amount, (req.body || {}).kind) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/accounts/ledger', (req, res) => res.json({ entries: pro.listLedger(req.query.limit) }));

/* ================= v3: Annotations / checklist / thesis / compare ================= */
app.get('/api/annotations/:symbol', (req, res) => res.json({ annotations: pro.listAnnotations(req.params.symbol) }));
app.post('/api/annotations/:symbol', (req, res) => {
  const b = req.body || {};
  res.json({ ok: true, ...pro.addAnnotation(req.params.symbol, b.text, b.price) });
});
app.delete('/api/annotations/:id', (req, res) => res.json(pro.deleteAnnotation(req.params.id)));
app.get('/api/checklist/:symbol', (req, res) => res.json({ items: pro.getChecklist(req.params.symbol) }));
app.post('/api/checklist/:symbol', (req, res) => {
  try { res.json(pro.setChecklistItem(req.params.symbol, (req.body || {}).item, (req.body || {}).checked)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/positions/:symbol/thesis', (req, res) => res.json({ symbol: req.params.symbol.toUpperCase(), thesis: pro.getThesis(req.params.symbol) }));
app.put('/api/positions/:symbol/thesis', (req, res) => res.json(pro.setThesis(req.params.symbol, (req.body || {}).thesis)));
app.get('/api/compare', wrap(async (req, res) => {
  if (!req.query.a || !req.query.b) throw badReq('compare requires ?a=SYM&b=SYM');
  res.json(await pro.compareAssets(req.query.a, req.query.b));
}));

/* ================= v8: Gizmo operator dashboard ================= */
app.get('/api/gizmo', wrap(async (req, res) => res.json(await gizmo.payload())));
app.post('/api/gizmo/log', (req, res) => {
  try { res.json({ ok: true, entry: gizmo.appendEntry(req.body || {}) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

const PORT = Number(process.env.PORT || 4173);
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Nexus Hood Rally running at http://localhost:${PORT} (PAPER TRADING ONLY)`);
    agent.start();
    live.start();
    // v4: optional Coinbase websocket ticker (keyless). REST polling remains
    // the fallback if the socket can't connect from here — see Freshness Centre.
    try { feeds.freefeeds.startCoinbaseWs(); } catch (e) { console.error('[coinbase-ws] start failed:', e.message); }
  });
}
module.exports = app;
