'use strict';
/* Nexus Hood Rally frontend — all data comes from the backend APIs. No hardcoded prices. */
const $ = (id) => document.getElementById(id);
const state = {
  selected: null,        // { symbol, name, type }
  days: 30,
  candleMode: false,
  scan: null,
  scanSort: { key: 'score', dir: -1 },
  quotes: new Map(),     // symbol -> quote row (watchlist)
  settings: null,
};

const fmtPrice = (p) => {
  if (p == null || isNaN(p)) return '—';
  if (p !== 0 && Math.abs(p) < 0.01) return '$' + p.toFixed(6);
  if (Math.abs(p) < 1) return '$' + p.toFixed(4);
  return '$' + p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const fmtUsd = (v) => v == null ? '—' : (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtPct = (v) => v == null || isNaN(v) ? '—' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
const pctClass = (v) => v == null ? '' : v >= 0 ? 'pos' : 'neg';
const fmtQty = (q) => q >= 1000 ? Math.floor(q).toLocaleString('en-US') : Number(q.toFixed(4)).toString();
const fmtTime = (ts) => new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* ---------------- Widget linking (Legend-style) ---------------- */
function selectAsset(asset, opts = {}) {
  state.selected = asset;
  document.querySelectorAll('[data-sym]').forEach(el => el.classList.toggle('selected', el.dataset.sym === asset.symbol));
  $('snapSymbol').textContent = asset.symbol;
  $('snapName').textContent = `${asset.name} · ${asset.type === 'crypto' ? 'Crypto · Robinhood Crypto' : 'Stock · Robinhood'}`;
  $('tradeMsg').textContent = '';
  // v5: the sticky focus chip always names the one linked symbol
  if ($('focusSym')) $('focusSym').textContent = asset.symbol;
  if ($('focusTag')) $('focusTag').textContent = `● FOCUS: ${asset.symbol}`;
  loadChart();
  loadSnapshot(asset);
  // v6: selecting an asset only re-links the focus (chip, chart, trade panel,
  // research) — it never moves the user. Navigation is the side menu + tabs.
}

/* ---------------- v5: task nav + one-click row actions ---------------- */
function scrollToWidget(id) {
  // v6: "go to a widget" = switch the shell to its section + tab in place
  // (shell.js implements nhrGoto; this fallback only flashes in place).
  if (window.nhrGoto) { window.nhrGoto(id); return; }
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}
let toastTimer = null;
function toast(msg) {
  const t = $('toast'); if (!t) return;
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 2800);
}
/* Jump to the Trade panel with this asset linked and the amount box focused —
   placing a paper order becomes: one click here, type amount, hit Buy. */
function focusTrade(asset) {
  if (asset) selectAsset(asset);
  scrollToWidget('wTrade');
  setTimeout(() => { $('tradeAmount').focus(); $('tradeAmount').select(); }, 400);
}
/* Pre-fill the Alert Centre rule form with this symbol — one click instead of
   scrolling down, finding the form and typing the symbol by hand. */
function quickAlert(asset) {
  if (!asset) return;
  selectAsset(asset);
  scrollToWidget('wAlertCentre');
  setTimeout(() => {
    if ($('ruleSymbol')) $('ruleSymbol').value = asset.symbol;
    if ($('ruleKind') && [...$('ruleKind').options].some(o => o.value === 'price_above' || o.text === 'price_above')) $('ruleKind').value = 'price_above';
    if ($('ruleValue')) $('ruleValue').focus();
    toast(`🔔 Alert form pre-filled for ${asset.symbol} — set the level and hit “Add rule”.`);
  }, 400);
}
/* Add to the current watchlist (or the first one) without leaving the row. */
async function quickWatch(asset) {
  if (!asset) return;
  try {
    let id = window.P?.wlId;
    if (!id) { const { watchlists } = await api('/api/watchlists'); id = watchlists[0]?.id; }
    if (!id) { toast('No watchlist exists yet — create one in the Watchlists widget first.'); scrollToWidget('wWatchPro'); return; }
    await api(`/api/watchlists/${id}/items`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: asset.symbol }) });
    toast(`👁 ${asset.symbol} added to your watchlist.`);
    if (typeof renderWatchlists === 'function') renderWatchlists();
  } catch (e) { toast('Watchlist add failed: ' + e.message); }
}
const ACT_BTNS = (sym) => `<span class="row-actions"><button class="act-btn" data-act="trade" data-sym="${sym}">Trade</button><button class="act-btn" data-act="report" data-sym="${sym}">Report</button><button class="act-btn" data-act="alert" data-sym="${sym}">Alert</button><button class="act-btn" data-act="watch" data-sym="${sym}">+ Watch</button></span>`;
/* Attach the row action buttons inside a container. findAsset(symbol) must
   return the row's data object ({symbol, name, type}). */
function wireRowActions(scope, findAsset) {
  scope.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const a = findAsset(b.dataset.sym);
    if (!a) return;
    const asset = { symbol: a.symbol, name: a.name, type: a.type || a.asset_type || 'crypto' };
    if (b.dataset.act === 'trade') focusTrade(asset);
    else if (b.dataset.act === 'report') openReport(asset);
    else if (b.dataset.act === 'alert') quickAlert(asset);
    else if (b.dataset.act === 'watch') quickWatch(asset);
  }));
}

async function loadSnapshot(asset) {
  try {
    const q = await api(`/api/quote/${asset.symbol}`);
    if ($('snapDynTag')) $('snapDynTag').classList.toggle('hidden', !q.dynamic);
    $('snapPrice').textContent = fmtPrice(q.price);
    if ($('focusPrice')) $('focusPrice').textContent = `${fmtPrice(q.price)} · ${q.source || ''}`;
    $('snap24').textContent = fmtPct(q.pct24h); $('snap24').className = pctClass(q.pct24h);
    $('snap7').textContent = fmtPct(q.pct7d); $('snap7').className = pctClass(q.pct7d);
    $('snap30').textContent = fmtPct(q.pct30d); $('snap30').className = pctClass(q.pct30d);
  } catch { $('snapPrice').textContent = 'feed unavailable'; if ($('snapDynTag')) $('snapDynTag').classList.add('hidden'); }
  const row = state.scan?.results?.find(r => r.symbol === asset.symbol);
  $('snapScore').textContent = row ? row.score + '/100' : '—';
}

/* ---------------- Chart ---------------- */
async function loadChart() {
  if (!state.selected) return;
  const { symbol, name } = state.selected;
  $('chartTitle').textContent = `${symbol} — ${name}`;
  try {
    const h = await api(`/api/history/${symbol}?days=${state.days}`);
    const prices = h.prices || [];
    if (!prices.length) { $('chartFoot').textContent = 'No history returned by the feed.'; return; }
    const first = prices[0].price, last = prices[prices.length - 1].price;
    const chg = ((last - first) / first) * 100;
    $('chartPrice').textContent = fmtPrice(last);
    const cc = $('chartChange'); cc.textContent = fmtPct(chg) + ` (${state.days === 1 ? '24H' : state.days + 'D'})`; cc.className = pctClass(chg);
    $('chartSource').textContent = `· source: ${h.source} · as of ${new Date(prices[prices.length - 1].t).toLocaleString()}`;
    $('chartFoot').textContent = state.candleMode && h.candles?.length ? 'Candlesticks + SMA(10) overlay.' : 'Line + SMA(10) overlay. Toggle 🕯️ for candles where the feed provides OHLC.';
    drawChart(h);
  } catch (e) {
    $('chartFoot').textContent = `Chart feed error: ${e.message} — data marked STALE, nothing is fabricated.`;
  }
}

function drawChart(h) {
  const canvas = $('mainChart');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = 260;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  const useCandles = state.candleMode && h.candles && h.candles.length > 1;
  const series = useCandles ? h.candles.map(c => c.close) : h.prices.map(p => p.price);
  const times = useCandles ? h.candles.map(c => c.t) : h.prices.map(p => p.t);
  let min = Math.min(...series), max = Math.max(...series);
  if (useCandles) { min = Math.min(min, ...h.candles.map(c => c.low)); max = Math.max(max, ...h.candles.map(c => c.high)); }
  const pad = (max - min) * 0.08 || max * 0.02 || 1; min -= pad; max += pad;
  const X = (i) => (i / (series.length - 1)) * (W - 8) + 4;
  const Y = (v) => H - 18 - ((v - min) / (max - min)) * (H - 36);
  // gridlines + labels
  ctx.strokeStyle = '#262b33'; ctx.fillStyle = '#9aa0a6'; ctx.font = '10px sans-serif'; ctx.lineWidth = 1;
  for (let g = 0; g <= 3; g++) {
    const v = min + (max - min) * g / 3, y = Y(v);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    ctx.fillText(fmtPrice(v), 4, y - 3);
  }
  const up = series[series.length - 1] >= series[0];
  const lineColor = up ? '#00c805' : '#ff5000';
  if (useCandles) {
    const bw = Math.max(1, (W / h.candles.length) * 0.65);
    h.candles.forEach((c, i) => {
      const x = X(i), col = c.close >= c.open ? '#00c805' : '#ff5000';
      ctx.strokeStyle = col; ctx.fillStyle = col;
      ctx.beginPath(); ctx.moveTo(x, Y(c.high)); ctx.lineTo(x, Y(c.low)); ctx.stroke();
      const y1 = Y(Math.max(c.open, c.close)), y2 = Y(Math.min(c.open, c.close));
      ctx.fillRect(x - bw / 2, y1, bw, Math.max(1, y2 - y1));
    });
  } else {
    // area fill + line
    ctx.beginPath();
    series.forEach((v, i) => i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v)));
    ctx.strokeStyle = lineColor; ctx.lineWidth = 2; ctx.stroke();
    ctx.lineTo(X(series.length - 1), H - 14); ctx.lineTo(X(0), H - 14); ctx.closePath();
    ctx.fillStyle = up ? 'rgba(0,200,5,0.12)' : 'rgba(255,80,0,0.12)'; ctx.fill();
  }
  // SMA overlay
  if (h.sma && !useCandles) {
    ctx.beginPath(); let started = false;
    h.sma.forEach((s, i) => { if (s.value == null) return; const x = X(i), y = Y(s.value); started ? ctx.lineTo(x, y) : ctx.moveTo(x, y); started = true; });
    ctx.strokeStyle = '#f5c518'; ctx.lineWidth = 1.2; ctx.setLineDash([5, 4]); ctx.stroke(); ctx.setLineDash([]);
  }
  // time labels
  ctx.fillStyle = '#9aa0a6';
  if (times.length) {
    ctx.fillText(new Date(times[0]).toLocaleDateString(), 4, H - 4);
    const end = new Date(times[times.length - 1]).toLocaleDateString();
    ctx.fillText(end, W - ctx.measureText(end).width - 4, H - 4);
  }
}

/* ---------------- Scanner ---------------- */
function renderScanner() {
  const scan = state.scan;
  const tbody = $('scanTable').querySelector('tbody');
  if (!scan || !scan.results) { $('scanEmpty').classList.remove('hidden'); return; }
  $('scanMeta').textContent = `last scan ${fmtTime(scan.ts)} · ${scan.results.length} climbers under ${fmtPrice(scan.maxPrice)}${scan.stale ? ' · STALE' : ''}${scan.errors?.length ? ` · feed issues: ${scan.errors.slice(0, 2).join('; ')}` : ''}`;
  const rows = [...scan.results];
  const { key, dir } = state.scanSort;
  rows.sort((a, b) => ((a[key] ?? -Infinity) - (b[key] ?? -Infinity)) * dir || String(a[key]).localeCompare(String(b[key])) * dir);
  $('scanEmpty').classList.toggle('hidden', rows.length > 0);
  tbody.innerHTML = rows.map(r => `
    <tr data-sym="${r.symbol}" class="${state.selected?.symbol === r.symbol ? 'selected' : ''}">
      <td><span class="sym">${r.symbol}</span><br><span class="w-sub">${esc(r.name)} · ${r.type}</span></td>
      <td>${fmtPrice(r.price)}</td>
      <td class="${pctClass(r.pct24h)}">${fmtPct(r.pct24h)}</td>
      <td class="${pctClass(r.pct7d)}">${fmtPct(r.pct7d)}</td>
      <td class="${pctClass(r.pct30d)}">${fmtPct(r.pct30d)}</td>
      <td><span class="score-chip ${r.score >= 70 ? 'score-hot' : r.score >= 50 ? 'score-warm' : ''}">${r.score}</span></td>
      <td>${ACT_BTNS(r.symbol)}</td>
      <td class="why">${esc(r.rationale)}</td>
    </tr>`).join('');
  tbody.querySelectorAll('tr').forEach(tr => tr.addEventListener('click', () => {
    const r = rows.find(x => x.symbol === tr.dataset.sym);
    openReport({ symbol: r.symbol, name: r.name, type: r.type });
  }));
  wireRowActions(tbody, (sym) => rows.find(x => x.symbol === sym));
}

async function loadScanner(refresh = false) {
  try {
    state.scan = await api('/api/scanner' + (refresh ? '?refresh=1' : ''));
    renderScanner(); renderSuggestions();
  } catch (e) { $('scanMeta').textContent = 'scanner error: ' + e.message; }
}

/* ---------------- Suggestions ---------------- */
function renderSuggestions() {
  const list = state.scan?.suggestions || [];
  $('suggestEmpty').classList.toggle('hidden', list.length > 0);
  $('suggestList').innerHTML = list.map(s => `
    <div class="suggest-card" data-sym="${s.symbol}">
      <div class="sc-top"><span>${s.symbol} · ${fmtPrice(s.price)}</span><span class="score-chip ${s.score >= 70 ? 'score-hot' : s.score >= 50 ? 'score-warm' : ''}">${s.score}</span></div>
      <div class="sc-why">${esc(s.rationale)}</div>
      <div class="sc-status ${s.bought ? 'bought' : ''}">${s.bought ? '✓ Agent holds this position' : '○ ' + esc(s.whyNot || 'Suggestion only')}</div>
      <div class="pc-actions">${ACT_BTNS(s.symbol)}</div>
    </div>`).join('');
  $('suggestList').querySelectorAll('.suggest-card').forEach(card => card.addEventListener('click', () => {
    const s = list.find(x => x.symbol === card.dataset.sym);
    openReport({ symbol: s.symbol, name: s.name, type: s.type });
  }));
  wireRowActions($('suggestList'), (sym) => list.find(x => x.symbol === sym));
}

/* ---------------- Portfolio / positions / trades ---------------- */
async function loadPortfolio() {
  try {
    const pf = await api('/api/portfolio');
    $('topBalance').textContent = fmtUsd(pf.equity);
    if ($('topCashLine')) $('topCashLine').textContent = `Cash ${fmtUsd(pf.cash)} · P/L ${fmtUsd(pf.unrealizedPnlUsd)} · ${pf.positions.length} open`;
    if ($('sideEquity')) $('sideEquity').textContent = fmtUsd(pf.equity);
    if ($('sideAcctSub')) $('sideAcctSub').textContent = `Cash ${fmtUsd(pf.cash)} · P/L ${fmtUsd(pf.unrealizedPnlUsd)} · ${pf.positions.length} open`;
    $('equityValue').textContent = fmtUsd(pf.equity);
    const d = $('equityDelta');
    d.textContent = `${fmtPct(pf.totalReturnPct)} all-time on paper (started ${fmtUsd(pf.startingCash)})`;
    d.className = 'equity-delta ' + pctClass(pf.totalReturnPct);
    $('acctCash').textContent = fmtUsd(pf.cash);
    $('acctPosVal').textContent = fmtUsd(pf.positionsValue);
    const u = $('acctUnreal'); u.textContent = fmtUsd(pf.unrealizedPnlUsd); u.className = pctClass(pf.unrealizedPnlUsd);
    $('acctPosCount').textContent = pf.positions.length;
    $('acctAsOf').textContent = 'as of ' + fmtTime(pf.asOf) + (pf.priceErrors.length ? ` · STALE prices: ${pf.priceErrors.join(', ')}` : '');
    $('posMeta').textContent = pf.positions.length ? 'marked to live feed prices' : '';
    $('posEmpty').classList.toggle('hidden', pf.positions.length > 0);
    $('posTable').querySelector('tbody').innerHTML = pf.positions.map(p => `
      <tr data-sym="${p.symbol}" class="${state.selected?.symbol === p.symbol ? 'selected' : ''}">
        <td><span class="sym">${p.symbol}</span>${p.stale ? ' <span class="stale-tag">STALE</span>' : ''}<br><span class="w-sub">${esc(p.name)}</span></td>
        <td>${fmtQty(p.qty)}</td><td>${fmtPrice(p.avgCost)}</td><td>${fmtPrice(p.currentPrice)}</td>
        <td>${fmtUsd(p.value)}</td><td class="${pctClass(p.pnlPct)}">${fmtPct(p.pnlPct)}</td>
        <td>${ACT_BTNS(p.symbol)}</td>
      </tr>`).join('');
    $('posTable').querySelectorAll('tbody tr').forEach(tr => tr.addEventListener('click', () => {
      const p = pf.positions.find(x => x.symbol === tr.dataset.sym);
      openReport({ symbol: p.symbol, name: p.name, type: p.type });
    }));
    wireRowActions($('posTable'), (sym) => pf.positions.find(x => x.symbol === sym));
  } catch (e) { $('equityValue').textContent = 'error: ' + e.message; }
}

async function loadTrades() {
  try {
    const { trades } = await api('/api/trades?limit=100');
    $('tradeEmpty').classList.toggle('hidden', trades.length > 0);
    $('tradeTable').querySelector('tbody').innerHTML = trades.map(t => `
      <tr data-sym="${t.symbol}">
        <td>${fmtTime(t.ts)}</td>
        <td class="${t.side === 'buy' ? 'pos' : 'neg'}"><b>${t.side.toUpperCase()}</b></td>
        <td><span class="sym">${t.symbol}</span></td><td>${fmtQty(t.qty)}</td>
        <td>${fmtPrice(t.price)}</td><td>${fmtUsd(t.total)}</td>
        <td>${t.source === 'agent' ? '🤖 Agent' : t.source === 'graded-pick' ? '🎓 Graded pick' : 'You'}</td>
        <td class="why">${esc(t.rationale || '')}</td>
      </tr>`).join('');
    $('tradeTable').querySelectorAll('tbody tr').forEach(tr => tr.addEventListener('click', () => {
      const t = trades.find(x => x.symbol === tr.dataset.sym);
      openReport({ symbol: t.symbol, name: t.name, type: t.asset_type });
    }));
  } catch { /* keep last render */ }
}

/* ---------------- Watchlist ---------------- */
let universeCache = [];
async function loadWatchlist() {
  try {
    if (!universeCache.length) universeCache = (await api('/api/universe')).assets;
    // Live prices: crypto from scanner feed data + individual quotes for stocks (throttled by backend cache)
    const scanPrices = new Map((state.scan?.results || []).map(r => [r.symbol, r]));
    const filter = $('watchFilter').value.trim().toUpperCase();
    const type = $('watchType').value;
    const rows = universeCache.filter(a =>
      (type === 'all' || a.type === type) && (!filter || a.symbol.includes(filter) || a.name.toUpperCase().includes(filter)));
    $('watchList').innerHTML = rows.map(a => {
      const q = state.quotes.get(a.symbol) || scanPrices.get(a.symbol);
      return `<div class="watch-row ${state.selected?.symbol === a.symbol ? 'selected' : ''}" data-sym="${a.symbol}">
        <div><div class="wr-sym">${a.symbol}</div><div class="wr-name">${esc(a.name)}</div></div>
        <div><div class="wr-price">${q ? fmtPrice(q.price) : '…'}</div><div class="wr-pct ${pctClass(q?.pct24h)}">${q ? fmtPct(q.pct24h) + ' 24h' : a.type}</div></div>
        <button class="act-btn" data-act="trade" data-sym="${a.symbol}" title="Link this asset and jump to the Trade panel">Trade</button>
      </div>`;
    }).join('') || '<div class="empty">No matches in the curated universe — clear the filter, switch the type to All, or press ⌘K to look up any US-listed stock by ticker.</div>';
    $('watchList').querySelectorAll('.watch-row').forEach(el => el.addEventListener('click', () => {
      const a = universeCache.find(x => x.symbol === el.dataset.sym);
      openReport({ symbol: a.symbol, name: a.name, type: a.type });
    }));
    wireRowActions($('watchList'), (sym) => universeCache.find(x => x.symbol === sym));
    // Lazily fetch quotes for visible crypto (one cached backend call covers all)
    const firstCrypto = rows.find(a => a.type === 'crypto');
    if (firstCrypto && !state.quotes.size) {
      try {
        const q = await api(`/api/quote/${firstCrypto.symbol}`); // warms backend markets cache path below
      } catch { /* ignore */ }
      // Batch-refresh crypto quotes via scanner-independent endpoint usage: quotes come from markets cache
      for (const a of universeCache.filter(x => x.type === 'crypto')) {
        // quotes are filled from the portfolio/scan refresh cycle; direct per-symbol fetch kept minimal
      }
    }
  } catch (e) { $('watchList').innerHTML = `<div class="empty">Watchlist error: ${esc(e.message)}</div>`; }
}

/* Refresh watchlist crypto prices using the scanner's underlying markets via quote calls for sub-$1 names first */
async function refreshWatchQuotes() {
  try {
    const cryptos = universeCache.filter(a => a.type === 'crypto');
    for (const c of cryptos.slice(0, 12)) {
      try { const q = await api(`/api/quote/${c.symbol}`); state.quotes.set(c.symbol, q); } catch { /* skip */ }
    }
    loadWatchlist();
  } catch { /* non-fatal */ }
}

/* ---------------- Picks ---------------- */
async function loadPicks() {
  try {
    const [{ picks }, sb] = await Promise.all([api('/api/picks'), api('/api/picks/scoreboard')]);
    $('scoreboard').innerHTML = `
      <div class="sb"><b>${sb.total}</b><span>Picks</span></div>
      <div class="sb"><b>${sb.winRatePct == null ? '—' : sb.winRatePct.toFixed(0) + '%'}</b><span>Win rate</span></div>
      <div class="sb"><b class="${pctClass(sb.avgReturnPct)}">${fmtPct(sb.avgReturnPct)}</b><span>Avg return</span></div>
      <div class="sb"><b>${sb.wins}W / ${sb.losses}L</b><span>Record</span></div>
      ${sb.best ? `<div class="sb"><b class="pos">${sb.best.symbol} ${fmtPct(sb.best.pnlPct)}</b><span>Best pick</span></div>` : ''}
      ${sb.worst ? `<div class="sb"><b class="neg">${sb.worst.symbol} ${fmtPct(sb.worst.pnlPct)}</b><span>Worst pick</span></div>` : ''}`;
    $('pickEmpty').classList.toggle('hidden', picks.length > 0);
    $('pickTable').querySelector('tbody').innerHTML = picks.map(p => `
      <tr data-sym="${p.symbol}" class="${state.selected?.symbol === p.symbol ? 'selected' : ''}">
        <td><span class="sym">${p.symbol}</span>${p.dynamic ? ' <span class="dyn-tag">NOT IN RESEARCHED UNIVERSE</span>' : ''}<br><span class="w-sub">${fmtTime(p.entryTs)}${p.note ? ' · ' + esc(p.note) : ''}</span></td>
        <td>${fmtPrice(p.entryPrice)}</td><td>${fmtPrice(p.currentPrice)}${p.stale ? ' <span class="stale-tag">STALE</span>' : ''}</td>
        <td class="${pctClass(p.pnlPct)}"><b>${fmtPct(p.pnlPct)}</b></td>
        <td class="pos">${fmtPct(p.bestPct)}</td><td class="neg">${fmtPct(p.worstPct)}</td>
        <td class="${p.verdict === 'Good call' ? 'verdict-good' : p.verdict === 'Bad call' ? 'verdict-bad' : 'verdict-early'}">${p.verdict}</td>
        <td><span class="row-actions"><button class="act-btn" data-act="trade" data-sym="${p.symbol}">Trade</button><button class="act-btn" data-act="alert" data-sym="${p.symbol}">Alert</button></span> <button class="del-btn" data-del="${p.id}" title="Remove pick">✕</button></td>
      </tr>`).join('');
    $('pickTable').querySelectorAll('tbody tr').forEach(tr => tr.addEventListener('click', (e) => {
      if (e.target.dataset.del) return;
      const p = picks.find(x => x.symbol === tr.dataset.sym);
      openReport({ symbol: p.symbol, name: p.name, type: p.type });
    }));
    wireRowActions($('pickTable'), (sym) => picks.find(x => x.symbol === sym));
    $('pickTable').querySelectorAll('[data-del]').forEach(btn => btn.addEventListener('click', async () => {
      await api(`/api/picks/${btn.dataset.del}`, { method: 'DELETE' });
      loadPicks();
    }));
  } catch { /* keep last render */ }
}

/* ---------------- Alerts & status ---------------- */
async function loadAlerts() {
  try {
    const { alerts, unread } = await api('/api/alerts?limit=50');
    $('alertBadge').textContent = unread;
    $('alertBadge').classList.toggle('hidden', unread === 0);
    $('alertEmpty').classList.toggle('hidden', alerts.length > 0);
    $('alertList').innerHTML = alerts.map(a => `
      <div class="alert-row ${a.kind} ${a.is_read ? '' : 'unread'}" data-id="${a.id}">
        <div>${esc(a.message)}</div><div class="a-time">${fmtTime(a.ts)} · ${esc(a.kind)}</div>
      </div>`).join('');
    $('alertList').querySelectorAll('.alert-row').forEach(el => el.addEventListener('click', async () => {
      await api(`/api/alerts/${el.dataset.id}/read`, { method: 'POST' });
      loadAlerts();
    }));
  } catch { /* non-fatal */ }
}

async function loadStatus() {
  try {
    const s = await api('/api/status');
    state.settings = s.settings;
    const pill = $('marketPill');
    pill.textContent = s.market.label;
    pill.className = 'pill ' + (s.market.stocksOpen ? 'pill-open' : 'pill-closed');
    const f = $('feedPill');
    const cg = s.feeds.coingecko, yh = s.feeds.yahoo;
    const stale = cg.ok === false || yh.ok === false;
    f.textContent = `CoinGecko ${cg.ok === false ? 'DOWN' : 'live'} · Yahoo ${yh.ok === false ? 'DOWN' : 'live'}`;
    f.classList.toggle('stale', stale);
    $('agentModeTag').textContent = s.settings.autoTrade ? 'AGENT · AUTO-TRADE ON' : 'AGENT · SUGGESTIONS ONLY';
  } catch { /* non-fatal */ }
}


/* ---------------- Utility Board + Meme Spotlight (v2) ---------------- */
const gradeClass = (letter) => 'grade-badge grade-' + (letter ? letter[0].toLowerCase() : 'f');
const newsHtml = (news) => (news && news.length)
  ? news.map(n => `<div class="news-item">📰 <a href="${esc(n.url)}" target="_blank" rel="noopener">${esc(n.headline)}</a><br><span class="w-sub">${esc(n.source)} · ${esc(n.date)} — ${esc(n.whyItMatters)}</span></div>`).join('')
  : '<div class="news-none">No recent news found</div>';

async function loadUtility(refresh = false) {
  try {
    const b = await api('/api/utility-board' + (refresh ? '?refresh=1' : ''));
    state.utility = b;
    $('utilityMeta').textContent = `graded ${fmtTime(b.ts)} · news fetched ${b.newsFetchedAt ? new Date(b.newsFetchedAt).toLocaleDateString() : '—'}${b.stale ? ' · STALE (feed down)' : ''}`;
    $('utilityEmpty').classList.toggle('hidden', b.picks.length > 0);
    $('utilityEmpty').textContent = b.picks.length ? '' : 'No coin currently passes ALL of Jeff\'s filters (Robinhood + utility + $0.005–$0.05 + launched within 2 years). The board keeps watching every scan cycle — criteria are not loosened to manufacture picks.';
    $('utilityPicks').innerHTML = b.picks.map(p => `
      <div class="pick-card" data-sym="${p.symbol}">
        <div class="pc-top">
          <span class="pc-name">${p.symbol} <span class="w-sub">${esc(p.name)} · ${fmtPrice(p.price)}</span></span>
          <span class="${gradeClass(p.grade)}">${p.grade}</span>
        </div>
        <div class="pc-util">${esc(p.utilitySummary)}</div>
        <div class="pc-meta">
          <span>Launched ${p.launchedDate}</span>
          <span class="${pctClass(p.pct7d)}">7d ${fmtPct(p.pct7d)}</span>
          <span class="${pctClass(p.pct30d)}">30d ${fmtPct(p.pct30d)}</span>
          <span>Vol 24h ${p.volume24h ? '$' + Math.round(p.volume24h).toLocaleString() : '—'}</span>
        </div>
        <div class="pc-rec">${esc(p.recommendation)}</div>
        <div class="pc-sim">Sim: ${esc(p.simStatus)}</div>
        <div class="pc-actions">${ACT_BTNS(p.symbol)}</div>
        ${newsHtml(p.news)}
      </div>`).join('');
    $('utilityPicks').querySelectorAll('.pick-card').forEach(card => card.addEventListener('click', (e) => {
      if (e.target.tagName === 'A') return;
      const p = b.picks.find(x => x.symbol === card.dataset.sym);
      openReport({ symbol: p.symbol, name: p.name, type: 'crypto' });
    }));
    wireRowActions($('utilityPicks'), (sym) => { const p = b.picks.find(x => x.symbol === sym); return p && { ...p, type: 'crypto' }; });
    $('utilitySimNote').textContent = b.simNote || '';
    $('excludedTable').querySelector('tbody').innerHTML = b.evaluated.map(p => `
      <tr data-sym="${p.symbol}">
        <td><span class="sym">${p.symbol}</span><br><span class="w-sub">${esc(p.name)} · ${p.category}</span></td>
        <td>${fmtPrice(p.price)}</td><td>${p.launchedDate}</td>
        <td><span class="${gradeClass(p.grade)}">${p.grade}</span></td>
        <td class="why">${p.failedCriteria.map(esc).join('<br>')}</td>
        <td>${p.news && p.news.length ? p.news.length + ' item(s)' : '<span class="news-none">No recent news found</span>'}</td>
      </tr>`).join('');
    $('excludedTable').querySelectorAll('tbody tr').forEach(tr => tr.addEventListener('click', () => {
      const p = b.evaluated.find(x => x.symbol === tr.dataset.sym);
      openReport({ symbol: p.symbol, name: p.name, type: 'crypto' });
    }));
    // Spotlight
    $('spotlightEmpty').classList.toggle('hidden', b.spotlight.length > 0);
    $('spotlightList').innerHTML = b.spotlight.map(s => `
      <div class="spot-card" data-sym="${s.symbol}">
        <div class="pc-top"><span class="pc-name">${s.symbol} <span class="w-sub">${esc(s.name)} · ${fmtPrice(s.price)}</span></span><span class="tag tag-meme">${esc(s.label)}</span></div>
        <div class="pc-meta"><span class="${pctClass(s.pct7d)}">7d ${fmtPct(s.pct7d)}</span><span class="${pctClass(s.pct30d)}">30d ${fmtPct(s.pct30d)}</span><span>Band: ${esc(s.bandStatus)}</span><span>${s.robinhood ? 'On Robinhood' : 'NOT on Robinhood — watch only'}</span></div>
        <div class="pc-util"><b>Why it's climbing:</b> ${esc(s.whyClimbing)}</div>
        <div class="pc-util">${esc(s.simStatus)}</div>
        <div class="pc-actions">${ACT_BTNS(s.symbol)}</div>
        ${newsHtml(s.news)}
      </div>`).join('');
    $('spotlightList').querySelectorAll('.spot-card').forEach(card => card.addEventListener('click', (e) => {
      if (e.target.tagName === 'A') return;
      const s = b.spotlight.find(x => x.symbol === card.dataset.sym);
      openReport({ symbol: s.symbol, name: s.name, type: 'crypto' });
    }));
    wireRowActions($('spotlightList'), (sym) => { const s = b.spotlight.find(x => x.symbol === sym); return s && { ...s, type: 'crypto' }; });
  } catch (e) { $('utilityMeta').textContent = 'utility board error: ' + e.message; }
}

/* ---------------- Full research report (v2) ---------------- */
async function openReport(asset) {
  selectAsset(asset, { skipScroll: true });
  $('reportTitle').textContent = `${asset.symbol} — Research Report`;
  $('reportBody').innerHTML = 'Loading…';
  $('reportModal').classList.remove('hidden');
  try {
    const r = await api(`/api/report/${asset.symbol}`);
    const q = r.quote;
    const g = r.grade;
    const bd = g ? Object.entries(g.breakdown).map(([k, v]) => `<div><span>${esc(k)}</span><b>${v}</b></div>`).join('') : '';
    const hist = r.history
      ? (r.type === 'crypto'
          ? `<div class="r-kv"><div><span>Launched</span><b>${esc(r.history.launchedDate)}</b></div><div><span>Date basis</span><b>${esc(r.history.dateType)}</b></div></div><div class="w-sub">Source: ${esc(r.history.dateSource)}</div>${(r.history.milestones || []).length ? '<h4>Milestones (from sourced news)</h4>' + r.history.milestones.map(m => `<div class="news-item">• ${esc(m.date)} — ${esc(m.text)}</div>`).join('') : ''}`
          : `<div class="r-kv"><div><span>Founded</span><b>${esc(r.history.founded || '—')}</b></div><div><span>Listing</span><b>${esc(r.history.listing || '—')}</b></div></div>`)
      : '<div class="news-none">Asset history not researched yet — no dates are invented here.</div>';
    $('reportBody').innerHTML = `
      ${r.dynamic ? '<div class="dyn-tag dyn-tag-block">NOT IN RESEARCHED UNIVERSE — resolved live from Yahoo Finance because you asked for it; full research not yet compiled</div>' : ''}
      <div class="r-kv">
        <div><span>Live price</span><b>${fmtPrice(q?.price)}</b></div>
        <div><span>24h</span><b class="${pctClass(q?.pct24h)}">${fmtPct(q?.pct24h)}</b></div>
        <div><span>7d</span><b class="${pctClass(q?.pct7d)}">${fmtPct(q?.pct7d)}</b></div>
        <div><span>30d</span><b class="${pctClass(q?.pct30d)}">${fmtPct(q?.pct30d)}</b></div>
        <div><span>Source</span><b>${esc(q?.source || (r.quoteError ? 'feed error: ' + r.quoteError : '—'))}</b></div>
      </div>
      ${g ? `<h4>Grade</h4><div class="r-kv"><div><span>Grade</span><b class="${gradeClass(g.letter)}">${g.letter} · ${g.score}/100</b></div>${bd}</div><div class="w-sub">Rubric: ${esc(g.rubricBasis)}</div>` : '<h4>Grade</h4><div class="news-none">Not graded — no research entry yet (see research note).</div>'}
      ${r.recommendation ? `<h4>Recommendation</h4><div><b>${esc(r.recommendation)}</b></div><div>${esc(r.recommendationReason || '')}</div>` : ''}
      ${r.failedCriteria && r.failedCriteria.length ? `<h4>Utility-board criteria</h4><div>${r.failedCriteria.map(f => '✗ ' + esc(f)).join('<br>')}</div>` : (r.qualifies ? '<h4>Utility-board criteria</h4><div>✓ Passes every criterion.</div>' : '')}
      <h4>Price history</h4><canvas id="reportChart" height="180"></canvas>
      <h4>History</h4>${hist}
      <h4>The research</h4>
      ${r.research ? `<div>${r.research.category === 'meme' ? '<b>⚠ MEME COIN</b> — excluded from the graded utility board by Jeff\'s rule.<br>' : ''}${r.research.sector ? `<b>Sector:</b> ${esc(r.research.sector)}<br>` : ''}${esc(r.research.summary)}</div>
        ${r.research.whyClimbing ? `<div style="margin-top:6px"><b>Why it's moving now:</b> ${esc(r.research.whyClimbing)}</div>` : ''}
        <div style="margin-top:6px"><b>Risk notes:</b> ${esc(r.research.riskNotes)}</div>
        ${(r.research.evidence || []).length ? `<div class="w-sub" style="margin-top:6px">Evidence: ${r.research.evidence.map(e => `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.name)}</a>`).join(' · ')}</div>` : ''}`
      : `<div class="news-none">${esc(r.researchNote || '')}</div>`}
      <h4>Recent news <span class="w-sub">(researched ${r.newsFetchedAt ? new Date(r.newsFetchedAt).toLocaleDateString() : '—'})</span></h4>
      ${newsHtml(r.news)}
      <h4>Simulation status</h4>
      ${r.sim.held ? `<div>✅ <b>Held in sim:</b> ${fmtQty(r.sim.position.qty)} @ avg ${fmtPrice(r.sim.position.avgCost)} · now ${fmtPrice(r.sim.position.currentPrice)} · P/L <b class="${pctClass(r.sim.position.pnlPct)}">${fmtPct(r.sim.position.pnlPct)}</b> (${fmtUsd(r.sim.position.pnlUsd)})</div>` : '<div>Not held in sim</div>'}
      ${r.sim.trades.length ? `<div class="table-wrap"><table><thead><tr><th>Time</th><th>Side</th><th>Qty</th><th>Price</th><th>By</th><th>Rationale</th></tr></thead><tbody>${r.sim.trades.map(t => `<tr><td>${fmtTime(t.ts)}</td><td class="${t.side === 'buy' ? 'pos' : 'neg'}"><b>${t.side.toUpperCase()}</b></td><td>${fmtQty(t.qty)}</td><td>${fmtPrice(t.price)}</td><td>${esc(t.source)}</td><td class="why">${esc(t.rationale || '')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="news-none">No sim trades for this asset yet.</div>'}
    `;
    drawReportChart(asset.symbol);
  } catch (e) {
    $('reportBody').innerHTML = 'Report error: ' + esc(e.message);
  }
}

async function drawReportChart(symbol) {
  try {
    const h = await api(`/api/history/${symbol}?days=90`);
    const canvas = $('reportChart');
    if (!canvas || !h.prices?.length) return;
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth, H = 180;
    canvas.width = W * dpr; canvas.height = H * dpr;
    const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    const series = h.prices.map(p => p.price);
    let min = Math.min(...series), max = Math.max(...series);
    const pad = (max - min) * 0.08 || max * 0.02 || 1; min -= pad; max += pad;
    const X = (i) => (i / (series.length - 1)) * (W - 8) + 4;
    const Y = (v) => H - 16 - ((v - min) / (max - min)) * (H - 30);
    ctx.strokeStyle = '#262b33'; ctx.fillStyle = '#9aa0a6'; ctx.font = '10px sans-serif';
    for (let gLine = 0; gLine <= 3; gLine++) {
      const v = min + (max - min) * gLine / 3, y = Y(v);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
      ctx.fillText(fmtPrice(v), 4, y - 3);
    }
    const up = series[series.length - 1] >= series[0];
    ctx.beginPath();
    series.forEach((v, i) => i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v)));
    ctx.strokeStyle = up ? '#00c805' : '#ff5000'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = '#9aa0a6';
    ctx.fillText('90D · source: ' + (h.source || ''), 4, H - 3);
  } catch { /* chart is decorative in the report; sections above carry the data */ }
}

/* ---------------- Actions ---------------- */
async function doTrade(side) {
  const msg = $('tradeMsg');
  if (!state.selected) { msg.textContent = 'Select an asset first.'; msg.className = 'trade-msg err'; return; }
  msg.textContent = 'Working…'; msg.className = 'trade-msg';
  try {
    const body = side === 'buy'
      ? { symbol: state.selected.symbol, side, amountUsd: Number($('tradeAmount').value) }
      : { symbol: state.selected.symbol, side, qty: 'all' };
    const r = await api('/api/trade', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    msg.textContent = `✓ Paper ${side} filled: ${fmtQty(r.trade.qty)} ${r.trade.symbol} @ ${fmtPrice(r.trade.price)}`;
    msg.className = 'trade-msg ok';
    loadPortfolio(); loadTrades(); loadAlerts();
  } catch (e) { msg.textContent = e.message; msg.className = 'trade-msg err'; }
}

async function addPick(symbol, note) {
  const r = await api('/api/picks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol, note }) });
  loadPicks(); loadAlerts();
  return r;
}

/* ---------------- Wiring ---------------- */
$('buyBtn').addEventListener('click', () => doTrade('buy'));
$('sellBtn').addEventListener('click', () => doTrade('sell'));
$('pickBtn').addEventListener('click', async () => {
  if (!state.selected) return;
  try { await addPick(state.selected.symbol, ''); $('tradeMsg').textContent = `⭐ ${state.selected.symbol} added to Your Picks.`; $('tradeMsg').className = 'trade-msg ok'; }
  catch (e) { $('tradeMsg').textContent = e.message; $('tradeMsg').className = 'trade-msg err'; }
});
$('pickAddBtn').addEventListener('click', async () => {
  const sym = $('pickSymbol').value.trim().toUpperCase();
  if (!sym) return;
  try { await addPick(sym, $('pickNote').value.trim()); $('pickSymbol').value = ''; $('pickNote').value = ''; }
  catch (e) { alert(e.message); }
});
$('rescanBtn').addEventListener('click', async () => { $('rescanBtn').textContent = 'Scanning…'; await loadScanner(true); $('rescanBtn').textContent = 'Rescan'; loadPortfolio(); loadTrades(); });
$('resetBtn').addEventListener('click', async () => {
  if (!confirm('Reset the paper account? Positions and trade log are cleared, cash returns to the starting amount. Picks are kept.')) return;
  await api('/api/portfolio/reset', { method: 'POST' });
  loadPortfolio(); loadTrades(); loadAlerts();
});
$('reportBtn').addEventListener('click', () => { if (state.selected) openReport(state.selected); });
$('reportClose').addEventListener('click', () => $('reportModal').classList.add('hidden'));
$('reportModal').addEventListener('click', (e) => { if (e.target === $('reportModal')) $('reportModal').classList.add('hidden'); });
$('utilityRefreshBtn').addEventListener('click', async () => { $('utilityRefreshBtn').textContent = 'Grading…'; await loadUtility(true); $('utilityRefreshBtn').textContent = 'Re-grade'; loadPortfolio(); loadTrades(); });
$('readAllBtn').addEventListener('click', async () => { await api('/api/alerts/read-all', { method: 'POST' }); loadAlerts(); });
$('alertsBtn').addEventListener('click', () => scrollToWidget('wAlertsFeed'));

/* v5 wiring: task nav, focus chip, trade-panel quick actions */
// v6: the v5 tasknav is gone — shell.js owns navigation (side menu + tabs,
// window.scrollToWidget is remapped to in-place view switching there).
$('focusTradeBtn').addEventListener('click', () => { if (state.selected) focusTrade(null); });
$('focusReportBtn').addEventListener('click', () => { if (state.selected) openReport(state.selected); });
$('focusAlertBtn').addEventListener('click', () => { if (state.selected) quickAlert(state.selected); });
$('focusWatchBtn').addEventListener('click', () => { if (state.selected) quickWatch(state.selected); });
$('alertBtn').addEventListener('click', () => {
  if (!state.selected) { $('tradeMsg').textContent = 'Select an asset first.'; $('tradeMsg').className = 'trade-msg err'; return; }
  quickAlert(state.selected);
});
$('watchBtn').addEventListener('click', () => {
  if (!state.selected) { $('tradeMsg').textContent = 'Select an asset first.'; $('tradeMsg').className = 'trade-msg err'; return; }
  quickWatch(state.selected);
});
$('amtChips').querySelectorAll('[data-amt]').forEach(b => b.addEventListener('click', () => {
  $('amtChips').querySelectorAll('[data-amt]').forEach(x => x.classList.remove('active'));
  b.classList.add('active');
  $('tradeAmount').value = b.dataset.amt;
  $('tradeAmount').focus();
}));
$('posEmptyBtn').addEventListener('click', () => scrollToWidget('wUtility'));
$('watchFilter').addEventListener('input', loadWatchlist);
$('watchType').addEventListener('change', loadWatchlist);
$('tfGroup').querySelectorAll('[data-days]').forEach(btn => btn.addEventListener('click', () => {
  $('tfGroup').querySelectorAll('[data-days]').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  state.days = Number(btn.dataset.days);
  loadChart();
}));
$('candleToggle').addEventListener('click', () => { state.candleMode = !state.candleMode; loadChart(); });
document.querySelectorAll('#scanTable th').forEach(th => th.addEventListener('click', () => {
  const key = th.dataset.sort; if (!key) return;
  if (state.scanSort.key === key) state.scanSort.dir *= -1; else state.scanSort = { key, dir: -1 };
  renderScanner();
}));
window.addEventListener('resize', () => loadChart());

/* Settings modal */
$('settingsBtn').addEventListener('click', async () => {
  const s = await api('/api/settings');
  $('setCash').value = s.startingCash; $('setInterval').value = s.scanIntervalMin;
  $('setCeiling').value = s.scannerMaxPrice; $('setBuyScore').value = s.buyMinScore;
  $('setStop').value = s.stopLossPct; $('setTp').value = s.takeProfitPct;
  $('setAuto').checked = s.autoTrade;
  $('settingsModal').classList.remove('hidden');
});
$('settingsClose').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
$('settingsSave').addEventListener('click', async () => {
  await api('/api/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      startingCash: Number($('setCash').value), scanIntervalMin: Number($('setInterval').value),
      scannerMaxPrice: Number($('setCeiling').value), buyMinScore: Number($('setBuyScore').value),
      stopLossPct: Number($('setStop').value), takeProfitPct: Number($('setTp').value),
      autoTrade: $('setAuto').checked,
    }),
  });
  $('settingsModal').classList.add('hidden');
  loadStatus(); loadScanner(true);
});

/* ---------------- Boot + polling ---------------- */
(async function boot() {
  await loadStatus();
  await loadScanner();           // triggers/reads first scan (agent also scans on boot server-side)
  await loadUtility();
  await loadWatchlist();
  refreshWatchQuotes();
  await loadPortfolio();
  await loadTrades();
  await loadPicks();
  await loadAlerts();
  // Default selection: top climber, else SHIB (iconic sub-5c), else first crypto
  const top = state.scan?.results?.[0];
  const def = top ? { symbol: top.symbol, name: top.name, type: top.type } : { symbol: 'SHIB', name: 'Shiba Inu', type: 'crypto' };
  selectAsset(def, { skipScroll: true });
  setInterval(() => { loadStatus(); loadAlerts(); }, 30_000);
  setInterval(() => { loadScanner(); loadPortfolio(); loadTrades(); loadPicks(); loadUtility(); }, 60_000);
})();
