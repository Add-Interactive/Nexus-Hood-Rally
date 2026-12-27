'use strict';
/* Nexus Hood Rally v3 — pro workstation frontend.
 * Layers on top of app.js (v1/v2). All data from backend APIs; feeds that
 * can't deliver say so in the UI. Paper trading only. */
const P = {
  ind: JSON.parse(localStorage.getItem('nhr-ind') || '{"sma":true,"ema":false,"bb":false,"vwap":false,"ichi":false,"ribbon":false,"log":false,"vp":false,"sub":"rsi","compare":"","bench":false,"prepost":true}'),
  hist: null, cross: null, reviewMarks: null,
  wlId: null, wlSort: [{ key: 'symbol', dir: 1 }], wlCols: JSON.parse(localStorage.getItem('nhr-wlcols') || '["price","pct24h","spark","note","actions"]'),
  lastTick: 0, analyticsAt: 0,
};
const saveInd = () => localStorage.setItem('nhr-ind', JSON.stringify(P.ind));
const apiJ = async (path, opts) => {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
};
const post = (path, body, method = 'POST') => apiJ(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

/* =============== Pro chart (overrides app.js loadChart) =============== */
async function proLoadChart() {
  if (!state.selected) return;
  const { symbol, name } = state.selected;
  $('chartTitle').textContent = `${symbol} — ${name}`;
  try {
    const h = await apiJ(`/api/history/${symbol}?days=${state.days}`);
    if (!h.prices?.length) { $('chartFoot').textContent = 'No history returned by the feed.'; return; }
    P.hist = h;
    const first = h.prices[0].price, last = h.prices[h.prices.length - 1].price;
    const chg = ((last - first) / first) * 100;
    $('chartPrice').textContent = fmtPrice(last);
    const cc = $('chartChange'); cc.textContent = fmtPct(chg) + ` (${state.days}D)`; cc.className = pctClass(chg);
    $('chartSource').textContent = `· source: ${h.source} · as of ${new Date(h.prices[h.prices.length - 1].t).toLocaleString()}`;
    await drawProChart();
  } catch (e) {
    $('chartFoot').textContent = `Chart feed error: ${e.message} — data marked STALE, nothing is fabricated.`;
  }
}

async function chartExtras() {
  // position + working-order price lines (#12), annotations — cached 20s
  if (P._extras && Date.now() - P._extras.ts < 20_000 && P._extras.symbol === state.selected.symbol) return P._extras;
  const symbol = state.selected.symbol;
  let positions = [], orders = [], annotations = [];
  try { const pf = await apiJ('/api/portfolio'); positions = pf.positions.filter(p => p.symbol === symbol); } catch {}
  try { const o = await apiJ('/api/orders'); orders = o.orders.filter(x => x.symbol === symbol && ['working', 'triggered', 'partial'].includes(x.status)); } catch {}
  try { const a = await apiJ(`/api/annotations/${symbol}`); annotations = a.annotations; } catch {}
  P._extras = { ts: Date.now(), symbol, positions, orders, annotations };
  return P._extras;
}

async function drawProChart() {
  const h = P.hist;
  if (!h || !state.selected) return;
  const canvas = $('mainChart');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 800;
  const hasSub = P.ind.sub && P.ind.sub !== 'none';
  const H = hasSub ? 340 : 260;
  canvas.width = W * dpr; canvas.height = H * dpr; canvas.style.height = H + 'px';
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  const dark = !document.body.classList.contains('light');
  ctx.fillStyle = dark ? '#0b0e13' : '#ffffff'; ctx.fillRect(0, 0, W, H);

  const useCandles = state.candleMode && h.candles?.length;
  const series = useCandles ? h.candles.map(c => c.close) : h.prices.map(p => p.price);
  const times = useCandles ? h.candles.map(c => c.t) : h.prices.map(p => p.t);
  const mainH = hasSub ? H * 0.68 : H;
  const padR = P.ind.vp ? 70 : 8;
  const plotW = W - padR - 8;

  // compare / benchmark overlays, %-normalized onto the price axis (#7, #8)
  let compareSeries = null, benchSeries = null;
  if (P.ind.compare && P.ind.compare !== state.selected.symbol) {
    try {
      const ch = await apiJ(`/api/history/${P.ind.compare}?days=${state.days}`);
      if (ch.prices?.length) compareSeries = ch.prices.map(p => series[0] * (p.price / ch.prices[0].price));
    } catch {}
  }
  if (P.ind.bench) {
    try {
      const b = await apiJ(`/api/analytics/benchmark?days=${[7, 30, 90, 180, 365].includes(state.days) ? state.days : 30}`);
      benchSeries = b.series.map(p => series[0] * (1 + p.value / 100));
    } catch {}
  }

  const allVals = [...series];
  if (useCandles) h.candles.forEach(c => allVals.push(c.high, c.low));
  if (compareSeries) allVals.push(...compareSeries.filter(v => v != null));
  if (benchSeries) allVals.push(...benchSeries);
  const I = h.indicators || {};
  const addLine = (arr, on) => { if (on && arr) arr.forEach(v => { if (v != null) allVals.push(v); }); };
  addLine(I.sma20, P.ind.sma); addLine(I.ema21, P.ind.ema);
  if (P.ind.bb && I.bollinger) { addLine(I.bollinger.upper, true); addLine(I.bollinger.lower, true); }
  if (P.ind.ribbon) { addLine(I.ema8, true); addLine(I.ema50, true); addLine(I.ema200, true); }
  let min = Math.min(...allVals), max = Math.max(...allVals);
  if (min === max) { min *= 0.99; max *= 1.01; }
  const pad = (max - min) * 0.06; min -= pad; max += pad;
  const yOf = P.ind.log
    ? (v) => mainH - ((Math.log(v) - Math.log(min)) / (Math.log(max) - Math.log(min))) * mainH
    : (v) => mainH - ((v - min) / (max - min)) * mainH;
  const xOf = (i) => 8 + (i / Math.max(1, series.length - 1)) * plotW;
  P._yInv = (y) => P.ind.log ? Math.exp(Math.log(min) + (1 - y / mainH) * (Math.log(max) - Math.log(min))) : min + (1 - y / mainH) * (max - min);
  P._geom = { xOf, yOf, mainH, W, H, times, series };

  // pre/post-market shading (#10) — intraday only, approximate (feed has no extended-hours flag)
  if (P.ind.prepost && state.days === 1) {
    ctx.fillStyle = 'rgba(120,130,150,0.10)';
    times.forEach((t, i) => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date(t));
      const mins = Number(parts.find(p => p.type === 'hour').value) * 60 + Number(parts.find(p => p.type === 'minute').value);
      if (mins < 570 || mins >= 960) ctx.fillRect(xOf(i) - 2, 0, 4, mainH);
    });
  }
  // gridlines + labels
  ctx.strokeStyle = dark ? '#1c212c' : '#e3e7ee'; ctx.fillStyle = dark ? '#8b94a5' : '#5a6372'; ctx.font = '10px sans-serif';
  for (let g = 0; g <= 4; g++) {
    const v = min + (max - min) * (g / 4), y = yOf(v);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W - padR, y); ctx.stroke();
    ctx.fillText(fmtPrice(v), W - padR + 4, y + 3);
  }
  const line = (arr, color, width = 1, dash = []) => {
    if (!arr) return;
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash); ctx.beginPath();
    let started = false;
    arr.forEach((v, i) => { if (v == null) { started = false; return; } const x = xOf(i), y = yOf(v); if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y); });
    ctx.stroke(); ctx.setLineDash([]);
  };
  if (useCandles) {
    const bw = Math.max(1, plotW / series.length * 0.7);
    h.candles.forEach((c, i) => {
      const up = c.close >= c.open; ctx.strokeStyle = up ? '#00c805' : '#ff5000'; ctx.fillStyle = ctx.strokeStyle;
      const x = xOf(i);
      ctx.beginPath(); ctx.moveTo(x, yOf(c.high)); ctx.lineTo(x, yOf(c.low)); ctx.stroke();
      const yo = yOf(c.open), yc = yOf(c.close);
      ctx.fillRect(x - bw / 2, Math.min(yo, yc), bw, Math.max(1, Math.abs(yc - yo)));
    });
  } else {
    const grad = series[series.length - 1] >= series[0];
    line(series, grad ? '#00c805' : '#ff5000', 1.6);
  }
  if (P.ind.sma) line(I.sma20, '#f5c542');
  if (P.ind.ema) line(I.ema21, '#4da3ff');
  if (P.ind.ribbon) { line(I.ema8, '#7ee787', 1); line(I.ema50, '#d2a8ff', 1); line(I.ema200, '#ff7b72', 1); }
  if (P.ind.bb && I.bollinger) { line(I.bollinger.upper, '#5a8f7b', 1, [4, 4]); line(I.bollinger.lower, '#5a8f7b', 1, [4, 4]); line(I.bollinger.mid, '#3d5a4c', 1, [2, 4]); }
  if (P.ind.vwap) line(I.vwap, '#e3b341', 1, [6, 3]);
  if (P.ind.ichi && I.ichimoku) {
    line(I.ichimoku.tenkan, '#009688', 1); line(I.ichimoku.kijun, '#b71c1c', 1);
    line(I.ichimoku.spanA, 'rgba(0,200,133,0.6)', 1); line(I.ichimoku.spanB, 'rgba(255,80,0,0.5)', 1);
  }
  if (compareSeries) line(compareSeries, '#d2a8ff', 1.2, [5, 3]);
  if (benchSeries) line(benchSeries, '#8b94a5', 1.2, [2, 3]);

  // volume profile (#6)
  if (P.ind.vp && I.volumeProfile?.length) {
    ctx.fillStyle = 'rgba(77,163,255,0.35)';
    const maxVol = Math.max(...I.volumeProfile.map(b => b.volume));
    I.volumeProfile.forEach(b => {
      if (!maxVol) return;
      const wdt = (b.volume / maxVol) * (padR - 14);
      ctx.fillRect(W - padR + 2, yOf(b.priceHigh), wdt, Math.max(1, Math.abs(yOf(b.priceLow) - yOf(b.priceHigh)) - 1));
    });
  }

  // position / order / annotation lines (#12)
  const extras = await chartExtras();
  const hline = (price, color, label) => {
    if (!(price > 0) || price < min || price > max) return;
    ctx.strokeStyle = color; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(0, yOf(price)); ctx.lineTo(W - padR, yOf(price)); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = color; ctx.fillText(label, 10, yOf(price) - 3);
  };
  extras.positions.forEach(p => hline(p.avgCost, '#f5c542', `avg cost ${fmtPrice(p.avgCost)}`));
  extras.orders.forEach(o => hline(o.limit_price || o.stop_price, '#4da3ff', `#${o.id} ${o.type} ${fmtPrice(o.limit_price || o.stop_price)}`));
  extras.annotations.forEach(a => { if (a.price) hline(a.price, '#d2a8ff', a.text.slice(0, 40)); });
  // trade-review marks (#86)
  if (P.reviewMarks && P.reviewMarks.symbol === state.selected.symbol) {
    ctx.fillStyle = '#f5c542';
    const dot = (price, label) => { if (price > min && price < max) { ctx.beginPath(); ctx.arc(W / 2, yOf(price), 4, 0, 7); ctx.fill(); ctx.fillText(label, W / 2 + 8, yOf(price)); } };
    dot(P.reviewMarks.entryPrice, 'entry'); dot(P.reviewMarks.exitPrice, 'exit');
  }

  // subpane (#1, #4, #5)
  if (hasSub) {
    const top = mainH + 8, ph = H - top - 4;
    ctx.strokeStyle = dark ? '#232833' : '#d5dae1'; ctx.strokeRect(4, top, W - 8, ph);
    const bars = (arr, color, lo, hi) => {
      const y = (v) => top + ph - ((v - lo) / (hi - lo)) * ph;
      ctx.fillStyle = color;
      arr.forEach((v, i) => { if (v != null) ctx.fillRect(xOf(i) - 1, y(v), 2, top + ph - y(v)); });
    };
    if (P.ind.sub === 'volume') {
      const vols = (h.volumes || []).map(v => v.volume);
      if (vols.length) bars(vols.map((v, i) => v), '#3d4457', 0, Math.max(...vols));
      ctx.fillStyle = '#8b94a5'; ctx.fillText('VOLUME', 10, top + 12);
    } else if (P.ind.sub === 'rsi') { line2(I.rsi14, '#d2a8ff', top, ph, 0, 100); ctx.fillStyle = '#8b94a5'; ctx.fillText('RSI 14', 10, top + 12); }
    else if (P.ind.sub === 'macd' && I.macd) {
      const all = [...I.macd.macd, ...I.macd.signal].filter(v => v != null);
      const lo = Math.min(...all, 0), hi = Math.max(...all, 0);
      line2(I.macd.macd, '#4da3ff', top, ph, lo, hi); line2(I.macd.signal, '#ff7b72', top, ph, lo, hi);
      ctx.fillStyle = '#8b94a5'; ctx.fillText('MACD', 10, top + 12);
    } else if (P.ind.sub === 'stochastic' && I.stochastic) { line2(I.stochastic.k, '#7ee787', top, ph, 0, 100); line2(I.stochastic.d, '#ff7b72', top, ph, 0, 100); ctx.fillStyle = '#8b94a5'; ctx.fillText('STOCHASTIC', 10, top + 12); }
    else if (P.ind.sub === 'atr') { line2(I.atr14, '#e3b341', top, ph, 0, Math.max(...(I.atr14 || []).filter(v => v != null), 1)); ctx.fillStyle = '#8b94a5'; ctx.fillText('ATR 14', 10, top + 12); }
    function line2(arr, color, top2, ph2, lo, hi) {
      if (!arr) return;
      ctx.strokeStyle = color; ctx.beginPath(); let started = false;
      arr.forEach((v, i) => { if (v == null) { started = false; return; } const x = xOf(i), y = top2 + ph2 - ((v - lo) / (hi - lo)) * ph2; if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y); });
      ctx.stroke();
    }
  }
  // crosshair
  if (P.cross != null && P._geom) {
    const i = Math.max(0, Math.min(series.length - 1, P.cross));
    ctx.strokeStyle = 'rgba(160,170,190,0.5)'; ctx.beginPath(); ctx.moveTo(xOf(i), 0); ctx.lineTo(xOf(i), mainH); ctx.stroke();
    const c = useCandles ? h.candles[i] : null;
    $('crossRead').textContent = c
      ? `${new Date(times[i]).toLocaleString()} · O ${fmtPrice(c.open)} H ${fmtPrice(c.high)} L ${fmtPrice(c.low)} C ${fmtPrice(c.close)}`
      : `${new Date(times[i]).toLocaleString()} · ${fmtPrice(series[i])}`;
  }
  const bits = [];
  if (P.ind.compare) bits.push(`Dashed purple: ${P.ind.compare} %-normalized (#7).`);
  if (P.ind.bench) bits.push('Dotted grey: S&P 500 overlay (#8).');
  if (P.ind.prepost && state.days === 1) bits.push('Shaded: outside 9:30–16:00 ET (approximate — free feed does not flag extended-hours trades).');
  if (P.ind.log) bits.push('Log scale on.');
  $('chartFoot').textContent = bits.join(' ') || 'Pro chart: indicators from real OHLCV, computed server-side.';
}
window.loadChart = proLoadChart;

/* chart controls UI */
function buildChartControls() {
  const foot = document.querySelector('.w-chart .chart-foot');
  const div = document.createElement('div');
  div.innerHTML = `
    <div class="chart-controls" id="indControls">
      <label><input type="checkbox" data-ind="sma" ${P.ind.sma ? 'checked' : ''}> SMA20</label>
      <label><input type="checkbox" data-ind="ema" ${P.ind.ema ? 'checked' : ''}> EMA21</label>
      <label><input type="checkbox" data-ind="ribbon" ${P.ind.ribbon ? 'checked' : ''}> EMA ribbon 8/50/200</label>
      <label><input type="checkbox" data-ind="bb" ${P.ind.bb ? 'checked' : ''}> Bollinger</label>
      <label><input type="checkbox" data-ind="vwap" ${P.ind.vwap ? 'checked' : ''}> VWAP</label>
      <label><input type="checkbox" data-ind="ichi" ${P.ind.ichi ? 'checked' : ''}> Ichimoku</label>
      <label><input type="checkbox" data-ind="vp" ${P.ind.vp ? 'checked' : ''}> Vol profile</label>
      <label><input type="checkbox" data-ind="log" ${P.ind.log ? 'checked' : ''}> Log</label>
      <label><input type="checkbox" data-ind="bench" ${P.ind.bench ? 'checked' : ''}> S&amp;P overlay</label>
      <label>Compare <input id="compareInput" type="text" placeholder="symbol" value="${esc(P.ind.compare)}" style="width:70px"></label>
      <label>Subpane <select id="subPane"><option value="rsi">RSI</option><option value="macd">MACD</option><option value="volume">Volume</option><option value="stochastic">Stochastic</option><option value="atr">ATR</option><option value="none">None</option></select></label>
      <button id="chartPngBtn">Export PNG</button>
      <button id="annotBtn">+ Note line</button>
    </div>
    <div class="crosshair-read" id="crossRead"></div>`;
  foot.after(div);
  div.querySelector('#subPane').value = P.ind.sub;
  div.querySelectorAll('[data-ind]').forEach(cb => cb.addEventListener('change', () => { P.ind[cb.dataset.ind] = cb.checked; saveInd(); drawProChart(); }));
  div.querySelector('#subPane').addEventListener('change', (e) => { P.ind.sub = e.target.value; saveInd(); drawProChart(); });
  div.querySelector('#compareInput').addEventListener('change', (e) => { P.ind.compare = e.target.value.trim().toUpperCase(); saveInd(); drawProChart(); });
  div.querySelector('#chartPngBtn').addEventListener('click', () => {
    const a = document.createElement('a');
    a.download = `${state.selected?.symbol || 'chart'}-${state.days}d.png`;
    a.href = $('mainChart').toDataURL('image/png');
    a.click();
  });
  div.querySelector('#annotBtn').addEventListener('click', async () => {
    if (!state.selected) return;
    const text = prompt('Annotation note (drawn at the current price):');
    if (!text) return;
    const q = await apiJ(`/api/quote/${state.selected.symbol}`).catch(() => null);
    await post(`/api/annotations/${state.selected.symbol}`, { text, price: q?.price });
    P._extras = null; drawProChart();
  });
  const canvas = $('mainChart');
  // Pointer events, not mousemove: one handler serves mouse AND touch, so
  // the crosshair tracks a finger drag on the phone exactly as it tracks
  // the mouse on desktop (v11 — mobile.css sets touch-action:none on the
  // canvas under the phone breakpoint so the drag isn't stolen by scroll).
  const crossFromEvent = (e) => {
    if (!P._geom) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const i = Math.round(((x - 8) / (rect.width - 16)) * (P._geom.series.length - 1));
    P.cross = i; drawProChart();
  };
  canvas.addEventListener('pointermove', crossFromEvent);
  canvas.addEventListener('pointerdown', crossFromEvent);
  canvas.addEventListener('click', (e) => {
    // trade-from-chart (#20): set the ticket limit price from the click level
    if (!P._geom || !P._yInv) return;
    const rect = canvas.getBoundingClientRect();
    const price = P._yInv(e.clientY - rect.top);
    const lp = $('tkLimit'); if (lp && price > 0) { lp.value = price.toFixed(price < 1 ? 6 : 2); $('ticketMsg').textContent = `Limit price set from chart: ${fmtPrice(price)}`; }
  });
}

/* =============== Pro order ticket (#13-24) =============== */
function buildTicket() {
  const panel = document.querySelector('.w-trade');
  const div = document.createElement('div');
  div.className = 'ticket';
  div.innerHTML = `
    <div class="w-head"><h3>Pro Order Ticket</h3><span class="tag">PAPER</span></div>
    <div class="row2">
      <label>Side <select id="tkSide"><option value="buy">Buy</option><option value="sell">Sell</option></select></label>
      <label>Type <select id="tkType"><option value="market">Market</option><option value="limit">Limit</option><option value="stop">Stop</option><option value="stop-limit">Stop-limit</option><option value="trailing-stop">Trailing stop</option><option value="bracket">Bracket</option></select></label>
    </div>
    <div class="row2">
      <label>Amount $ <input id="tkAmount" type="number" value="100" min="1"></label>
      <label>Qty (overrides $) <input id="tkQty" type="number" step="any"></label>
    </div>
    <div class="row2">
      <label>Limit $ <input id="tkLimit" type="number" step="any"></label>
      <label>Stop $ <input id="tkStop" type="number" step="any"></label>
    </div>
    <div class="row2">
      <label>Trail % <input id="tkTrail" type="number" step="any" placeholder="trailing only"></label>
      <label>Expiry <select id="tkExpiry"><option value="gtc">GTC</option><option value="day">Day (16:00 ET)</option></select></label>
    </div>
    <div class="row2">
      <label>Bracket target $ <input id="tkTp" type="number" step="any"></label>
      <label>Bracket stop $ <input id="tkSl" type="number" step="any"></label>
    </div>
    <div class="row2">
      <label>Time in force <select id="tkTif"><option value="">—</option><option value="ioc">IOC</option><option value="fok">FOK</option></select></label>
      <label>Template <select id="tkTemplate"><option value="">—</option></select></label>
    </div>
    <div class="w-sub" id="spreadEst">Spread estimate: —</div>
    <button id="tkPlace" class="btn btn-buy">Place paper order</button>
    <button id="tkRepeat" class="btn btn-ghost">Repeat last order</button>
    <button id="tkSaveTpl" class="btn btn-ghost">Save as template</button>
    <div class="trade-msg" id="ticketMsg"></div>
    <div class="w-head"><h4>Position-size calculator</h4></div>
    <div class="row2">
      <label>Risk % of equity <input id="calcRisk" type="number" value="1" step="0.1"></label>
      <label>Stop $ <input id="calcStop" type="number" step="any"></label>
    </div>
    <button id="calcBtn" class="btn btn-mini">Calculate qty</button>
    <div class="w-sub" id="calcOut"></div>`;
  panel.appendChild(div);

  const tplKey = 'nhr-order-templates';
  const loadTpls = () => JSON.parse(localStorage.getItem(tplKey) || '{}');
  const refreshTpls = () => {
    const sel = $('tkTemplate');
    sel.innerHTML = '<option value="">—</option>' + Object.keys(loadTpls()).map(k => `<option>${esc(k)}</option>`).join('');
  };
  refreshTpls();
  const formVals = () => ({ side: $('tkSide').value, type: $('tkType').value, amountUsd: Number($('tkAmount').value) || undefined, qty: Number($('tkQty').value) || undefined, limitPrice: Number($('tkLimit').value) || undefined, stopPrice: Number($('tkStop').value) || undefined, trailPct: Number($('tkTrail').value) || undefined, takeProfitPrice: Number($('tkTp').value) || undefined, stopLossPrice: Number($('tkSl').value) || undefined, expiry: $('tkExpiry').value, timeInForce: $('tkTif').value || undefined });
  const fillForm = (o) => {
    if (!o) return;
    $('tkSide').value = o.side || 'buy'; $('tkType').value = o.type || 'market';
    $('tkAmount').value = o.amountUsd || o.amount_usd || 100; $('tkQty').value = o.qty || '';
    $('tkLimit').value = o.limitPrice || o.limit_price || ''; $('tkStop').value = o.stopPrice || o.stop_price || '';
    $('tkTrail').value = o.trailPct || o.trail_pct || ''; $('tkTp').value = o.takeProfitPrice || o.take_profit_price || '';
    $('tkSl').value = o.stopLossPrice || o.stop_loss_price || ''; $('tkExpiry').value = o.expiry || 'gtc';
  };
  $('tkTemplate').addEventListener('change', (e) => { const t = loadTpls()[e.target.value]; if (t) fillForm(t); });
  $('tkSaveTpl').addEventListener('click', () => {
    const name = prompt('Template name:'); if (!name) return;
    const all = loadTpls(); all[name] = formVals(); localStorage.setItem(tplKey, JSON.stringify(all)); refreshTpls();
    $('ticketMsg').textContent = `Template "${name}" saved on this device.`;
  });
  $('tkRepeat').addEventListener('click', async () => {
    const { orders } = await apiJ('/api/orders');
    const last = orders.find(o => o.status === 'filled') || orders[0];
    if (last) { fillForm(last); $('ticketMsg').textContent = `Loaded order #${last.id} (${last.type} ${last.symbol}) into the ticket.`; }
  });
  $('tkPlace').addEventListener('click', async () => {
    if (!state.selected) { $('ticketMsg').textContent = 'Select an asset first.'; return; }
    try {
      const r = await post('/api/orders', { symbol: state.selected.symbol, ...formVals() });
      $('ticketMsg').textContent = r.fill ? `Filled: ${r.fill.qty} @ ${fmtPrice(r.fill.price)} — ${r.fill.reason}` : `Order #${r.order.id} working (${r.order.type}). The fill engine checks live prices every cycle.`;
      renderOrders(); loadPortfolio(); loadTrades();
    } catch (e) { $('ticketMsg').textContent = e.message; }
  });
  $('calcBtn').addEventListener('click', async () => {
    if (!state.selected) return;
    const q = await apiJ(`/api/quote/${state.selected.symbol}`).catch(() => null);
    const pf = await apiJ('/api/portfolio').catch(() => null);
    const stop = Number($('calcStop').value);
    if (!q || !pf || !(stop > 0) || stop >= q.price) { $('calcOut').textContent = 'Enter a stop below the live price.'; return; }
    const riskUsd = pf.equity * (Number($('calcRisk').value) / 100);
    const qty = riskUsd / (q.price - stop);
    $('calcOut').textContent = `Risk ${fmtUsd(riskUsd)} → qty ${qty.toFixed(4)} ${state.selected.symbol} (≈ ${fmtUsd(qty * q.price)} at ${fmtPrice(q.price)}).`;
    $('tkQty').value = qty.toFixed(6);
  });
}
async function refreshSpread() {
  if (!state.selected) return;
  try {
    const h = await apiJ(`/api/history/${state.selected.symbol}?days=1`);
    const cs = h.candles || [];
    if (cs.length) {
      const last = cs[cs.length - 1];
      const est = ((last.high - last.low) / last.close) * 100;
      $('spreadEst').textContent = `Spread estimate: ~${est.toFixed(3)}% (from the latest candle's high–low range — free feeds don't publish live bid/ask, so this is an estimate, labelled as such).`;
    }
  } catch {}
}

/* =============== Working orders widget =============== */
async function renderOrders() {
  try {
    const { orders, slippagePct } = await apiJ('/api/orders');
    const tb = $('orderTable').querySelector('tbody');
    $('orderEmpty').classList.toggle('hidden', orders.length > 0);
    tb.innerHTML = orders.slice(0, 40).map(o => `<tr data-sym="${o.symbol}">
      <td>#${o.id}</td><td>${fmtTime(o.created_ts)}</td><td>${o.side} ${o.type}</td><td><b>${o.symbol}</b></td>
      <td>${fmtQty(o.qty)}</td><td>${o.filled_qty ? fmtQty(o.filled_qty) + ' @ ' + fmtPrice(o.avg_fill_price) : '—'}</td>
      <td>${o.limit_price ? 'L ' + fmtPrice(o.limit_price) : ''} ${o.stop_price ? 'S ' + fmtPrice(o.stop_price) : ''} ${o.trail_pct ? 'trail ' + o.trail_pct + '%' : ''}</td>
      <td>${o.expiry}${o.time_in_force ? ' · ' + o.time_in_force.toUpperCase() : ''}</td><td>${o.status}</td>
      <td>${['working', 'triggered', 'partial'].includes(o.status) ? `<button class="btn btn-mini" data-cancel="${o.id}">Cancel</button> <button class="btn btn-mini" data-timeline="${o.id}">Timeline</button>` : `<button class="btn btn-mini" data-timeline="${o.id}">Timeline</button>`}</td></tr>`).join('');
    tb.querySelectorAll('[data-cancel]').forEach(b => b.addEventListener('click', async () => { await post(`/api/orders/${b.dataset.cancel}/cancel`); renderOrders(); }));
    tb.querySelectorAll('[data-timeline]').forEach(b => b.addEventListener('click', async () => {
      const { events } = await apiJ(`/api/orders/${b.dataset.timeline}/events`);
      $('ordersMeta').textContent = `Order #${b.dataset.timeline}: ` + events.map(e => `${fmtTime(e.ts)} ${e.event}${e.detail ? ' — ' + e.detail : ''}`).join(' · ');
    }));
    const ks = await apiJ('/api/risk/kill-switch');
    $('killSwitchBox').innerHTML = `Slippage model: <select id="slipSel"><option value="0">0%</option><option value="0.1">0.1%</option><option value="0.5">0.5%</option></select>
      · Daily max-loss kill switch: <input id="ksInput" type="number" min="0" step="0.5" style="width:64px" value="${ks.maxDailyLossPct || 0}"> % (0 = off)
      ${ks.enabled ? `· today ${ks.dayPnlPct?.toFixed(2)}% vs baseline ${fmtUsd(ks.baselineEquity)} — <b>${ks.tripped ? 'TRIPPED — buys blocked' : 'armed'}</b>` : ''}`;
    $('slipSel').value = String(slippagePct);
    $('slipSel').addEventListener('change', async (e) => { await apiJ('/api/risk/slippage', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slippagePct: Number(e.target.value) }) }); });
    $('ksInput').addEventListener('change', async (e) => { await apiJ('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxDailyLossPct: Number(e.target.value) }) }); renderOrders(); });
  } catch {}
}

/* =============== Watchlists pro =============== */
async function renderWatchlists() {
  try {
    const { watchlists } = await apiJ('/api/watchlists');
    const sel = $('wlSelect');
    sel.innerHTML = watchlists.map(w => `<option value="${w.id}">${esc(w.name)} (${w.count})</option>`).join('');
    if (!P.wlId || !watchlists.some(w => w.id === P.wlId)) P.wlId = watchlists[0]?.id;
    sel.value = P.wlId;
    await renderWatchlistView();
    const rec = await apiJ('/api/recent');
    $('recentRail').innerHTML = rec.symbols.map(s => `<a href="#" data-recent="${s}">${s}</a>`).join(' · ') || '—';
    document.querySelectorAll('[data-recent]').forEach(a => a.addEventListener('click', (e) => { e.preventDefault(); jumpToSymbol(a.dataset.recent); }));
  } catch {}
}
async function renderWatchlistView() {
  if (!P.wlId) return;
  const view = await apiJ(`/api/watchlists/${P.wlId}?spark=1`);
  const cols = [['symbol', 'Asset'], ['price', 'Price'], ['pct24h', '24h %'], ['spark', '30d spark'], ['note', 'Note'], ['actions', '']];
  const vis = cols.filter(([k]) => k === 'symbol' || P.wlCols.includes(k));
  $('wlTable').querySelector('thead').innerHTML = '<tr>' + vis.map(([k, label]) => `<th data-wlsort="${k}">${label}</th>`).join('') + '</tr>';
  $('wlColPicker').innerHTML = cols.filter(([k]) => k !== 'symbol').map(([k, label]) => `<label><input type="checkbox" data-wlcol="${k}" ${P.wlCols.includes(k) ? 'checked' : ''}> ${label}</label>`).join(' ');
  $('wlColPicker').querySelectorAll('[data-wlcol]').forEach(cb => cb.addEventListener('change', () => {
    P.wlCols = [...$('wlColPicker').querySelectorAll('[data-wlcol]:checked')].map(x => x.dataset.wlcol);
    localStorage.setItem('nhr-wlcols', JSON.stringify(P.wlCols)); renderWatchlistView();
  }));
  document.querySelectorAll('[data-wlsort]').forEach(th => th.addEventListener('click', (e) => {
    const key = th.dataset.wlsort;
    if (e.shiftKey) P.wlSort.push({ key, dir: 1 });
    else if (P.wlSort[0]?.key === key) P.wlSort[0].dir *= -1;
    else P.wlSort = [{ key, dir: 1 }];
    renderWatchlistView();
  }));
  const rows = [...view.rows].sort((a, b) => {
    for (const s of P.wlSort) { const d = ((a[s.key] ?? '') > (b[s.key] ?? '') ? 1 : (a[s.key] ?? '') < (b[s.key] ?? '') ? -1 : 0); if (d) return d * s.dir; }
    return 0;
  });
  $('wlTable').querySelector('tbody').innerHTML = rows.map(r => `<tr data-sym="${r.symbol}">
    ${vis.map(([k]) => {
      if (k === 'symbol') return `<td><b>${r.symbol}</b> <span class="w-sub">${esc(r.name || '')}</span>${r.dynamic ? ' <span class="dyn-tag">NOT IN RESEARCHED UNIVERSE</span>' : ''}</td>`;
      if (k === 'price') return `<td>${r.stale ? 'STALE' : fmtPrice(r.price)}</td>`;
      if (k === 'pct24h') return `<td class="${pctClass(r.pct24h)}">${fmtPct(r.pct24h)}</td>`;
      if (k === 'spark') return `<td>${r.sparkline ? sparkSvg(r.sparkline) : '—'}</td>`;
      if (k === 'note') return `<td data-note="${r.symbol}" title="Click to edit note">${esc(r.note || '＋ note')}</td>`;
      if (k === 'actions') return `<td><button class="btn btn-mini" data-wltrade="${r.symbol}">Trade</button> <button class="btn btn-mini" data-wlalert="${r.symbol}">Alert</button> <button class="btn btn-mini" data-wlrm="${r.symbol}">✕</button></td>`;
      return '';
    }).join('')}</tr>`).join('');
  $('wlTable').querySelectorAll('tr[data-sym]').forEach(tr => tr.addEventListener('click', (e) => {
    if (e.target.closest('button') || e.target.closest('[data-note]')) return;
    jumpToSymbol(tr.dataset.sym);
  }));
  $('wlTable').querySelectorAll('[data-wlrm]').forEach(b => b.addEventListener('click', async () => { await apiJ(`/api/watchlists/${P.wlId}/items/${b.dataset.wlrm}`, { method: 'DELETE' }); renderWatchlistView(); }));
  $('wlTable').querySelectorAll('[data-note]').forEach(td => td.addEventListener('click', async () => {
    const note = prompt('Note for ' + td.dataset.note + ':', '');
    if (note == null) return;
    await post(`/api/watchlists/${P.wlId}/items`, { symbol: td.dataset.note, note }); renderWatchlistView();
  }));
  $('wlTable').querySelectorAll('[data-wltrade]').forEach(b => b.addEventListener('click', async () => {
    await jumpToSymbol(b.dataset.wltrade);
    scrollToWidget('wTrade');
    setTimeout(() => { $('tradeAmount').focus(); $('tradeAmount').select(); }, 400);
  }));
  $('wlTable').querySelectorAll('[data-wlalert]').forEach(b => b.addEventListener('click', async () => {
    const pct = prompt('Alert when 24h move exceeds ±%:', '10');
    if (!pct) return;
    await post('/api/alert-rules', { kind: 'pct24h_move', symbol: b.dataset.wlalert, params: { pct: Number(pct) } });
    renderRules();
    alert('Alert rule created in the Alert Centre.');
  }));
  if (view.summary) $('wlSummary').textContent = `avg 24h ${fmtPct(view.summary.avgPct24h)} · best ${view.summary.best.symbol} ${fmtPct(view.summary.best.pct24h)} · worst ${view.summary.worst.symbol} ${fmtPct(view.summary.worst.pct24h)}`;
}
function sparkSvg(pts) {
  const min = Math.min(...pts), max = Math.max(...pts), rng = max - min || 1;
  const d = pts.map((v, i) => `${(i / (pts.length - 1)) * 60},${18 - ((v - min) / rng) * 16}`).join(' ');
  const up = pts[pts.length - 1] >= pts[0];
  return `<svg width="62" height="20"><polyline points="${d}" fill="none" stroke="${up ? '#00c805' : '#ff5000'}" stroke-width="1.4"/></svg>`;
}
async function jumpToSymbol(symbol) {
  const uni = await apiJ('/api/universe');
  const a = uni.assets.find(x => x.symbol === symbol);
  if (a) { selectAsset({ symbol: a.symbol, name: a.name, type: a.type }); post('/api/recent', { symbol }); return; }
  // v10: not in the curated universe — try dynamic stock resolution. The
  // quote endpoint validates the ticker against Yahoo; on success the
  // asset links like any other (snapshot shows the not-researched tag).
  try {
    const q = await apiJ(`/api/quote/${encodeURIComponent(symbol)}`);
    if (q && q.price != null) {
      selectAsset({ symbol: q.symbol, name: q.name, type: 'stock' });
      post('/api/recent', { symbol: q.symbol });
      return;
    }
    throw new Error('no live quote');
  } catch {
    toast(`Unknown symbol: ${symbol} — not in the universe and not a validatable US-listed stock.`);
  }
}

/* =============== Screener =============== */
async function renderScreenerPresets() {
  const { presets } = await apiJ('/api/screener/presets');
  $('scrPreset').innerHTML = '<option value="">Custom</option>' + presets.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  $('scrPreset')._presets = presets;
}
function screenerParams() {
  const v = (id) => { const x = $(id).value; return x === '' ? undefined : x; };
  return { type: v('scrType'), minPrice: v('scrMinPrice'), maxPrice: v('scrMaxPrice'), minPct30d: v('scrMin30'), minVolume: v('scrMinVol'), mcapTier: v('scrTier'), sector: v('scrSector'), rsiMin: v('scrRsiMin'), rsiMax: v('scrRsiMax'), near52: v('scrNear52'), maCross: v('scrMa'), sort: $('scrSort').value };
}
async function runScreener(params) {
  const qs = new URLSearchParams(Object.entries(params || screenerParams()).filter(([, x]) => x !== undefined && x !== ''));
  const data = await apiJ(`/api/screener?${qs}`);
  $('scrMeta').textContent = `${data.rows.length} results · as of ${new Date(data.asOf).toLocaleTimeString()} · ${data.note}`;
  $('scrTable').querySelector('tbody').innerHTML = data.rows.slice(0, 60).map(r => `<tr data-sym="${r.symbol}"><td><b>${r.symbol}</b> <span class="w-sub">${esc(r.name)}</span></td><td>${fmtPrice(r.price)}</td><td class="${pctClass(r.pct24h)}">${fmtPct(r.pct24h)}</td><td class="${pctClass(r.pct7d)}">${fmtPct(r.pct7d)}</td><td class="${pctClass(r.pct30d)}">${fmtPct(r.pct30d)}</td><td>${r.volume24h != null ? Number(r.volume24h).toLocaleString() : '—'}</td><td>${r.marketCap != null ? fmtUsd(r.marketCap) : '—'}</td><td>${r.rsi != null ? r.rsi.toFixed(0) : '—'}</td><td>${esc(r.sector || r.category || '—')}</td><td>${ACT_BTNS(r.symbol)}</td></tr>`).join('');
  $('scrTable').querySelectorAll('tr[data-sym]').forEach(tr => tr.addEventListener('click', () => jumpToSymbol(tr.dataset.sym)));
  wireRowActions($('scrTable'), (sym) => data.rows.find(x => x.symbol === sym));
  const rot = await apiJ('/api/market/sector-rotation').catch(() => ({ sectors: [] }));
  $('sectorRotation').textContent = rot.sectors.slice(0, 5).map(s => `${s.sector} ${fmtPct(s.avgPct30d)}`).join(' · ') || '—';
}

/* =============== Market overview / strips / news =============== */
function chipHtml(c, clickable) {
  return `<div class="chip" ${clickable ? `data-chip="${c.symbol}"` : ''}><div class="chip-sym">${esc(c.label || c.symbol)}</div><div class="chip-price">${c.price != null ? fmtPrice(c.price) : 'unavailable'}</div><div class="chip-pct ${pctClass(c.pct24h)}">${fmtPct(c.pct24h)}</div></div>`;
}
async function renderMarket() {
  try {
    const m = await apiJ('/api/market/overview');
    $('marketAsOf').textContent = `as of ${new Date(m.asOf).toLocaleTimeString()} · ${m.market.label} · breadth over the app universe, not the whole exchange`;
    $('indexStrip').innerHTML = m.indices.map(c => chipHtml(c, false)).join('');
    $('sectorStrip').innerHTML = m.sectors.map(c => chipHtml(c, false)).join('');
    const rows = (arr) => arr.map(r => `<div class="mini-row" data-mv="${r.symbol}"><span><b>${r.symbol}</b></span><span class="${pctClass(r.pct24h)}">${fmtPct(r.pct24h)}</span></div>`).join('') || '<div class="w-sub">—</div>';
    $('moversUp').innerHTML = rows(m.topGainers);
    $('moversDown').innerHTML = rows(m.topLosers);
    $('mostActive').innerHTML = m.mostActive.map(r => `<div class="mini-row" data-mv="${r.symbol}"><span><b>${r.symbol}</b></span><span>${fmtUsd(r.volume24h * (r.price || 0))}</span></div>`).join('') || '<div class="w-sub">—</div>';
    $('breadthBox').innerHTML = `Advancers <b class="pos">${m.breadth.advancers}</b> · Decliners <b class="neg">${m.breadth.decliners}</b> · Flat ${m.breadth.unchanged}<br>` +
      (m.cryptoContext ? `BTC dominance ${m.cryptoContext.btcDominance?.toFixed(1)}% · ETH ${m.cryptoContext.ethDominance?.toFixed(1)}% · total crypto cap ${fmtUsd(m.cryptoContext.totalMarketCapUsd)} (CoinGecko)<br>` : '') +
      (m.fearGreed?.available ? `Fear &amp; Greed: <b>${m.fearGreed.value}</b> (${esc(m.fearGreed.classification)}, alternative.me)` : 'Fear & Greed unavailable');
    $('anomalyBox').innerHTML = m.anomalies.length ? 'Anomaly movers: ' + m.anomalies.map(a => `<b>${a.symbol}</b> (${esc(a.anomalyReason)})`).join(' · ') : 'No anomaly movers flagged this cycle.';
    document.querySelectorAll('[data-mv]').forEach(el => el.addEventListener('click', () => jumpToSymbol(el.dataset.mv)));
    const s = await apiJ('/api/market/strips');
    $('futuresStrip').innerHTML = s.futures.map(c => chipHtml(c, false)).join('');
    $('forexStrip').innerHTML = s.forex.map(c => chipHtml(c, false)).join('');
    $('yieldsStrip').innerHTML = s.yields.map(c => chipHtml(c, false)).join('');
    $('globalStrip').innerHTML = s.global.map(c => chipHtml(c, false)).join('');
  } catch (e) { $('marketAsOf').textContent = 'Market overview unavailable: ' + e.message; }
}
const SENT_WORDS = { bull: ['surge', 'rally', 'gain', 'rise', 'jump', 'record', 'beat', 'upgrade', 'bullish', 'soar', 'approval', 'win'], bear: ['fall', 'drop', ' plunge', 'decline', 'loss', 'miss', 'downgrade', 'bearish', 'crash', 'fear', 'selloff', 'probe', 'ban'] };
function sentiment(title) {
  const t = ' ' + title.toLowerCase() + ' ';
  const b = SENT_WORDS.bull.filter(w => t.includes(w)).length;
  const s = SENT_WORDS.bear.filter(w => t.includes(w)).length;
  return b > s ? ['bull', 'bullish·heuristic'] : s > b ? ['bear', 'bearish·heuristic'] : ['neut', 'neutral·heuristic'];
}
async function renderNews() {
  try {
    const src = $('newsSource').value;
    const data = await apiJ(`/api/market/news${src ? `?source=${encodeURIComponent(src)}` : ''}`);
    $('newsMeta').textContent = `${data.items.length} headlines · sources: ${data.sources.join(', ')}${data.errors.length ? ' · failed: ' + data.errors.join('; ') : ''}`;
    $('newsList').innerHTML = data.items.map(n => {
      const [cls, label] = sentiment(n.title);
      return `<div class="news-item"><a href="${esc(n.url)}" target="_blank" rel="noopener">${esc(n.title)}</a><span class="sent ${cls}">${label}</span><div class="news-meta">${esc(n.source)} · ${n.ts ? new Date(n.ts).toLocaleString() : ''}</div></div>`;
    }).join('') || '<div class="w-sub">No headlines returned by the RSS sources right now.</div>';
  } catch (e) { $('newsMeta').textContent = 'News unavailable: ' + e.message; }
}

/* =============== Analytics =============== */
async function renderAnalytics(force) {
  if (!force && Date.now() - P.analyticsAt < 55_000) return;
  P.analyticsAt = Date.now();
  try {
    const a = await apiJ('/api/analytics');
    const pf = a.portfolio;
    // allocation donut by class
    const cv = $('allocChart'), ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, 220, 220);
    const parts = [['Crypto', a.exposure.cryptoPct, '#f5c542'], ['Stocks', a.exposure.stockPct, '#4da3ff'], ['Cash', a.exposure.cashPct, '#3ddc84']];
    let ang = -Math.PI / 2;
    for (const [, pct, color] of parts) {
      const sweep = (pct / 100) * Math.PI * 2;
      ctx.beginPath(); ctx.moveTo(110, 110); ctx.arc(110, 110, 95, ang, ang + sweep); ctx.closePath(); ctx.fillStyle = color; ctx.fill(); ang += sweep;
    }
    ctx.beginPath(); ctx.arc(110, 110, 55, 0, 7); ctx.fillStyle = '#0b0e13'; ctx.fill();
    ctx.fillStyle = '#e6e9ee'; ctx.font = '13px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(fmtUsd(pf.equity), 110, 114);
    $('allocLegend').innerHTML = parts.map(([n, p, c]) => `<span style="color:${c}">●</span> ${n} ${p.toFixed(1)}%`).join(' · ') + '<br>' + Object.entries(a.allocation.bySector).map(([k, v]) => `${esc(k)}: ${fmtUsd(v)}`).join(' · ');
    // equity curve + drawdown shading (#44)
    const ec = $('equityChart'), ex = ec.getContext('2d');
    ex.clearRect(0, 0, 420, 220);
    const curve = a.curve;
    if (curve.length >= 2) {
      const vals = curve.map(p => p.equity);
      let min = Math.min(...vals), max = Math.max(...vals); if (min === max) { min *= 0.99; max *= 1.01; }
      const X = (i) => 6 + (i / (curve.length - 1)) * 408, Y = (v) => 210 - ((v - min) / (max - min)) * 200;
      let peak = -Infinity;
      ex.fillStyle = 'rgba(255,80,0,0.13)';
      curve.forEach((p, i) => { peak = Math.max(peak, p.equity); if (p.equity < peak) ex.fillRect(X(i) - 2, Y(peak), 4, Y(p.equity) - Y(peak)); });
      ex.strokeStyle = '#00c805'; ex.beginPath();
      curve.forEach((p, i) => i ? ex.lineTo(X(i), Y(p.equity)) : ex.moveTo(X(i), Y(p.equity)));
      ex.stroke();
    } else ex.fillText('Equity curve builds from live-cycle snapshots (one per minute).', 10, 30);
    $('curveStats').textContent = `Snapshots: ${curve.length} · Sharpe ${a.curveStats.sharpe != null ? a.curveStats.sharpe.toFixed(2) : 'n/a'} · Max drawdown ${a.curveStats.maxDrawdownPct?.toFixed(2)}% · ${a.curveStats.note}`;
    const st = a.stats;
    $('statsBox').innerHTML = `Realized P/L <b class="${pctClass(a.realizedPnl)}">${fmtUsd(a.realizedPnl)}</b> · Unrealized <b class="${pctClass(a.unrealizedPnl)}">${fmtUsd(a.unrealizedPnl)}</b><br>
      Closed trades ${st.closedTrades} · Win rate ${st.winRatePct != null ? st.winRatePct.toFixed(1) + '%' : '—'} · Avg win ${st.avgWinPct != null ? fmtPct(st.avgWinPct) : '—'} · Avg loss ${st.avgLossPct != null ? fmtPct(st.avgLossPct) : '—'}<br>
      Best ${st.best ? st.best.symbol + ' ' + fmtUsd(st.best.pnl) : '—'} · Worst ${st.worst ? st.worst.symbol + ' ' + fmtUsd(st.worst.pnl) : '—'}<br>` +
      Object.entries(st.perSource).map(([k, v]) => `${k}: ${v.trades} trades, win ${v.winRatePct.toFixed(0)}%, ${fmtUsd(v.realizedPnl)}`).join('<br>');
    $('riskBox').innerHTML = `Risk meter: <b>${a.risk.label}</b> (${a.risk.score}/100) · largest position ${a.risk.maxWeightPct.toFixed(1)}% of equity · concentration HHI ${a.risk.hhi.toFixed(3)}`;
    $('betaBox').innerHTML = Object.entries(a.betas).map(([s, b]) => `<div class="mini-row"><span><b>${s}</b></span><span>${b != null ? b.toFixed(2) : 'n/a'}</span></div>`).join('') || '<span class="w-sub">No positions.</span>';
    const j = await apiJ('/api/journal');
    $('lotsBox').innerHTML = j.openLots.slice(0, 12).map(l => `<div class="mini-row"><span><b>${l.symbol}</b> ${fmtQty(l.qty)} @ ${fmtPrice(l.price)}</span><span>${fmtTime(l.ts)}</span></div>`).join('') || '<span class="w-sub">No open lots.</span>';
    $('divBox').innerHTML = a.dividends.length ? a.dividends.map(d => `<div class="mini-row"><span><b>${d.symbol}</b></span><span>${d.perShare12m != null ? fmtUsd(d.perShare12m) + '/sh · est ' + fmtUsd(d.estIncome12m) : 'unavailable'}</span></div>`).join('') : '<span class="w-sub">No held stocks.</span>';
    const days = Object.entries(a.dailyPnl).sort((x, y) => (x[0] < y[0] ? -1 : 1)).slice(-35);
    $('dailyHeat').innerHTML = days.map(([d, v]) => `<div class="cell" title="${d}: ${fmtUsd(v)}" style="background:${v >= 0 ? `rgba(0,200,5,${Math.min(1, 0.25 + Math.abs(v) / 50)})` : `rgba(255,80,0,${Math.min(1, 0.25 + Math.abs(v) / 50)})`}">${d.slice(5)}</div>`).join('') || '<span class="w-sub">No realized days yet.</span>';
    renderCorrelation(a.correlation);
  } catch (e) { $('statsBox').textContent = 'Analytics unavailable: ' + e.message; }
}

/* =============== Correlation matrix visual grid (#46) =============== */
function renderCorrelation(corr) {
  const box = $('corrBox');
  if (!box) return;
  const syms = corr ? Object.keys(corr) : [];
  if (syms.length < 2) {
    box.innerHTML = 'Hold <b>2 or more positions</b> and the grid fills in — pairwise correlation needs at least two held assets with overlapping price history. Nothing is estimated from a single holding.';
    return;
  }
  const cell = (v, diag) => {
    if (v == null) return '<td class="corr-na" title="Fewer than 10 overlapping trading days — not enough real history to compute this pair">n/a</td>';
    const a = Math.min(1, Math.abs(v));
    const bg = v >= 0 ? `rgba(0,200,5,${(0.12 + a * 0.55).toFixed(2)})` : `rgba(255,80,0,${(0.12 + a * 0.55).toFixed(2)})`;
    return `<td class="corr-cell${diag ? ' corr-diag' : ''}" style="background:${bg}" title="correlation ${v.toFixed(2)}">${v.toFixed(2)}</td>`;
  };
  box.innerHTML = `<div class="table-wrap corr-wrap"><table class="corr-table"><thead><tr><th></th>${syms.map(s => `<th>${esc(s)}</th>`).join('')}</tr></thead><tbody>` +
    syms.map(a => `<tr><th>${esc(a)}</th>${syms.map(b => cell(corr[a][b], a === b)).join('')}</tr>`).join('') +
    '</tbody></table></div>';
}

/* =============== Alert centre =============== */
async function renderRules() {
  try {
    const { rules, kinds } = await apiJ('/api/alert-rules');
    const sel = $('ruleKind');
    if (!sel.options.length) sel.innerHTML = kinds.map(k => `<option>${k}</option>`).join('');
    $('ruleTable').querySelector('tbody').innerHTML = rules.map(r => `<tr>
      <td>${esc(r.label || r.kind)}</td><td><b>${r.symbol || '(watchlist)'}</b></td><td>${esc(JSON.stringify(r.params))}</td>
      <td>${r.last_fired_ts ? fmtTime(r.last_fired_ts) : '—'}</td>
      <td>${r.active ? 'active' : 'paused'}${r.snoozed_until && r.snoozed_until > Date.now() ? ' · snoozed' : ''}</td>
      <td><button class="btn btn-mini" data-rule-pause="${r.id}" data-active="${r.active}">${r.active ? 'Pause' : 'Resume'}</button>
      <button class="btn btn-mini" data-rule-snooze="${r.id}">Snooze 24h</button>
      <button class="btn btn-mini" data-rule-del="${r.id}">✕</button></td></tr>`).join('');
    $('ruleTable').querySelectorAll('[data-rule-pause]').forEach(b => b.addEventListener('click', async () => { await apiJ(`/api/alert-rules/${b.dataset.rulePause}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: b.dataset.active !== '1' }) }); renderRules(); }));
    $('ruleTable').querySelectorAll('[data-rule-snooze]').forEach(b => b.addEventListener('click', async () => { await apiJ(`/api/alert-rules/${b.dataset.ruleSnooze}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snoozeHours: 24 }) }); renderRules(); }));
    $('ruleTable').querySelectorAll('[data-rule-del]').forEach(b => b.addEventListener('click', async () => { await apiJ(`/api/alert-rules/${b.dataset.ruleDel}`, { method: 'DELETE' }); renderRules(); }));
    const kindsAll = await apiJ('/api/alerts?limit=1').catch(() => null);
    renderAlertHistory();
  } catch {}
}
async function renderAlertHistory() {
  const kind = $('alertKindFilter').value, q = $('alertSearch').value;
  const qs = new URLSearchParams({ limit: 40 }); if (kind) qs.set('kind', kind); if (q) qs.set('q', q);
  const { alerts } = await apiJ(`/api/alerts/search?${qs}`);
  $('alertHistory').innerHTML = alerts.map(a => `<div class="news-item"><span class="news-meta">${fmtTime(a.ts)} · ${esc(a.kind)}${a.symbol ? ' · ' + a.symbol : ''}</span><br>${esc(a.message)}</div>`).join('') || '<div class="w-sub">No alerts match.</div>';
}

/* =============== Journal =============== */
const MISTAKE_TAGS = ['FOMO', 'early exit', 'chased'];
async function renderJournal() {
  try {
    const j = await apiJ('/api/journal');
    const st = j.stats;
    $('journalStats').textContent = `Closed ${st.closedTrades} · win rate ${st.winRatePct != null ? st.winRatePct.toFixed(1) + '%' : '—'} · realized ${fmtUsd(st.realizedPnl)}`;
    $('journalEmpty').classList.toggle('hidden', j.pairs.length > 0);
    $('journalTable').querySelector('tbody').innerHTML = j.pairs.map(p => `<tr>
      <td><b>${p.symbol}</b></td><td>${fmtPrice(p.entryPrice)}<br><span class="w-sub">${fmtTime(p.entryTs)}</span></td>
      <td>${fmtPrice(p.exitPrice)}<br><span class="w-sub">${fmtTime(p.exitTs)}</span></td>
      <td>${fmtQty(p.qty)}</td><td class="${pctClass(p.pnl)}">${fmtUsd(p.pnl)}</td><td class="${pctClass(p.pnlPct)}">${fmtPct(p.pnlPct)}</td>
      <td>${Math.round(p.holdingMs / 3600000)}h</td><td>${p.source}</td>
      <td>${MISTAKE_TAGS.map(t => `<button class="tagbtn ${p.tags.includes(t) ? 'on' : ''}" data-tag="${t}" data-trade="${p.exitTradeId}" data-note="${esc(p.note || '')}">${t}</button>`).join(' ')}</td>
      <td data-jnote="${p.exitTradeId}">${esc(p.note || '＋')}</td>
      <td><button class="btn btn-mini" data-review="${p.exitTradeId}" data-sym="${p.symbol}">Review</button></td></tr>`).join('');
    $('journalTable').querySelectorAll('[data-tag]').forEach(b => b.addEventListener('click', async () => {
      const cur = b.classList.contains('on');
      const j2 = await apiJ('/api/journal');
      const pair = j2.pairs.find(x => x.exitTradeId === Number(b.dataset.trade));
      const tags = new Set(pair?.tags || []);
      cur ? tags.delete(b.dataset.tag) : tags.add(b.dataset.tag);
      await apiJ(`/api/trades/${b.dataset.trade}/note`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: pair?.note || null, tags: [...tags] }) });
      renderJournal();
    }));
    $('journalTable').querySelectorAll('[data-jnote]').forEach(td => td.addEventListener('click', async () => {
      const note = prompt('Journal note for this trade:', '');
      if (note == null) return;
      const j2 = await apiJ('/api/journal');
      const pair = j2.pairs.find(x => x.exitTradeId === Number(td.dataset.jnote));
      await apiJ(`/api/trades/${td.dataset.jnote}/note`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note, tags: pair?.tags || [] }) });
      renderJournal();
    }));
    $('journalTable').querySelectorAll('[data-review]').forEach(b => b.addEventListener('click', async () => {
      const r = await apiJ(`/api/journal/review/${b.dataset.review}`);
      P.reviewMarks = { symbol: r.pair.symbol, entryPrice: r.pair.entryPrice, exitPrice: r.pair.exitPrice };
      state.days = 90;
      document.querySelectorAll('#tfGroup [data-days]').forEach(x => x.classList.toggle('active', Number(x.dataset.days) === 90));
      await jumpToSymbol(r.pair.symbol);
      // v7 restore: in the shell the chart lives in Trade → Chart + Order
      // Ticket — take the user there, or the review markers are invisible.
      if (window.nhrGoto) window.nhrGoto('wChart');
      setTimeout(() => { $('chartFoot').textContent = `Review mode: ${r.pair.symbol} entry ${fmtPrice(r.pair.entryPrice)} → exit ${fmtPrice(r.pair.exitPrice)} (${fmtPct(r.pair.pnlPct)}). Markers on the chart.`; }, 350);
    }));
  } catch {}
}

/* =============== Research tabs =============== */
let rtab = 'options';
async function renderResearch() {
  const sym = state.selected?.symbol;
  $('researchSymbol').textContent = sym || 'select an asset';
  const body = $('researchBody');
  if (!sym) { body.textContent = 'Select an asset first.'; return; }
  const honest = (h) => `<div class="honest"><b>${esc(h.feature || 'Feed')}:</b> ${esc(h.reason || 'Unavailable from free source.')}</div>`;
  try {
    if (rtab === 'options') {
      const o = await apiJ(`/api/market/options/${sym}`);
      body.innerHTML = o.available
        ? `<div class="w-sub">Source: Yahoo Finance · expiries: ${o.expirations.slice(0, 8).join(', ')}</div>` + optTable('Calls', o.calls) + optTable('Puts', o.puts)
        : honest({ feature: 'Options chain', reason: o.reason });
    } else if (rtab === 'earnings') {
      const e = await apiJ('/api/market/earnings');
      body.innerHTML = e.available
        ? (e.rows.filter(r => r.symbol === sym).map(r => `<div class="mini-row"><span>${r.date}</span><span>${esc(r.time || '')} EPS est ${esc(r.epsForecast || '—')}</span></div>`).join('') || '<div class="w-sub">No earnings for this symbol in the next 14 days (Nasdaq calendar).</div>')
        : honest({ feature: 'Earnings calendar', reason: e.reason });
    } else if (rtab === 'events') {
      const e = await apiJ(`/api/market/events/${sym}`);
      body.innerHTML = e.available
        ? `<div class="w-sub">Source: ${esc(e.source)}. ${esc(e.note)}</div><h4>Dividends (1y)</h4>${e.dividends.map(d => `<div class="mini-row"><span>${new Date(d.t).toLocaleDateString()}</span><span>${fmtUsd(d.amount)}</span></div>`).join('') || '<div class="w-sub">None.</div>'}<h4>Splits (1y)</h4>${e.splits.map(s2 => `<div class="mini-row"><span>${new Date(s2.t).toLocaleDateString()}</span><span>${esc(s2.splitRatio || `${s2.numerator}:${s2.denominator}`)}</span></div>`).join('') || '<div class="w-sub">None.</div>'}`
        : honest({ feature: 'Dividends / splits', reason: e.reason });
    } else if (rtab === 'edgar') {
      const info = await apiJ(`/api/market/edgar/${sym}`).catch(() => null);
      if (!info) { body.innerHTML = honest({ feature: 'SEC EDGAR', reason: `No EDGAR-listed company matches ${sym} (crypto or not SEC-registered).` }); return; }
      const ins = await apiJ(`/api/market/insider/${sym}`).catch(() => ({ available: false }));
      body.innerHTML = `<div><b>${esc(info.company)}</b> · CIK ${info.cik} · <a href="${info.filingsUrl}" target="_blank" rel="noopener">All SEC filings (EDGAR)</a> · <a href="${info.browseUrl}" target="_blank" rel="noopener">EDGAR company page</a></div>
        <h4>Recent Form 4 (insider transactions)</h4>` + (ins.available && ins.filings.length
          ? ins.filings.map(f => `<div class="mini-row"><span>Filed ${f.filed} · report ${f.reportDate || '—'}</span><span><a href="${f.url}" target="_blank" rel="noopener">Open filing</a></span></div>`).join('')
          : '<div class="w-sub">No Form 4 filings in the recent EDGAR window for this company.</div>');
    } else if (rtab === 'analyst') {
      body.innerHTML = honest(await apiJ(`/api/market/analyst/${sym}`));
    } else if (rtab === 'short') {
      body.innerHTML = honest(await apiJ(`/api/market/short-interest/${sym}`));
    } else if (rtab === 'ipo') {
      body.innerHTML = honest(await apiJ('/api/market/ipo-calendar'));
    } else if (rtab === 'econ') {
      const e = await apiJ('/api/market/economic-calendar');
      body.innerHTML = (e.available && Array.isArray(e.series))
        ? `<div class="w-sub">Source: ${esc(e.source)} · latest published values (not a forward events calendar)</div>` +
          e.series.map(s => `<div class="mini-row"><span>${esc(s.label)} (${esc(s.id)})</span><span>${s.value} ${esc(s.units || '')} · ${esc(s.date)}</span></div>`).join('')
        : honest({ feature: 'Economic indicators', reason: e.reason });
    } else if (rtab === 'supply') {
      const meta = state.selected;
      if (meta.type !== 'crypto') { body.innerHTML = '<div class="w-sub">Supply/ATH block applies to crypto. This is a stock — see Div/Splits and SEC tabs.</div>'; return; }
      const d = await apiJ(`/api/crypto-detail/${sym}`);
      body.innerHTML = `<div class="mini-row"><span>Circulating supply</span><span>${d.circulatingSupply?.toLocaleString() ?? '—'}</span></div>
        <div class="mini-row"><span>Total / max supply</span><span>${d.totalSupply?.toLocaleString() ?? '—'} / ${d.maxSupply?.toLocaleString() ?? '∞ (none set)'}</span></div>
        <div class="mini-row"><span>All-time high</span><span>${fmtPrice(d.ath)} (${d.athDate ? new Date(d.athDate).toLocaleDateString() : '—'})</span></div>
        <div class="mini-row"><span>Distance from ATH</span><span class="${pctClass(d.athChangePct)}">${fmtPct(d.athChangePct)}</span></div>
        <div class="mini-row"><span>Market-cap rank</span><span>#${d.marketCapRank ?? '—'}</span></div>
        <div class="w-sub">Source: CoinGecko coin detail.</div>`;
    } else if (rtab === 'checklist') {
      const c = await apiJ(`/api/checklist/${sym}`);
      const th = await apiJ(`/api/positions/${sym}/thesis`);
      body.innerHTML = c.items.map(i => `<label style="display:block;margin:4px 0"><input type="checkbox" data-check="${esc(i.item)}" ${i.checked ? 'checked' : ''}> ${esc(i.item)}</label>`).join('') +
        `<h4>Position thesis / notes</h4><textarea id="thesisBox" rows="3" style="width:100%">${esc(th.thesis || '')}</textarea><button class="btn btn-mini" id="thesisSave">Save thesis</button>`;
      body.querySelectorAll('[data-check]').forEach(cb => cb.addEventListener('change', () => post(`/api/checklist/${sym}`, { item: cb.dataset.check, checked: cb.checked })));
      body.querySelector('#thesisSave').addEventListener('click', async () => { await apiJ(`/api/positions/${sym}/thesis`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ thesis: $('thesisBox').value }) }); });
    } else if (rtab === 'compare') {
      body.innerHTML = `<div class="wl-tools"><input id="cmpA" value="${sym}"><input id="cmpB" placeholder="Compare with…"><button class="btn btn-mini" id="cmpGo">Compare</button></div><div id="cmpOut"></div>`;
      body.querySelector('#cmpGo').addEventListener('click', async () => {
        const r = await apiJ(`/api/compare?a=${encodeURIComponent($('cmpA').value)}&b=${encodeURIComponent($('cmpB').value)}`);
        const row = (label, va, vb) => `<tr><td>${label}</td><td>${va}</td><td>${vb}</td></tr>`;
        $('cmpOut').innerHTML = `<table><thead><tr><th></th><th>${r.a.symbol}</th><th>${r.b.symbol}</th></tr></thead><tbody>
          ${row('Price', fmtPrice(r.a.price), fmtPrice(r.b.price))}
          ${row('24h', fmtPct(r.a.pct24h), fmtPct(r.b.pct24h))}${row('7d', fmtPct(r.a.pct7d), fmtPct(r.b.pct7d))}${row('30d', fmtPct(r.a.pct30d), fmtPct(r.b.pct30d))}
          ${row('Volume 24h', r.a.volume24h?.toLocaleString() ?? '—', r.b.volume24h?.toLocaleString() ?? '—')}
          ${row('Market cap', r.a.marketCap ? fmtUsd(r.a.marketCap) : '—', r.b.marketCap ? fmtUsd(r.b.marketCap) : '—')}
          ${row('RSI', r.a.rsi?.toFixed(0) ?? '—', r.b.rsi?.toFixed(0) ?? '—')}
          ${row('Sector / category', esc(r.a.sector || r.a.category || '—'), esc(r.b.sector || r.b.category || '—'))}
          </tbody></table><div class="w-sub">Sources: ${esc(r.a.source || '')} / ${esc(r.b.source || '')} · as of ${new Date(r.asOf).toLocaleTimeString()}</div>`;
      });
    }
  } catch (e) { body.innerHTML = `<div class="honest">${esc(e.message)}</div>`; }
  function optTable(name, rows) {
    return `<h4>${name}</h4><div class="table-wrap"><table><thead><tr><th>Strike</th><th>Last</th><th>Bid</th><th>Ask</th><th>IV %</th><th>OI</th></tr></thead><tbody>${(rows || []).slice(0, 15).map(o => `<tr><td>${o.strike}</td><td>${o.last ?? '—'}</td><td>${o.bid ?? '—'}</td><td>${o.ask ?? '—'}</td><td>${o.iv?.toFixed(1) ?? '—'}</td><td>${o.openInterest ?? '—'}</td></tr>`).join('')}</tbody></table></div>`;
  }
}

/* =============== Accounts / freshness =============== */
async function renderAccounts() {
  try {
    const { accounts } = await apiJ('/api/accounts');
    $('accountSwitcher').innerHTML = accounts.map(a => `<option value="${a.id}" ${a.active ? 'selected' : ''}>${esc(a.name)} · ${fmtUsd(a.starting_cash)}</option>`).join('');
    const led = await apiJ('/api/accounts/ledger?limit=30');
    $('ledgerTable').querySelector('tbody').innerHTML = led.entries.map(e => `<tr><td>${fmtTime(e.ts)}</td><td>${esc(e.kind)}</td><td class="${pctClass(e.amount)}">${fmtUsd(e.amount)}</td><td>${esc(e.note || '')}</td></tr>`).join('');
  } catch {}
}
async function renderFreshness() {
  try {
    const f = await apiJ('/api/freshness');
    const h = await apiJ('/api/health');
    const feedRow = (name, x) => `<div class="mini-row"><span><b>${name}</b></span><span>${x.ok == null ? 'not tried yet' : x.ok ? 'OK · last success ' + new Date(x.lastOk).toLocaleTimeString() : 'ERROR: ' + esc(x.lastError || '')}</span></div>`;
    $('freshBox').innerHTML = `Server cycle: ${f.live ? '<b class="pos">LIVE</b>' : '<b class="neg">STALE</b>'} · last cycle ${f.lastCycleTs ? new Date(f.lastCycleTs).toLocaleTimeString() + ` (${f.cycleAgeSec}s ago)` : 'never'} · SSE clients ${f.sseClients} · last scan ${h.lastScanTs ? new Date(h.lastScanTs).toLocaleTimeString() : '—'}<br>` +
      Object.entries(f.feeds).map(([k, v]) => feedRow(k, v)).join('') +
      `<div style="margin-top:6px">${esc(f.note)}</div>
       <div style="margin-top:8px">Theme <button class="btn btn-mini" id="themeBtn">dark / light</button> Density <button class="btn btn-mini" id="densityBtn">comfortable / compact</button></div>`;
    $('themeBtn').addEventListener('click', toggleTheme);
    $('densityBtn').addEventListener('click', toggleDensity);
  } catch {}
}

/* =============== Theme + density (#100) — shared by the Freshness Centre
   copies and the Account → Settings copies (v7 restore: settings home) == */
function toggleTheme() { document.body.classList.toggle('light'); localStorage.setItem('nhr-light', document.body.classList.contains('light') ? '1' : ''); drawProChart(); }
function toggleDensity() { document.body.classList.toggle('compact'); localStorage.setItem('nhr-compact', document.body.classList.contains('compact') ? '1' : ''); }
window.nhrToggleTheme = toggleTheme; window.nhrToggleDensity = toggleDensity;

/* =============== SSE live + fallback (#1) =============== */
function connectStream() {
  const pill = $('livePill');
  try {
    const es = new EventSource('/api/stream');
    es.addEventListener('tick', (e) => {
      const d = JSON.parse(e.data);
      P.lastTick = Date.now();
      pill.textContent = `● LIVE ${new Date(d.ts).toLocaleTimeString()}`;
      pill.classList.remove('stale');
      if (typeof loadPortfolio === 'function') loadPortfolio();
      if (typeof loadTrades === 'function') loadTrades();
      renderOrders(); renderWatchlistView(); renderAnalytics(false);
      if (state.selected) refreshSpread();
    });
    es.addEventListener('alerts', (e) => {
      const fired = JSON.parse(e.data);
      if (localStorage.getItem('nhr-alert-sound') === '1') { try { const ac = new AudioContext(); const o = ac.createOscillator(); o.connect(ac.destination); o.frequency.value = 880; o.start(); o.stop(ac.currentTime + 0.15); } catch {} }
      if (localStorage.getItem('nhr-alert-notify') === '1' && window.Notification?.permission === 'granted') {
        fired.forEach(f => new Notification('Nexus Hood Rally alert', { body: f.message }));
      }
      if (typeof loadAlerts === 'function') loadAlerts();
      renderAlertHistory();
    });
    es.addEventListener('fills', () => { renderOrders(); if (typeof loadTrades === 'function') loadTrades(); });
    es.onerror = () => { pill.textContent = '● STALE — reconnecting / polling'; pill.classList.add('stale'); };
  } catch { pill.textContent = '● POLLING (SSE unavailable)'; pill.classList.add('stale'); }
  setInterval(() => { // freshness watchdog + polling fallback
    if (Date.now() - P.lastTick > 150_000) { $('livePill').textContent = '● STALE — polling'; $('livePill').classList.add('stale'); renderOrders(); }
  }, 30_000);
}

/* =============== Command palette + shortcuts + layouts (#96-98) =============== */
const FEATURE_JUMPS = [
  ['Gizmo — operator dashboard', 'wGizmo'],
  ['Chart + Order Ticket', 'wChart'], ['Trade panel', 'wTrade'], ['Positions', 'wPositions'], ['Working Orders', 'wOrders'],
  ['Journal & Trade Log', 'wJournal'], ['Trade Log', 'wLog'],
  ['Utility Board (graded picks)', 'wUtility'], ['Meme Spotlight', 'wSpotlight'], ['Screener', 'wScreener'],
  ['Market Data / Research tabs', 'wResearch'], ['Analytics', 'wAnalytics'], ['Agent Suggestions', 'wSuggest'],
  ['Watchlists', 'wWatchPro'], ['Universe Watchlist', 'wWatch'], ['Alert Centre', 'wAlertCentre'],
  ['Your Picks scoreboard', 'wPicks'], ['Alerts Feed', 'wAlertsFeed'],
  ['Market Overview', 'wMarket'], ['Futures · Forex · Yields · Global', 'wStrips'], ['Scanner (under-5¢ climbers)', 'wScanner'], ['News', 'wNews'],
  ['Account Summary', 'wAccount'], ['Accounts & Cash Ledger', 'wAccounts'], ['Settings', 'wSettings'], ['Freshness Centre', 'wFreshness'],
];
async function openPalette() {
  $('paletteModal').classList.remove('hidden');
  const input = $('paletteInput'); input.value = ''; input.focus();
  const uni = await apiJ('/api/universe');
  const render = (q) => {
    const items = [];
    for (const a of uni.assets) if (!q || a.symbol.includes(q) || a.name.toUpperCase().includes(q)) items.push({ label: `${a.symbol} — ${a.name}`, run: () => jumpToSymbol(a.symbol) });
    // v10: any-ticker lookup — a plausible ticker with no universe match can
    // still be resolved live as a US-listed stock.
    if (q && /^[A-Z0-9][A-Z0-9.\-]{0,11}$/.test(q) && !uni.assets.some(a => a.symbol === q)) {
      items.unshift({ label: `Look up ${q} — any US-listed stock (live validation)`, run: () => jumpToSymbol(q) });
    }
    for (const [label, id] of FEATURE_JUMPS) if (!q || label.toUpperCase().includes(q)) items.push({ label: `Go to: ${label}`, run: () => window.nhrGoto && window.nhrGoto(id) });
    $('paletteList').innerHTML = items.slice(0, 14).map((it, i) => `<div class="palette-item" data-pi="${i}">${esc(it.label)}</div>`).join('');
    $('paletteList').querySelectorAll('[data-pi]').forEach(el => el.addEventListener('click', () => { items[Number(el.dataset.pi)].run(); $('paletteModal').classList.add('hidden'); }));
    input.onkeydown = (e) => { if (e.key === 'Enter' && items[0]) { items[0].run(); $('paletteModal').classList.add('hidden'); } };
  };
  render('');
  input.oninput = () => render(input.value.trim().toUpperCase());
}
function initProUi() {
  buildChartControls(); buildTicket();
  // v7: theme/density also live in Account → Settings (their settings home)
  $('themeBtnSettings')?.addEventListener('click', toggleTheme);
  $('densityBtnSettings')?.addEventListener('click', toggleDensity);
  if (localStorage.getItem('nhr-light')) document.body.classList.add('light');
  if (localStorage.getItem('nhr-compact')) document.body.classList.add('compact');
  $('paletteBtn').addEventListener('click', openPalette);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
    if (e.key === 'Escape') $('paletteModal').classList.add('hidden');
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
    if (typing || e.ctrlKey || e.metaKey) return;
    const tf = { 1: 1, 2: 7, 3: 30, 4: 90, 5: 180, 6: 365 }[e.key];
    if (tf) { state.days = tf; document.querySelectorAll('#tfGroup [data-days]').forEach(b => b.classList.toggle('active', Number(b.dataset.days) === tf)); proLoadChart(); }
    if (e.key.toLowerCase() === 'c') { state.candleMode = !state.candleMode; proLoadChart(); }
  });
  /* v6: the v3 layout presets (All/Trading/Research/Minimal) are RETIRED.
     They existed to tame one long scrolling page; the app shell replaces
     them — Trade/Research sections cover the Trading/Research presets,
     the persistent top bar + side-menu account block cover Minimal's
     account strip, and every widget stays reachable via side menu + tabs,
     which covers All. The 'nhr-layout' localStorage key is no longer read. */

  // watchlist wiring
  $('wlSelect').addEventListener('change', () => { P.wlId = Number($('wlSelect').value); renderWatchlistView(); });
  $('wlNewBtn').addEventListener('click', async () => { const name = prompt('Watchlist name:'); if (name) { await post('/api/watchlists', { name }); renderWatchlists(); } });
  $('wlDelBtn').addEventListener('click', async () => { if (P.wlId && confirm('Delete this watchlist?')) { await apiJ(`/api/watchlists/${P.wlId}`, { method: 'DELETE' }); P.wlId = null; renderWatchlists(); } });
  $('wlAddBtn').addEventListener('click', async () => { const s = $('wlAddSymbol').value.trim().toUpperCase(); if (s) { await post(`/api/watchlists/${P.wlId}/items`, { symbol: s }); $('wlAddSymbol').value = ''; renderWatchlists(); } });
  $('wlImportBtn').addEventListener('click', async () => { const text = prompt('Paste symbols (comma/space/newline separated):'); if (text) { const r = await post(`/api/watchlists/${P.wlId}/import`, { text }); alert(`Added: ${r.added.join(', ') || 'none'} · skipped (not in universe): ${r.skipped.join(', ') || 'none'}`); renderWatchlists(); } });
  $('wlExportBtn').addEventListener('click', async () => { const res = await fetch(`/api/watchlists/${P.wlId}/export`); const text = await res.text(); prompt('Copy your watchlist:', text); });
  $('wlColsToggle').addEventListener('change', (e) => $('wlColPicker').classList.toggle('hidden', !e.target.checked));

  // screener wiring
  $('scrRunBtn').addEventListener('click', () => runScreener());
  $('scrPreset').addEventListener('change', (e) => {
    const p = ($('scrPreset')._presets || []).find(x => String(x.id) === e.target.value);
    if (p) runScreener(p.params);
  });
  $('scrSaveBtn').addEventListener('click', async () => { const name = prompt('Preset name:'); if (name) { await post('/api/screener/presets', { name, params: screenerParams() }); renderScreenerPresets(); } });
  $('scrCsvBtn').addEventListener('click', () => { const qs = new URLSearchParams(Object.entries(screenerParams()).filter(([, x]) => x !== undefined && x !== '')); window.open(`/api/screener/export.csv?${qs}`, '_blank'); });

  // research tabs
  document.querySelectorAll('[data-rtab]').forEach(b => b.addEventListener('click', () => {
    document.querySelectorAll('[data-rtab]').forEach(x => x.classList.remove('active'));
    b.classList.add('active'); rtab = b.dataset.rtab; renderResearch();
  }));

  // alerts wiring
  $('ruleTemplate').addEventListener('change', (e) => {
    const t = e.target.value;
    if (t === 'breakout') { $('ruleKind').value = 'price_above'; }
    if (t === 'dip') { $('ruleKind').value = 'price_below'; }
    if (t === 'mover') { $('ruleKind').value = 'pct24h_move'; $('ruleValue').value = 15; }
    if (t === 'volspike') { $('ruleKind').value = 'volume_spike'; $('ruleValue').value = 2; }
  });
  $('ruleAddBtn').addEventListener('click', async () => {
    const kind = $('ruleKind').value, sym = $('ruleSymbol').value.trim().toUpperCase() || state.selected?.symbol;
    const v = Number($('ruleValue').value);
    const params = {};
    if (kind === 'price_above' || kind === 'price_below') params.price = v;
    if (kind === 'pct24h_move') params.pct = v || 10;
    if (kind === 'volume_spike') params.multiple = v || 2;
    if (kind === 'indicator_cross') { params.period = v || 20; params.direction = 'above'; }
    if (kind === 'earnings_within') params.days = v || 7;
    try { await post('/api/alert-rules', { kind, symbol: sym, params }); renderRules(); } catch (err) { alert(err.message); }
  });
  $('alertSearchBtn').addEventListener('click', renderAlertHistory);
  $('alertSound').checked = localStorage.getItem('nhr-alert-sound') === '1';
  $('alertSound').addEventListener('change', (e) => localStorage.setItem('nhr-alert-sound', e.target.checked ? '1' : ''));
  $('alertNotify').addEventListener('change', async (e) => { if (e.target.checked && window.Notification) await Notification.requestPermission(); localStorage.setItem('nhr-alert-notify', e.target.checked ? '1' : ''); });
  $('alertDigest').addEventListener('change', async (e) => { await apiJ('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alertDigest: e.target.checked }) }); });

  // journal wiring
  $('journalCsvBtn').addEventListener('click', () => window.open('/api/journal/export.csv', '_blank'));
  $('journalPrintBtn').addEventListener('click', () => window.print());
  $('journalImportBtn').addEventListener('click', () => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.csv';
    inp.onchange = async () => {
      const text = await inp.files[0].text();
      const r = await post('/api/journal/import', { csv: text });
      alert(`Imported ${r.imported} trades. Errors: ${r.errors.join('; ') || 'none'}`);
      renderJournal(); loadPortfolio(); loadTrades();
    };
    inp.click();
  });

  // analytics wiring
  $('benchBtn').addEventListener('click', async () => {
    const b = await apiJ(`/api/analytics/benchmark?days=${state.days === 1 ? 7 : state.days}`);
    $('benchBox').innerHTML = `S&amp;P 500 ${state.days}D: <b class="${pctClass(b.benchmarkReturnPct)}">${fmtPct(b.benchmarkReturnPct)}</b> · Portfolio (snapshot curve): <b class="${pctClass(b.portfolioReturnPct)}">${b.portfolioReturnPct != null ? fmtPct(b.portfolioReturnPct) : 'not enough snapshots yet'}</b> <span class="w-sub">source: Yahoo Finance ^GSPC</span>`;
  });
  $('weeklyBtn').addEventListener('click', async () => {
    const w = await apiJ('/api/reports/weekly');
    const box = $('weeklyBox'); box.classList.remove('hidden');
    box.innerHTML = `<h4>Weekly performance report (auto)</h4>Trades executed ${w.tradesExecuted} (${w.buys} buys / ${w.sells} sells) · closed ${w.closedTrades} · realized ${fmtUsd(w.realizedPnl)} · win rate ${w.winRatePct != null ? w.winRatePct.toFixed(1) + '%' : '—'} · equity ${w.equityStart != null ? fmtUsd(w.equityStart) + ' → ' + fmtUsd(w.equityEnd) + ' (' + fmtPct(w.equityChangePct) + ')' : 'needs snapshots'} · by source: ${w.bySource.map(s => `${s.source} ${s.trades}`).join(' · ')}<br><span class="w-sub">${esc(w.note)}</span>`;
  });
  $('equityCsvBtn').addEventListener('click', () => window.open('/api/analytics/equity.csv', '_blank'));
  $('whatIfBtn').addEventListener('click', async () => {
    const r = await post('/api/analytics/whatif', { pct: Number($('whatIfPct').value), useBeta: $('whatIfBeta').checked });
    $('whatIfOut').textContent = `Shock ${r.shockPct}%${r.useBeta ? ' (beta-adjusted)' : ''}: equity ${fmtUsd(r.equityNow)} → ${fmtUsd(r.equityShocked)} (${fmtUsd(r.impactUsd)}, ${fmtPct(r.impactPct)})`;
  });

  // news wiring
  $('newsSource').addEventListener('change', renderNews);

  // accounts wiring
  $('accountSwitcher').addEventListener('change', async (e) => {
    await post('/api/accounts/switch', { id: Number(e.target.value) });
    loadPortfolio(); loadTrades(); renderOrders(); renderJournal(); renderAccounts(); P.analyticsAt = 0; renderAnalytics(true);
  });
  $('newAcctBtn').addEventListener('click', async () => {
    try { await post('/api/accounts', { name: $('newAcctName').value, startingCash: Number($('newAcctCash').value) }); renderAccounts(); }
    catch (e) { alert(e.message); }
  });
  $('depositBtn').addEventListener('click', async () => { await post('/api/accounts/cash', { amount: Number($('cashAmt').value), kind: 'deposit' }); renderAccounts(); loadPortfolio(); });
  $('withdrawBtn').addEventListener('click', async () => { try { await post('/api/accounts/cash', { amount: Number($('cashAmt').value), kind: 'withdraw' }); } catch (e) { alert(e.message); } renderAccounts(); loadPortfolio(); });
  $('freshBtn').addEventListener('click', renderFreshness);

  // wrap selectAsset: recent rail + research refresh + spread estimate
  const origSelect = window.selectAsset;
  window.selectAsset = (asset, opts) => {
    origSelect(asset, opts);
    post('/api/recent', { symbol: asset.symbol }).catch(() => {});
    $('researchSymbol').textContent = asset.symbol;
    renderResearch();
    refreshSpread();
    P._extras = null;
  };
}

/* =============== Pro boot =============== */
window.addEventListener('load', () => {
  setTimeout(async () => {
    try {
      initProUi();
      connectStream();
      await renderMarket();
      await renderWatchlists();
      await renderScreenerPresets();
      runScreener({ preset: undefined, sort: 'pct30d' }).catch(() => {});
      await renderOrders();
      await renderAnalytics(true);
      await renderRules();
      await renderJournal();
      await renderNews();
      await renderAccounts();
      await renderFreshness();
      if (state.selected) { renderResearch(); refreshSpread(); }
      setInterval(renderMarket, 180_000);
      setInterval(renderNews, 300_000);
      setInterval(renderFreshness, 60_000);
    } catch (e) { console.error('[pro] boot failed', e); }
  }, 600);
});
