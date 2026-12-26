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
    env: { ...process.env, PORT: String(PORT), NHR_DB_PATH: tmpDb, AGENT_AUTOTRADE: 'false', SCAN_INTERVAL_MIN: '60' },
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

    const status = await j('/api/status');
    ok('/api/status has market + settings', !!status.body.market && !!status.body.settings);
    ok('paper starting cash is 10000 by default', status.body.settings.startingCash === 10000);

    const uni = await j('/api/universe');
    ok('/api/universe lists Robinhood assets', uni.body.assets.length >= 50, `(${uni.body.assets.length} assets)`);
    ok('universe includes SHIB + PEPE + BONK', ['SHIB', 'PEPE', 'BONK'].every(s => uni.body.assets.some(a => a.symbol === s)));

    const pf0 = await j('/api/portfolio');
    ok('portfolio starts at starting cash', pf0.body.cash === 10000 && pf0.body.equity === 10000, `(equity=${pf0.body.equity})`);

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
      ok('position appears + cash reduced', pf1.body.positions.length === 1 && pf1.body.cash === 9750);
      const sell = await j('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SHIB', side: 'sell', qty: 'all' }) });
      ok('paper sell-all closes position', sell.status === 200);
      const trades = await j('/api/trades');
      ok('trade log records both trades with rationale', trades.body.trades.length === 2 && trades.body.trades.every(t => t.rationale));
    } else {
      warn('paper trade round-trip skipped (no live quote)');
    }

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

    const alerts = await j('/api/alerts');
    ok('alerts endpoint works', Array.isArray(alerts.body.alerts));

    const settings = await j('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ buyMinScore: 60 }) });
    ok('settings update persists', settings.body.buyMinScore === 60);

    const reset = await j('/api/portfolio/reset', { method: 'POST' });
    ok('account reset restores cash', reset.body.portfolio.cash === 10000 && reset.body.portfolio.positions.length === 0);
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
