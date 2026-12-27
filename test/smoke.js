'use strict';
/**
 * Smoke test: boots the app against a TEMP database on a test port and hits
 * health, scanner, paper-trading, picks and alerts APIs.
 * Run: npm run smoke   (network access improves coverage but offline failures
 * are reported as warnings for feed-dependent checks, not silent passes.)
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 4199;
const BASE = `http://localhost:${PORT}`;
const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nhr-smoke-')), 'test.db');
// v8: the smoke server's gizmo log is a COPY of the real seed in the temp
// dir — GET checks see the true seed, POST appends land on the copy, and
// the committed data/gizmo-log.json is never polluted by the test run.
fs.copyFileSync(path.join(__dirname, '..', 'data', 'gizmo-log.json'), path.join(path.dirname(tmpDb), 'gizmo-log.json'));

let passed = 0, failed = 0, warned = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name} ${extra}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
};
const warn = (name, extra = '') => { warned++; console.log(`  ⚠ ${name} ${extra}`); };

async function j(pathname, opts) {
  const res = await fetch(BASE + pathname, opts);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('Nexus Hood Rally — smoke test');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), NHR_DB_PATH: tmpDb, NHR_GIZMO_LOG_PATH: path.join(path.dirname(tmpDb), 'gizmo-log.json'), AGENT_AUTOTRADE: 'false', SCAN_INTERVAL_MIN: '60' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    // wait for health
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      try { const r = await j('/api/health'); up = r.body.ok === true; } catch { await sleep(500); }
    }
    ok('server boots + /api/health', up);
    if (!up) throw new Error('server never came up');
    try {
      require('child_process').execFileSync(process.execPath, [require('path').join(__dirname, 'fill-engine.js')], { stdio: 'inherit' });
      ok('fill-engine direct tests (stubbed prices, see above)', true);
    } catch { ok('fill-engine direct tests (stubbed prices)', false); }
    try {
      require('child_process').execFileSync(process.execPath, [require('path').join(__dirname, 'freefeeds.js')], { stdio: 'inherit' });
      ok('free-feeds direct tests (fixture parsers/config, see above)', true);
    } catch { ok('free-feeds direct tests (fixture parsers/config)', false); }
    try {
      require('child_process').execFileSync(process.execPath, [require('path').join(__dirname, 'operator-authority.js')], { stdio: 'inherit' });
      ok('operator-authority direct tests (v9 rulings, stubbed prices, see above)', true);
    } catch { ok('operator-authority direct tests (v9 rulings, stubbed prices)', false); }


    const status = await j('/api/status');
    ok('/api/status has market + settings', !!status.body.market && !!status.body.settings);
    ok('paper starting cash is 1000 by default (Jeff v2 rule)', status.body.settings.startingCash === 1000);

    const uni = await j('/api/universe');
    ok('/api/universe lists Robinhood assets', uni.body.assets.length >= 50, `(${uni.body.assets.length} assets)`);
    ok('universe includes SHIB + PEPE + BONK', ['SHIB', 'PEPE', 'BONK'].every(s => uni.body.assets.some(a => a.symbol === s)));

    const pf0 = await j('/api/portfolio');
    ok('portfolio starts at exactly $1,000 fresh', pf0.body.cash === 1000 && pf0.body.equity === 1000, `(equity=${pf0.body.equity})`);

    // Scanner (feed-dependent)
    const scan = await j('/api/scanner?refresh=1');
    if (scan.body.results && scan.body.results.length) {
      ok('scanner returns real under-ceiling climbers', scan.body.results.every(r => r.price < scan.body.maxPrice && typeof r.score === 'number'),
        `(${scan.body.results.length} results, top: ${scan.body.results[0].symbol} @ ${scan.body.results[0].price}, score ${scan.body.results[0].score})`);
      ok('scanner results carry rationale', scan.body.results.every(r => typeof r.rationale === 'string' && r.rationale.length > 10));
    } else {
      warn('scanner returned no results (feeds unreachable from here?)', JSON.stringify(scan.body.errors || []));
    }

    // Quote + history (feed-dependent)
    const quote = await j('/api/quote/SHIB');
    if (quote.status === 200 && quote.body.price > 0) ok('live SHIB quote', true, `(${quote.body.price} via ${quote.body.source})`);
    else warn('SHIB quote unavailable', `status=${quote.status} ${quote.body.error || ''}`);

    const hist = await j('/api/history/SHIB?days=30');
    if (hist.status === 200 && hist.body.prices?.length > 5) ok('SHIB 30d history + SMA', hist.body.sma?.length === hist.body.prices.length, `(${hist.body.prices.length} points)`);
    else warn('SHIB history unavailable', `status=${hist.status}`);

    // Paper trade round-trip (feed-dependent price)
    if (quote.status === 200) {
      const buy = await j('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'buy', amountUsd: 250 }) });
      ok('manual paper buy fills at live price', buy.status === 200 && buy.body.trade.qty > 0, buy.status === 200 ? `(${buy.body.trade.qty} SHIB @ ${buy.body.trade.price})` : JSON.stringify(buy.body));
      const pf1 = await j('/api/portfolio');
      ok('position appears + cash reduced', pf1.body.positions.length === 1 && pf1.body.cash === 750);
      const sell = await j('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'sell', qty: 'all' }) });
      ok('paper sell-all closes position', sell.status === 200);
      const trades = await j('/api/trades');
      ok('trade log records both trades with rationale', trades.body.trades.length === 2 && trades.body.trades.every(t => t.rationale));
    } else {
      warn('paper trade round-trip skipped (no live quote)');
    }


    // Utility Board (v2) — filters, grades, spotlight, news, graded-pick tagging
    const MEMES = ['PEPE','SHIB','DOGE','BONK','WIF','FLOKI','PENGU','PNUT','POPCAT','MEW','MOODENG','TRUMP','PUMP','SPX','FARTCOIN'];
    const board = await j('/api/utility-board?refresh=1');
    if (board.body && Array.isArray(board.body.picks) && Array.isArray(board.body.evaluated)) {
      ok('utility board shape (picks/evaluated/spotlight/criteria)', Array.isArray(board.body.spotlight) && !!board.body.criteria && !!board.body.simNote);
      ok('utility picks enforce ALL filters (RH + utility + $0.005-$0.05 + launched >= 2024-12-26)',
        board.body.picks.every(p => p.robinhood === true && p.category === 'utility' && p.price >= 0.005 && p.price < 0.05 && p.launchedDate >= '2024-12-26'),
        `(picks: ${board.body.picks.map(p => p.symbol + ' ' + p.grade).join(', ') || 'none today'})`);
      ok('no meme symbol appears on the graded utility board', board.body.picks.every(p => !MEMES.includes(p.symbol)));
      ok('every board coin carries a grade + recommendation', [...board.body.picks, ...board.body.evaluated].every(p => typeof p.grade === 'string' && typeof p.gradeScore === 'number' && typeof p.recommendation === 'string'));
      ok('evaluated coins each carry explicit failed criteria', board.body.evaluated.length >= 10 && board.body.evaluated.every(p => Array.isArray(p.failedCriteria) && p.failedCriteria.length >= 1),
        `(${board.body.evaluated.length} evaluated)`);
      const zora = board.body.evaluated.find(p => p.symbol === 'ZORA');
      ok('ZORA evaluated (utility, new, RH) — excluded with a stated reason', !!zora && zora.failedCriteria.length >= 1, zora ? `(${zora.failedCriteria.join('; ')})` : '(missing)');
      const moodeng = board.body.evaluated.find(p => p.symbol === 'MOODENG');
      ok('MOODENG excluded with the meme reason', !!moodeng && moodeng.failedCriteria.some(f => f.includes('Meme — excluded by your rule')));
      ok('news fields present-or-honestly-empty on every board coin', [...board.body.picks, ...board.body.evaluated].every(p => Array.isArray(p.news) && !!p.newsFetchedAt));
      ok('spotlight coins are labelled memes, climbing 7d AND 30d, with why-climbing research',
        board.body.spotlight.every(sp => sp.category === 'meme' && sp.label.includes('not a graded utility pick') && sp.pct7d > 0 && sp.pct30d > 0 && typeof sp.whyClimbing === 'string' && sp.whyClimbing.length > 20),
        `(spotlight: ${board.body.spotlight.map(sp => sp.symbol).join(', ') || 'none climbing today'})`);
      const tradesNow = await j('/api/trades?limit=200');
      const gp = (tradesNow.body.trades || []).filter(t => t.source === 'graded-pick');
      ok('graded-pick trades only ever come from qualifying B- picks', gp.every(t => board.body.picks.some(p => p.symbol === t.symbol && p.gradeScore >= 80)), `(${gp.length} graded-pick trades)`);
      ok('no spotlight meme is in the sim as a graded pick', gp.every(t => !board.body.spotlight.some(sp => sp.symbol === t.symbol)));
    } else {
      warn('utility board unavailable', JSON.stringify(board.body || {}).slice(0, 200));
    }

    // Full research report (v2) — crypto + stock + unknown
    const repPepe = await j('/api/report/PEPE');
    ok('report for PEPE returns all sections', repPepe.status === 200 && !!repPepe.body.grade && repPepe.body.research?.category === 'meme' && Array.isArray(repPepe.body.news) && !!repPepe.body.sim && repPepe.body.history?.launchedDate === '2023-04-17',
      repPepe.status === 200 ? `(grade ${repPepe.body.grade?.letter}, news ${repPepe.body.news.length})` : JSON.stringify(repPepe.body).slice(0, 150));
    const repBio = await j('/api/report/BIO');
    ok('report for BIO (utility candidate) has sourced news + utility research', repBio.status === 200 && repBio.body.research?.category === 'utility' && repBio.body.news.length >= 1 && !!repBio.body.news[0].source && !!repBio.body.news[0].url);
    const repSofi = await j('/api/report/SOFI');
    ok('report for SOFI (stock) returns all sections on the stock rubric', repSofi.status === 200 && repSofi.body.type === 'stock' && !!repSofi.body.grade && String(repSofi.body.grade.rubricBasis).includes('stock rubric') && (repSofi.body.research?.summary || '').length > 20 && Array.isArray(repSofi.body.news) && !!repSofi.body.sim,
      repSofi.status === 200 ? `(grade ${repSofi.body.grade?.letter})` : JSON.stringify(repSofi.body).slice(0, 150));
    const repBad = await j('/api/report/NOTREAL');
    ok('report for unknown symbol is 404, not fabricated', repBad.status === 404);

    // Validation
    const badTrade = await j('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'NOTREAL', side: 'buy', amountUsd: 10 }) });
    ok('unknown symbol rejected with 400', badTrade.status === 400);
    const overSpend = await j('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'buy', amountUsd: 999999 }) });
    ok('overspend rejected', overSpend.status === 400, `(${overSpend.body.error || ''})`);

    // Picks (feed-dependent entry price)
    if (quote.status === 200) {
      const pick = await j('/api/picks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'PEPE', note: 'smoke test' }) });
      ok('pick records live entry price', pick.status === 200 && pick.body.pick.entryPrice > 0, pick.status === 200 ? `(PEPE @ ${pick.body.pick.entryPrice}, verdict: ${pick.body.pick.verdict})` : JSON.stringify(pick.body));
      const sb = await j('/api/picks/scoreboard');
      ok('picks scoreboard computes', sb.body.total === 1 && sb.body.winRatePct !== undefined);
      const del = await j(`/api/picks/${pick.body.pick.id}`, { method: 'DELETE' });
      ok('pick delete works', del.body.ok === true);
    } else {
      warn('picks checks skipped (no live quote)');
    }


    /* ================= v3 pro workstation ================= */
    // SSE stream responds with a hello event
    try {
      const ctrl = new AbortController();
      const res = await fetch(BASE + '/api/stream', { signal: ctrl.signal });
      const reader = res.body.getReader();
      const first = await Promise.race([reader.read(), sleep(4000).then(() => null)]);
      const text = first ? new TextDecoder().decode(first.value) : '';
      ctrl.abort();
      ok('SSE /api/stream sends hello', text.includes('hello') && text.includes('paperOnly'));
    } catch (e) { ok('SSE /api/stream sends hello', false, e.message); }

    const fresh = await j('/api/freshness');
    ok('freshness centre reports feeds + cycle state', !!fresh.body.feeds && 'live' in fresh.body);

    // Orders: place a working limit buy far above market (fills on evaluate), a deep limit (stays working), cancel flow
    const ordLim = await j('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'buy', type: 'limit', qty: 100000, limitPrice: 1 }) });
    ok('limit order placed working', ordLim.status === 200 && ordLim.body.order.status === 'working', JSON.stringify(ordLim.body).slice(0, 120));
    const ev = await j('/api/orders/evaluate', { method: 'POST' });
    ok('fill engine evaluates working orders', ev.status === 200 && Array.isArray(ev.body.fills));
    const ordList = await j('/api/orders');
    const filledLim = ordList.body.orders.find(o => o.id === ordLim.body.order.id);
    ok('limit buy filled by engine at live price', filledLim && filledLim.status === 'filled' && filledLim.filled_qty > 0, filledLim ? `(${filledLim.filled_qty} @ ${filledLim.avg_fill_price})` : '');
    const ordBad = await j('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'buy', type: 'limit', qty: 10 }) });
    ok('limit order without limitPrice rejected 400', ordBad.status === 400);
    const ordDeep = await j('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'buy', type: 'limit', qty: 10, limitPrice: 0.0000001, expiry: 'day' }) });
    ok('day limit order placed with expiry', ordDeep.status === 200 && ordDeep.body.order.expires_ts > Date.now());
    const ordCancel = await j(`/api/orders/${ordDeep.body.order.id}/cancel`, { method: 'POST' });
    ok('order cancel works', ordCancel.body.order.status === 'cancelled');
    const ordEvents = await j(`/api/orders/${ordDeep.body.order.id}/events`);
    ok('order timeline has placed + cancelled', ordEvents.body.events.map(e => e.event).join(',') === 'placed,cancelled', `(${ordEvents.body.events.map(e => e.event).join(',')})`);
    // clean the filled SHIB position back out so later checks see a tidy book
    await j('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'sell', qty: 'all' }) });

    // Watchlists CRUD + import/export + view
    const wl = await j('/api/watchlists', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Smoke WL' }) });
    ok('watchlist create', wl.status === 200 && wl.body.watchlist.id > 0);
    const wlId = wl.body.watchlist.id;
    await j(`/api/watchlists/${wlId}/items`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', note: 'smoke' }) });
    const wlImp = await j(`/api/watchlists/${wlId}/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'PEPE, NOTREAL BONK' }) });
    ok('watchlist import adds real symbols, skips unknown', wlImp.body.added.length === 2 && wlImp.body.skipped.length === 1, JSON.stringify(wlImp.body));
    const wlView = await j(`/api/watchlists/${wlId}?spark=1`);
    ok('watchlist view has live rows + summary', wlView.body.rows.length === 3 && wlView.body.rows.every(r => 'price' in r), `(${wlView.body.rows.map(r => r.symbol).join(',')})`);
    const wlExp = await fetch(`${BASE}/api/watchlists/${wlId}/export`);
    ok('watchlist export is plain symbol list', (await wlExp.text()).includes('PEPE'));
    await j(`/api/watchlists/${wlId}/items/PEPE`, { method: 'DELETE' });
    const wlView2 = await j(`/api/watchlists/${wlId}`);
    ok('watchlist item remove works', wlView2.body.rows.length === 2);
    await j(`/api/watchlists/${wlId}`, { method: 'DELETE' });

    // Screener + presets
    const scr = await j('/api/screener?type=crypto&maxPrice=0.05&sort=pct30d');
    ok('screener filters crypto under $0.05', scr.status === 200 && scr.body.rows.every(r => r.type === 'crypto' && r.price <= 0.05), `(${scr.body.rows.length} rows)`);
    const scrStocks = await j('/api/screener?type=stock&rsiMin=0&rsiMax=100');
    ok('screener stock rows carry RSI from the 1y series', scrStocks.status === 200 && scrStocks.body.rows.length > 0 && scrStocks.body.rows.filter(r => typeof r.rsi === 'number').length >= scrStocks.body.rows.length * 0.9, `(${scrStocks.body.rows.length} stocks; without RSI: ${scrStocks.body.rows.filter(r => typeof r.rsi !== 'number').map(r => r.symbol).join(',') || 'none'})`);
    const scrPreset = await j('/api/screener/presets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Smoke preset', params: { type: 'crypto', maxPrice: 0.01 } }) });
    ok('screener preset save', scrPreset.body.ok === true);
    const scrPresets = await j('/api/screener/presets');
    ok('screener presets include builtins + saved', scrPresets.body.presets.some(p => p.id === 'top-movers') && scrPresets.body.presets.some(p => p.name === 'Smoke preset'));
    const scrCsv = await fetch(`${BASE}/api/screener/export.csv?type=crypto&maxPrice=0.05`);
    ok('screener CSV export', (await scrCsv.text()).startsWith('symbol,name,type'));

    // Analytics + benchmark + journal
    const ana = await j('/api/analytics');
    ok('analytics returns stats + allocation + risk', ana.status === 200 && !!ana.body.stats && !!ana.body.allocation && !!ana.body.risk && Array.isArray(ana.body.curve));
    ok('analytics per-source stats object present', typeof ana.body.stats.perSource === 'object');
    const bench = await j('/api/analytics/benchmark?days=30');
    if (bench.status === 200 && bench.body.series?.length > 5) ok('benchmark ^GSPC series real', typeof bench.body.benchmarkReturnPct === 'number', `(${bench.body.benchmarkReturnPct.toFixed(2)}% 30d)`);
    else warn('benchmark unavailable from here', `status=${bench.status}`);
    const jour = await j('/api/journal');
    ok('journal returns FIFO pairs + stats', Array.isArray(jour.body.pairs) && !!jour.body.stats && Array.isArray(jour.body.openLots));
    const jourCsv = await fetch(`${BASE}/api/journal/export.csv`);
    ok('journal CSV export has header + rows', (await jourCsv.text()).includes('side,symbol'));
    const eqCsv = await fetch(`${BASE}/api/analytics/equity.csv`);
    ok('equity CSV export', (await eqCsv.text()).startsWith('ts,equity,cash'));
    const weekly = await j('/api/reports/weekly');
    ok('weekly report computes', weekly.body.periodDays === 7 && 'realizedPnl' in weekly.body);
    const whatif = await j('/api/analytics/whatif', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pct: -10 }) });
    ok('what-if shock computes shocked equity <= current', whatif.status === 200 && whatif.body.equityShocked <= whatif.body.equityNow + 1e-9, `(${whatif.body.equityNow} -> ${whatif.body.equityShocked})`);

    // Alert rules: price_above at $0 fires on evaluate; snooze/pause/delete
    const rule = await j('/api/alert-rules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'price_above', symbol: 'SHIB', params: { price: 0.0000001 } }) });
    ok('alert rule create', rule.status === 200 && rule.body.rule.id > 0, JSON.stringify(rule.body).slice(0, 120));
    const firedRes = await j('/api/alert-rules/evaluate', { method: 'POST' });
    ok('alert rule fires on evaluate', firedRes.body.fired.some(f => f.ruleId === rule.body.rule.id), JSON.stringify(firedRes.body.fired).slice(0, 150));
    const firedAgain = await j('/api/alert-rules/evaluate', { method: 'POST' });
    ok('alert rule does not refire while state stays hit', !firedAgain.body.fired.some(f => f.ruleId === rule.body.rule.id));
    const ruleSnooze = await j(`/api/alert-rules/${rule.body.rule.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snoozeHours: 24 }) });
    ok('alert rule snooze sets snoozed_until', ruleSnooze.body.rule.snoozed_until > Date.now());
    await j(`/api/alert-rules/${rule.body.rule.id}`, { method: 'DELETE' });
    const alertSearch = await j('/api/alerts/search?kind=rule');
    ok('alert history search finds fired rule alerts', alertSearch.body.alerts.length >= 1);

    // Market sections
    const mov = await j('/api/market/overview');
    ok('market overview shape (indices/sectors/breadth)', mov.status === 200 && mov.body.indices.length === 5 && mov.body.sectors.length === 11 && !!mov.body.breadth, mov.body.indices?.filter(i => i.ok).length + '/5 indices live');
    const strips = await j('/api/market/strips');
    ok('strips return futures/forex/yields/global groups', strips.status === 200 && strips.body.futures.length === 4 && strips.body.global.length === 5);
    const opt = await j('/api/market/options/F');
    ok('options endpoint is real chain OR honest unavailable', opt.status === 200 && typeof opt.body.available === 'boolean' && (opt.body.available ? Array.isArray(opt.body.calls) : /unavailable/i.test(opt.body.reason)), opt.body.available ? '(live chain)' : '(honest unavailable)');
    const earn = await j('/api/market/earnings');
    ok('earnings endpoint is real rows OR honest unavailable', earn.status === 200 && typeof earn.body.available === 'boolean' && (earn.body.available || /unavailable/i.test(earn.body.reason)));
    const news = await j('/api/market/news');
    ok('news endpoint returns RSS items with sources', news.status === 200 && Array.isArray(news.body.items) && news.body.sources.length === 2, `(${news.body.items.length} items)`);
    const events = await j('/api/market/events/F');
    ok('stock events endpoint answers (div/splits history)', events.status === 200 && typeof events.body.available === 'boolean');
    const edgar = await j('/api/market/edgar/F');
    if (edgar.status === 200 && edgar.body.cik) ok('EDGAR lookup for F returns real CIK + filing links', String(edgar.body.filingsUrl).includes('sec.gov'), `(CIK ${edgar.body.cik})`);
    else warn('EDGAR lookup unavailable from here', `status=${edgar.status}`);
    const insider = await j('/api/market/insider/F');
    ok('insider Form 4 endpoint answers honestly', insider.status === 200 && typeof insider.body.available === 'boolean', insider.body.available ? `(${insider.body.filings.length} Form 4s)` : `(${(insider.body.reason || '').slice(0, 60)})`);
    const cdetail = await j('/api/crypto-detail/SHIB');
    if (cdetail.status === 200 && cdetail.body.ath > 0) ok('crypto supply/ATH block real (CoinGecko)', cdetail.body.circulatingSupply > 0, `(ATH ${cdetail.body.ath})`);
    else warn('crypto detail unavailable from here', `status=${cdetail.status}`);
    const analyst = await j('/api/market/analyst/F');
    ok('analyst ratings honest-unavailable state', analyst.body.available === false && /crumb/i.test(analyst.body.reason));
    const hist365 = await j('/api/history/SHIB?days=365');
    if (hist365.status === 200 && hist365.body.indicators) ok('history 365d carries full indicator bundle', Array.isArray(hist365.body.indicators.rsi14) && !!hist365.body.indicators.macd && !!hist365.body.indicators.ichimoku, `(${hist365.body.prices.length} points)`);
    else warn('history 365 unavailable from here', `status=${hist365.status}`);

    // Annotations + checklist + thesis + compare
    const ann = await j('/api/annotations/SHIB', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'smoke note', price: 0.000003 }) });
    ok('annotation create', ann.body.ok === true && ann.body.id > 0);
    const annList = await j('/api/annotations/SHIB');
    ok('annotation list', annList.body.annotations.length === 1);
    await j(`/api/annotations/${ann.body.id}`, { method: 'DELETE' });
    const chk = await j('/api/checklist/SHIB', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: 'Business model understood', checked: true }) });
    ok('checklist item set', chk.body.ok === true);
    const chkGet = await j('/api/checklist/SHIB');
    ok('checklist persists', chkGet.body.items.find(i => i.item === 'Business model understood').checked === true);
    const thesis = await j('/api/positions/SHIB/thesis', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ thesis: 'smoke thesis' }) });
    ok('position thesis save', thesis.body.ok === true);
    const cmp = await j('/api/compare?a=SHIB&b=PEPE');
    ok('compare returns both assets with metrics', cmp.status === 200 && cmp.body.a.symbol === 'SHIB' && cmp.body.b.symbol === 'PEPE' && cmp.body.a.price > 0);

    // Accounts: create + switch + deposit, then switch back to account 1
    const acct = await j('/api/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Smoke Aggressive', startingCash: 500 }) });
    ok('second paper account created', acct.status === 200 && acct.body.account.startingCash === 500);
    const sw = await j('/api/accounts/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: acct.body.account.id }) });
    ok('account switch shows its own $500 cash', sw.body.portfolio.cash === 500 && sw.body.portfolio.positions.length === 0);
    const dep = await j('/api/accounts/cash', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: 100, kind: 'deposit' }) });
    ok('fake deposit lands + ledger', dep.body.cash === 600);
    const led = await j('/api/accounts/ledger');
    ok('cash ledger records open + deposit', led.body.entries.some(e => e.kind === 'open') && led.body.entries.some(e => e.kind === 'deposit'));
    await j('/api/accounts/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 1 }) });

    // CSV import round-trip on account 1 (balanced buy+sell at fixed prices)
    const imp = await j('/api/journal/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ csv: 'ts,side,symbol,qty,price,source\n2026-12-20T00:00:00Z,buy,SHIB,1000000,0.000002,manual\n2026-12-21T00:00:00Z,sell,SHIB,1000000,0.000003,manual' }) });
    ok('journal CSV import executes buy+sell', imp.body.imported === 2 && imp.body.errors.length === 0, JSON.stringify(imp.body));
    const jour2 = await j('/api/journal');
    const importedPair = jour2.body.pairs.find(p => p.symbol === 'SHIB' && Math.abs(p.pnl - 1) < 0.01);
    ok('imported pair shows FIFO P/L of +$1.00', !!importedPair, importedPair ? `(pnl=${importedPair.pnl})` : '');
    if (importedPair) {
      const note = await j(`/api/trades/${importedPair.exitTradeId}/note`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: 'smoke journal note', tags: ['FOMO'] }) });
      ok('journal note + mistake tag save', note.body.ok === true);
    }

    /* ================= v4 free data stack ================= */
    const fresh4 = await j('/api/freshness');
    ok('freshness centre shows each v4 feed separately (coinbase/kraken/alpaca/fred)',
      ['coinbase', 'kraken', 'alpaca', 'fred'].every(k => k in (fresh4.body.feeds || {})),
      `(${Object.keys(fresh4.body.feeds || {}).join(', ')})`);
    ok('alpaca health is an honest configured flag + note',
      typeof fresh4.body.feeds.alpaca.configured === 'boolean' && typeof fresh4.body.feeds.alpaca.note === 'string' && fresh4.body.feeds.alpaca.note.length > 10,
      fresh4.body.feeds.alpaca.configured ? '(configured)' : '(not configured — Yahoo primary)');
    const btcQ = await j('/api/quote/BTC');
    if (btcQ.status === 200 && btcQ.body.price > 0) {
      ok('live BTC quote carries a stack source label', ['Coinbase', 'Kraken', 'Alpaca', 'CoinGecko'].some(s => String(btcQ.body.source).includes(s)), `(${btcQ.body.price} via ${btcQ.body.source})`);
    } else warn('BTC quote unavailable from here', `status=${btcQ.status}`);
    const freshAfter = await j('/api/freshness');
    if (freshAfter.body.feeds.coinbase.ok === true || freshAfter.body.feeds.kraken.ok === true) {
      ok('at least one keyless crypto feed (Coinbase/Kraken) verified live', true,
        `(coinbase ok=${freshAfter.body.feeds.coinbase.ok}, kraken ok=${freshAfter.body.feeds.kraken.ok})`);
    } else warn('Coinbase + Kraken both unreachable from here', `coinbase=${freshAfter.body.feeds.coinbase.lastError} kraken=${freshAfter.body.feeds.kraken.lastError}`);
    const btcHist = await j('/api/history/BTC?days=30');
    if (btcHist.status === 200 && btcHist.body.prices?.length > 5) {
      ok('BTC 30d history returns with a source label', typeof btcHist.body.source === 'string', `(${btcHist.body.prices.length} points via ${btcHist.body.source})`);
      if (String(btcHist.body.source).includes('Coinbase')) ok('BTC history served by Coinbase candles (priority #1)', true);
      else warn('BTC history fell back past Coinbase', `via ${btcHist.body.source}`);
    } else warn('BTC history unavailable from here', `status=${btcHist.status}`);
    const econ = await j('/api/market/economic');
    if (econ.body.configured) {
      ok('FRED configured -> real indicator series', econ.body.available === true && Array.isArray(econ.body.series) && econ.body.series.length >= 1, `(${econ.body.series?.length || 0} series)`);
    } else {
      ok('FRED not configured -> honest state naming the free key', econ.body.available === false && /FRED_API_KEY/.test(econ.body.reason || ''));
      const econCal = await j('/api/market/economic-calendar');
      ok('economic-calendar endpoint stays the honest placeholder without a FRED key', econCal.body.available === false && /FRED/i.test(econCal.body.reason || ''));
    }

    /* ================= v6 app shell ================= */
    const pubDir = path.join(__dirname, '..', 'public');
    const html6 = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
    const css6 = ['style.css', 'pro.css', 'shell.css'].map(f => fs.readFileSync(path.join(pubDir, f), 'utf8')).join('\n');
    const appJs6 = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');
    const proJs6 = fs.readFileSync(path.join(pubDir, 'pro.js'), 'utf8');
    const shellJs6 = fs.readFileSync(path.join(pubDir, 'shell.js'), 'utf8');
    const health6 = await j('/api/health');
    ok('health reports version 11.0.0 + paperOnly', health6.body.version === '11.0.0' && health6.body.paperOnly === true, `(v${health6.body.version})`);
    ok('v6 shell pins the page: html,body 100vh + overflow hidden (no page scroll)',
      /html,\s*body\s*\{[^}]*height:\s*100vh[^}]*overflow:\s*hidden/.test(css6) && html6.includes('id="appShell"'));
    ok('v6 side menu has all five sections (Trade/Research/Watch/Markets/Account)',
      ['trade', 'research', 'watch', 'markets', 'account'].every(sec => html6.includes(`data-section="${sec}"`) && html6.includes(`data-view="${sec}"`)));
    const tabTargets = [...html6.matchAll(/data-tab="(panel-[a-z-]+)"/g)].map(m => m[1]);
    const tabPanels = [...html6.matchAll(/id="(panel-[a-z-]+)"/g)].map(m => m[1]);
    ok('v6 every tab button resolves to a real panel (and vice versa)',
      tabTargets.length === 19 && tabTargets.every(t => tabPanels.includes(t)) && tabPanels.every(t => tabTargets.includes(t)),
      `(${tabTargets.length} tabs)`);
    ok('v6 tab-switch wiring present (shell.js: section + tab activation, nhrGoto)',
      shellJs6.includes('window.nhrGoto') && shellJs6.includes("querySelectorAll('.sm-item')") && shellJs6.includes("querySelectorAll('.tab-btn')") && shellJs6.includes('window.scrollToWidget'));
    ok('v6 persistent chrome: focus chip + account summary + LIVE pill in the pinned top bar, side-menu equity block',
      ['focusChip', 'focusSym', 'focusPrice', 'focusTradeBtn', 'focusReportBtn', 'focusAlertBtn', 'focusWatchBtn', 'topBalance', 'topCashLine', 'livePill', 'sideEquity', 'sideAcctSub', 'accountSwitcher'].every(id => html6.includes(`id="${id}"`)));
    ok('v6 no legacy page-scroll navigation survives (no tasknav, no layout presets, no scrollIntoView)',
      !html6.includes('id="taskNav"') && !html6.includes('id="layoutTabs"') && !appJs6.includes('scrollIntoView') && !proJs6.includes('scrollIntoView') && !proJs6.includes('layoutTabs'));
    ok('v6 trade panel primary actions retained (alert + watchlist + amount chips)',
      html6.includes('id="alertBtn"') && html6.includes('id="watchBtn"') && html6.includes('id="amtChips"'));
    ok('v6 one-click row actions still wired in app + pro renderers',
      appJs6.includes('function wireRowActions') && appJs6.includes('data-act="trade"') && proJs6.includes('ACT_BTNS'));
    // Reachability: walk the tag stream, tracking the open view/tab-panel
    // stack, and prove every one of the 24 v5 widgets lives inside exactly
    // one section view + tab panel of the shell.
    const WIDGETS24 = ['wAccount', 'wChart', 'wTrade', 'wUtility', 'wSpotlight', 'wScanner', 'wWatch', 'wPositions', 'wSuggest', 'wPicks', 'wLog', 'wAlertsFeed', 'wMarket', 'wStrips', 'wWatchPro', 'wScreener', 'wOrders', 'wAnalytics', 'wAlertCentre', 'wJournal', 'wResearch', 'wNews', 'wAccounts', 'wFreshness'];
    const home = {};
    {
      const stack = [];
      const tagRe = /<(\/?)(section|div)(\s[^>]*)?>/g;
      let m;
      while ((m = tagRe.exec(html6))) {
        const [, close, tag, attrs] = m;
        if (close) { stack.pop(); continue; }
        const view = /data-view="([a-z]+)"/.exec(attrs || '')?.[1];
        const panel = /data-tabpanel/.test(attrs || '') ? (/id="(panel-[a-z-]+)"/.exec(attrs || '')?.[1]) : undefined;
        const wid = /id="(w[A-Za-z]+)"/.exec(attrs || '')?.[1];
        stack.push({ view, panel });
        if (wid && WIDGETS24.includes(wid)) {
          const v = [...stack].reverse().find(x => x.view)?.view;
          const pn = [...stack].reverse().find(x => x.panel)?.panel;
          home[wid] = v && pn ? `${v}/${pn}` : null;
        }
      }
    }
    ok('v6 all 24 widgets present in the DOM and reachable in the section/tab map',
      WIDGETS24.every(w => home[w]), `(${Object.keys(home).length}/24 homed: ${WIDGETS24.filter(w => !home[w]).join(', ') || 'none missing'})`);
    ok('v6 shell.js is loaded after app/pro (so its navigation overrides win)',
      html6.indexOf('src="shell.js"') > html6.indexOf('src="pro.js"') && html6.indexOf('src="pro.js"') > html6.indexOf('src="app.js"'));

    /* ================= v7 feature restoration in the shell =================
       Every feature AREA gets a shell presence check: its tab target, its
       widget id, and its key controls must exist in the served HTML, and the
       v7 restorations (correlation grid, settings theme/density, review-mode
       jump, palette coverage, nav persistence, print un-pinning) must be
       wired in the JS/CSS. The audit behind this lives in
       docs/FEATURE-AUDIT-V7.md. */
    const AREAS7 = [
      ['Trade · Chart + Order Ticket', ['panel-trade-chart', 'wChart', 'mainChart', 'tfGroup', 'candleToggle', 'chartTitle', 'wTrade', 'tradeAmount', 'buyBtn', 'sellBtn', 'pickBtn', 'reportBtn', 'alertBtn', 'watchBtn', 'amtChips']],
      ['Trade · Positions', ['panel-trade-positions', 'wPositions', 'posTable', 'posEmptyBtn']],
      ['Trade · Working Orders', ['panel-trade-orders', 'wOrders', 'orderTable', 'killSwitchBox']],
      ['Trade · Journal & Trade Log', ['panel-trade-journal', 'wJournal', 'journalTable', 'journalCsvBtn', 'journalImportBtn', 'journalPrintBtn', 'wLog', 'tradeTable']],
      ['Research · Utility Board + Meme Spotlight', ['panel-research-utility', 'wUtility', 'utilityPicks', 'utilityRefreshBtn', 'excludedTable', 'wSpotlight', 'spotlightList']],
      ['Research · Screener', ['panel-research-screener', 'wScreener', 'scrPreset', 'scrRunBtn', 'scrSaveBtn', 'scrCsvBtn', 'scrTable', 'sectorRotation']],
      ['Research · Market Data (11 research tabs)', ['panel-research-marketdata', 'wResearch', 'researchBody', 'researchSymbol']],
      ['Research · Analytics + correlation grid', ['panel-research-analytics', 'wAnalytics', 'allocChart', 'equityChart', 'benchBtn', 'weeklyBtn', 'equityCsvBtn', 'whatIfBtn', 'corrBox', 'dailyHeat', 'divBox', 'betaBox', 'lotsBox']],
      ['Research · Agent Suggestions', ['panel-research-suggest', 'wSuggest', 'suggestList', 'agentModeTag']],
      ['Watch · Watchlists', ['panel-watch-watchlists', 'wWatchPro', 'wlSelect', 'wlNewBtn', 'wlDelBtn', 'wlAddBtn', 'wlImportBtn', 'wlExportBtn', 'wlColsToggle', 'wlColPicker', 'recentRail', 'wWatch', 'watchList', 'watchFilter']],
      ['Watch · Alert Centre', ['panel-watch-alerts', 'wAlertCentre', 'ruleKind', 'ruleSymbol', 'ruleValue', 'ruleTemplate', 'ruleAddBtn', 'ruleTable', 'alertSound', 'alertNotify', 'alertDigest', 'alertSearch', 'alertHistory']],
      ['Watch · Your Picks', ['panel-watch-picks', 'wPicks', 'scoreboard', 'pickSymbol', 'pickAddBtn', 'pickTable']],
      ['Watch · Alerts Feed', ['panel-watch-feed', 'wAlertsFeed', 'alertList', 'readAllBtn']],
      ['Markets · Overview + strips', ['panel-markets-overview', 'wMarket', 'indexStrip', 'sectorStrip', 'moversUp', 'mostActive', 'breadthBox', 'wStrips', 'futuresStrip', 'forexStrip', 'yieldsStrip', 'globalStrip']],
      ['Markets · Scanner', ['panel-markets-scanner', 'wScanner', 'scanTable', 'rescanBtn', 'scanMeta']],
      ['Markets · News', ['panel-markets-news', 'wNews', 'newsSource', 'newsList', 'newsMeta']],
      ['Account · Accounts & Ledger', ['panel-account-accounts', 'wAccount', 'equityValue', 'resetBtn', 'wAccounts', 'newAcctBtn', 'depositBtn', 'withdrawBtn', 'ledgerTable']],
      ['Account · Settings (incl. appearance)', ['panel-account-settings', 'wSettings', 'openSettingsBtn', 'themeBtnSettings', 'densityBtnSettings']],
      ['Account · Data Freshness', ['panel-account-freshness', 'wFreshness', 'freshBox', 'freshBtn']],
      ['Modals + top bar entry points', ['reportModal', 'reportClose', 'settingsModal', 'settingsBtn', 'settingsSave', 'paletteModal', 'paletteBtn', 'paletteInput', 'alertsBtn', 'alertBadge', 'menuCollapseBtn']],
    ];
    for (const [area, ids] of AREAS7) {
      const missing = ids.filter(id => !html6.includes(`id="${id}"`));
      ok(`v7 shell presence — ${area}`, missing.length === 0, missing.length ? `(missing: ${missing.join(', ')})` : `(${ids.length} ids)`);
    }
    ok('v7 research tabs keep all 11 sub-tabs incl. the honest-unavailable four (options/earnings/analyst/short/ipo)',
      ['options', 'earnings', 'events', 'edgar', 'analyst', 'short', 'ipo', 'econ', 'supply', 'checklist', 'compare'].every(t => html6.includes(`data-rtab="${t}"`)));
    ok('v7 pro chart controls + pro order ticket still injected (indicators, PNG export, ticket, calculator)',
      proJs6.includes('buildChartControls') && proJs6.includes('chartPngBtn') && proJs6.includes('buildTicket') && proJs6.includes('id="tkPlace"') && proJs6.includes('id="calcBtn"') && proJs6.includes('compareInput') && proJs6.includes('subPane'));
    ok('v7 #46 correlation grid: renderer wired to /api/analytics correlation + styled cells',
      proJs6.includes('renderCorrelation') && proJs6.includes('a.correlation') && css6.includes('.corr-table') && css6.includes('.corr-na'));
    ok('v7 #100 theme/density have a Settings home (shared toggles, both button sets)',
      proJs6.includes('themeBtnSettings') && proJs6.includes('densityBtnSettings') && proJs6.includes('function toggleTheme') && proJs6.includes('function toggleDensity'));
    ok('v7 #86 journal review mode jumps to the chart tab (markers would be invisible otherwise)',
      proJs6.includes("nhrGoto('wChart')") && proJs6.includes('reviewMarks'));
    ok('v7 #96 palette jumps cover every widget (24+) + settings',
      (proJs6.match(/\['[^']+', 'w[A-Za-z]+'\]/g) || []).length >= 24 && proJs6.includes("['Settings', 'wSettings']"));
    ok('v7 #98 shell nav state persists (section + per-section tab, localStorage)',
      shellJs6.includes('nhr-shell-nav') && shellJs6.includes('restoreNav'));
    ok('v7 print un-pins the shell (journal #88 + report #72 print fully, report prints alone when open)',
      /@media print/.test(css6) && css6.includes('.tab-grid > .widget { display: block !important; overflow: visible !important') && css6.includes('#reportModal:not(.hidden)'));
    ok('v7 stale pre-shell directions removed from empty states (no "top right" / "Scanner above" / "below")',
      !html6.includes('Trade panel (top right)') && !html6.includes('Scanner above') && !html6.includes('Utility Board ↓'));
    // #46 data: hold one position and the matrix must contain its diagonal
    const corrBuy = await j('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'buy', amountUsd: 50 }) });
    if (corrBuy.status === 200) {
      const ana7 = await j('/api/analytics');
      const corr = ana7.body.correlation || {};
      ok('v7 #46 /api/analytics correlation matrix present with unit diagonal for a held symbol',
        !!corr.SHIB && Math.abs(corr.SHIB.SHIB - 1) < 1e-9, `(${Object.keys(corr).join(', ') || 'empty'})`);
      await j('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'sell', qty: 'all' }) });
    } else warn('v7 correlation diagonal check skipped (no live quote for the test buy)');

    /* ================= v8 Gizmo operator dashboard =================
       The smoke server runs with NHR_GIZMO_LOG_PATH pointed at the temp
       dir, so the POST round-trip below exercises the real append path
       without ever touching the committed seed log. */
    const gz = await j('/api/gizmo');
    ok('v8 /api/gizmo returns the mandate ($1,000 start, Jan 30 2027 target, paperOnly)',
      gz.status === 200 && gz.body.paperOnly === true && gz.body.mandate?.startEquity === 1000 && gz.body.mandate?.targetDate === '2027-01-30' && typeof gz.body.mandate?.msRemaining === 'number',
      gz.status === 200 ? `(${gz.body.mandate?.daysRemaining} days remaining)` : JSON.stringify(gz.body).slice(0, 150));
    ok('v8 /api/gizmo carries the seeded decision log (mandate + shortlist + MON scout)',
      Array.isArray(gz.body.log) && gz.body.log.some(e => e.kind === 'mandate') && gz.body.log.some(e => e.kind === 'shortlist') && gz.body.log.some(e => e.kind === 'trade' && e.symbol === 'MON'),
      `(${gz.body.log?.length || 0} entries)`);
    ok('v8 /api/gizmo book block is the live book (equity/cash numbers, curve array, positions array)',
      typeof gz.body.book?.equity === 'number' && typeof gz.body.book?.cash === 'number' && Array.isArray(gz.body.curve) && Array.isArray(gz.body.positions) && Array.isArray(gz.body.workingOrders));
    ok('v8 /api/gizmo shows the operator rules + watch list shape',
      Array.isArray(gz.body.rules) && gz.body.rules.length >= 5 && Array.isArray(gz.body.watching),
      `(${gz.body.rules?.length || 0} rules, ${gz.body.watching?.length || 0} watched)`);
    const gzPost = await j('/api/gizmo/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'note', title: 'smoke probe entry', body: 'Written by the smoke test against a temp log path.' }) });
    ok('v8 POST /api/gizmo/log appends an entry', gzPost.status === 200 && gzPost.body.ok === true && gzPost.body.entry?.title === 'smoke probe entry');
    const gz2 = await j('/api/gizmo');
    ok('v8 GET /api/gizmo reflects the appended entry (and the log stays newest-first)',
      gz2.body.log?.some(e => e.title === 'smoke probe entry') && gz2.body.log.length === gz.body.log.length + 1
        && gz2.body.log.every((e, i, a) => i === 0 || a[i - 1].ts >= e.ts));
    const gzBad = await j('/api/gizmo/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '', body: '' }) });
    ok('v8 POST /api/gizmo/log rejects an empty entry with 400', gzBad.status === 400);
    const gzJs8 = fs.readFileSync(path.join(pubDir, 'gizmo.js'), 'utf8');
    const gzCss8 = fs.readFileSync(path.join(pubDir, 'gizmo.css'), 'utf8');
    ok('v8 GIZMO button lives in the persistent top bar (with live status dot)',
      html6.includes('id="gizmoBtn"') && html6.includes('id="gizmoDot"') && html6.indexOf('id="gizmoBtn"') < html6.indexOf('id="alertsBtn"'));
    ok('v8 Gizmo is its own shell section (side-menu entry + view, page still never scrolls)',
      html6.includes('data-section="gizmo"') && html6.includes('data-view="gizmo"') && html6.includes('id="view-gizmo"'));
    ok('v8 dashboard panels all present (hero/curve, positions+orders, watching+rules, decision log)',
      ['wGizmo', 'gzEquity', 'gzCountdown', 'gzCurve', 'gzPnl', 'gzCash', 'gzDeployed', 'wGizmoPositions', 'gzPositions', 'gzOrders', 'wGizmoWatch', 'gzWatching', 'gzRules', 'wGizmoLog', 'gzLog'].every(id => html6.includes(`id="${id}"`)));
    ok('v8 gizmo assets are wired (css + js served, js reads /api/gizmo, palette can jump there)',
      html6.includes('href="gizmo.css"') && html6.includes('src="gizmo.js"') && gzJs8.includes("api('/api/gizmo')") && proJs6.includes("['Gizmo — operator dashboard', 'wGizmo']") && gzCss8.includes('.gizmo-btn') && gzCss8.includes('.gz-dot'));

    /* ---------------- v10: dynamic any-ticker stocks ----------------
     * Jeff asked to watch CLRB (Cellectar Biosciences) and the app said
     * "Unknown symbol". Any US-listed stock must now resolve dynamically
     * against Yahoo — quote, report, watchlist, picks, orders — while the
     * curated universe (agent + graded board) stays exactly as it was. */
    const uniBefore10 = await j('/api/universe');
    const qClrb = await j('/api/quote/CLRB');
    if (qClrb.status === 200 && qClrb.body.price > 0) {
      ok('v10 CLRB resolves dynamically (real Yahoo price + name)', /Cellectar/.test(qClrb.body.name || '') && qClrb.body.type === 'stock',
        `(${qClrb.body.name} @ ${qClrb.body.price})`);
      ok('v10 CLRB quote is flagged dynamic (not in researched universe)', qClrb.body.dynamic === true);
      const repClrb = await j('/api/report/CLRB');
      ok('v10 /api/report/CLRB returns 200 with the dynamic flag', repClrb.status === 200 && repClrb.body.dynamic === true && repClrb.body.inUniverse === false,
        `(status=${repClrb.status})`);
      ok('v10 CLRB report carries the adapted live-data rubric grade', !!repClrb.body.grade && repClrb.body.grade.partial === true && String(repClrb.body.grade.rubricBasis).includes('LIVE DATA ONLY'),
        repClrb.body.grade ? `(grade ${repClrb.body.grade.letter} ${repClrb.body.grade.score}/100, business=${repClrb.body.grade.breakdown.business}, risk=${repClrb.body.grade.breakdown.risk})` : '(no grade)');
      ok('v10 CLRB report is honest about missing research (note, no invented prose)',
        typeof repClrb.body.researchNote === 'string' && repClrb.body.researchNote.includes('Not in the researched universe') && repClrb.body.research === null);
      const histClrb = await j('/api/history/CLRB?days=90');
      ok('v10 CLRB history works (chart path) and is flagged dynamic', histClrb.status === 200 && Array.isArray(histClrb.body.prices) && histClrb.body.prices.length > 0 && histClrb.body.dynamic === true,
        `(${histClrb.body.prices?.length || 0} points)`);
      const pickClrb = await j('/api/picks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'CLRB', note: 'v10 smoke' }) });
      ok('v10 CLRB can be added as a Jeff pick, priced live', pickClrb.status === 200 && pickClrb.body.pick?.entryPrice > 0 && pickClrb.body.pick?.dynamic === true,
        pickClrb.body.pick ? `(entry ${pickClrb.body.pick.entryPrice})` : JSON.stringify(pickClrb.body).slice(0, 120));
      if (pickClrb.body.pick?.id) await j(`/api/picks/${pickClrb.body.pick.id}`, { method: 'DELETE' });
      const wlNew10 = await j('/api/watchlists', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'v10 dynamic smoke' }) });
      const wlId10 = wlNew10.body.watchlist?.id;
      const wlAdd10 = await j(`/api/watchlists/${wlId10}/items`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'CLRB' }) });
      ok('v10 CLRB can be added to a watchlist', wlAdd10.status === 200 && wlAdd10.body.symbol === 'CLRB' && wlAdd10.body.dynamic === true, JSON.stringify(wlAdd10.body).slice(0, 120));
      const wlView10 = await j(`/api/watchlists/${wlId10}`);
      const wlRow10 = (wlView10.body.rows || []).find(r => r.symbol === 'CLRB');
      ok('v10 watchlist view prices CLRB and flags it dynamic', !!wlRow10 && wlRow10.price > 0 && wlRow10.dynamic === true,
        wlRow10 ? `(${wlRow10.name} @ ${wlRow10.price})` : '(row missing)');
      if (wlId10) await j(`/api/watchlists/${wlId10}`, { method: 'DELETE' });
      const ordClrb = await j('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'CLRB', side: 'buy', type: 'limit', qty: 1, limitPrice: 0.01 }) });
      ok('v10 operator order path resolves CLRB (far-below-market limit places, no fill)', ordClrb.status === 200 && !!ordClrb.body.order?.id, JSON.stringify(ordClrb.body).slice(0, 120));
      if (ordClrb.body.order?.id) await j(`/api/orders/${ordClrb.body.order.id}/cancel`, { method: 'POST' });
      const uniAfter10 = await j('/api/universe');
      ok('v10 LEAK TEST: dynamic registration leaves the curated universe (agent + board sets) unchanged',
        uniAfter10.body.assets.length === uniBefore10.body.assets.length && !uniAfter10.body.assets.some(a => a.symbol === 'CLRB'),
        `(${uniBefore10.body.assets.length} assets before, ${uniAfter10.body.assets.length} after)`);
    } else {
      warn('v10 dynamic CLRB checks skipped (Yahoo unreachable from here?)', `status=${qClrb.status} ${qClrb.body.error || ''}`);
    }
    const qBad10 = await j('/api/quote/ZZZZZ9');
    ok('v10 invalid symbol ZZZZZ9 still errors honestly', qBad10.status >= 400 && String(qBad10.body.error || '').includes('Unknown symbol'), `(status=${qBad10.status})`);
    const repBad10 = await j('/api/report/ZZZZZ9');
    ok('v10 invalid symbol ZZZZZ9 report 404s honestly', repBad10.status === 404, `(status=${repBad10.status})`);
    const qDirty10 = await j('/api/quote/' + encodeURIComponent('CLRB;DROP'));
    ok('v10 symbol input is sanitised (injection-shaped input rejected)', qDirty10.status >= 400, `(status=${qDirty10.status})`);

    /* ================= v11 mobile makeover =================
       Jeff on his phone: "The UI needs a mobile make over." The whole mobile
       layout lives in ONE new stylesheet (mobile.css) behind a ≤768px media
       query; the desktop stylesheets must carry NO mobile rules, and the
       bottom tab bar must render nowhere outside that query. The harness
       has no browser, so these are markup/CSS/JS-source checks plus served-
       asset fetches — the real-device look remains Jeff's gate. */
    const mobileCss = fs.readFileSync(path.join(pubDir, 'mobile.css'), 'utf8');
    const desktopCss = ['style.css', 'pro.css', 'shell.css', 'gizmo.css']
      .map(f => fs.readFileSync(path.join(pubDir, f), 'utf8')).join('\n');
    const mediaAt = mobileCss.indexOf('@media (max-width: 768px)');
    const mediaBlock = mediaAt >= 0 ? mobileCss.slice(mediaAt) : '';
    ok('v11 mobile.css is linked AFTER the desktop stylesheets (so its gated rules win ties)',
      html6.includes('href="mobile.css"') && html6.indexOf('href="mobile.css"') > html6.indexOf('href="gizmo.css"'));
    ok('v11 bottom tab bar markup: bar + all six sections (gizmo + the five)',
      html6.includes('id="mobileBar"') && ['gizmo', 'trade', 'research', 'watch', 'markets', 'account']
        .every(sec => new RegExp(`class="mb-item[^"]*" data-section="${sec}"`).test(html6)));
    ok('v11 bottom bar is display:none outside the media query (desktop never renders it)',
      mediaAt > 0 && /\.mobilebar\s*\{\s*display:\s*none/.test(mobileCss.slice(0, mediaAt)));
    ok('v11 phone breakpoint present with bottom-bar nav + side menu retired inside it',
      mediaAt >= 0 && /\.mobilebar\s*\{[^}]*display:\s*flex/.test(mediaBlock) && /\.sidemenu\s*\{\s*display:\s*none/.test(mediaBlock));
    ok('v11 mobile shell keeps the no-page-scroll discipline (100dvh + one internal tab scroll)',
      mediaBlock.includes('100dvh') && /\.tab-grid\s*\{[^}]*overflow-y:\s*auto/.test(mediaBlock));
    ok('v11 touch targets ≥44px inside the breakpoint (tab buttons, buttons, amount chips, buy/sell)',
      (mediaBlock.match(/min-height:\s*44px/g) || []).length >= 8 && /\.amt-chips button\s*\{[^}]*min-height:\s*44px/.test(mediaBlock)
        && /\.trade-btns \.btn\s*\{[^}]*min-height:\s*52px/.test(mediaBlock));
    ok('v11 tables reflow to label:value cards (data-label ::before; header kept as labels, corr matrix excluded)',
      mediaBlock.includes('content: attr(data-label)') && mediaBlock.includes(':not(.corr-table)') && mediaBlock.includes('.corr-wrap'));
    ok('v11 chart is touch-driven under the breakpoint (touch-action none on the canvas)',
      /#mainChart\s*\{[^}]*touch-action:\s*none/.test(mediaBlock));
    ok('v11 operator view gets the priority phone treatment (36px equity hero, single-column grid, unbounded scrolls)',
      /\.gz-equity\s*\{[^}]*font-size:\s*36px/.test(mediaBlock) && /\.gz-grid\s*\{[^}]*grid-template-columns:\s*1fr/.test(mediaBlock));
    ok('v11 desktop stylesheets carry NO mobile rules (desktop layout untouched by construction)',
      !desktopCss.includes('mobilebar') && !desktopCss.includes('max-width: 768px') && !desktopCss.includes('mb-item'));
    ok('v11 shell.js wires the bottom bar + the generic table labeller (MutationObserver re-run)',
      shellJs6.includes("querySelectorAll('.mb-item')") && shellJs6.includes('labelTables') && shellJs6.includes('MutationObserver') && shellJs6.includes('dataset.label'));
    ok('v11 chart crosshair runs on pointer events (mouse + touch, one handler)',
      proJs6.includes("addEventListener('pointermove'") && proJs6.includes("addEventListener('pointerdown'") && !proJs6.includes("addEventListener('mousemove'"));
    ok('v11 correlation matrix keeps its own internally-scrolling wrap (corr-wrap)',
      proJs6.includes('table-wrap corr-wrap'));
    const mobileServed = await fetch(BASE + '/mobile.css');
    const mobileServedText = await mobileServed.text();
    ok('v11 /mobile.css is served with the phone media query', mobileServed.status === 200 && mobileServedText.includes('@media (max-width: 768px)'));
    const rootServed = await (await fetch(BASE + '/')).text();
    ok('v11 served / HTML carries the bottom tab bar', rootServed.includes('id="mobileBar"'));

    const alerts = await j('/api/alerts');
    ok('alerts endpoint works', Array.isArray(alerts.body.alerts));

    const settings = await j('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ buyMinScore: 60 }) });
    ok('settings update persists', settings.body.buyMinScore === 60);

    const reset = await j('/api/portfolio/reset', { method: 'POST' });
    ok('account reset restores $1,000 fresh', reset.body.portfolio.cash === 1000 && reset.body.portfolio.positions.length === 0);
  } catch (e) {
    failed++;
    console.log('  ✗ fatal:', e.message);
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    try { fs.rmSync(path.dirname(tmpDb), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(`\nSmoke: ${passed} passed, ${failed} failed, ${warned} warnings`);
  process.exit(failed ? 1 : 0);
})();
