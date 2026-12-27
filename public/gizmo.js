'use strict';
/* ================= v8 Gizmo operator dashboard =================
   Jeff's view of the operator: mandate + countdown, equity hero with the
   live curve, open positions with Gizmo's own thesis/invalidation and the
   bracket meter, working orders, the watch list with stances, the rules,
   and the decision log. All data comes from /api/gizmo (the real book +
   the operator log) — nothing is rendered that the server didn't send.
   Live via the same SSE stream as the rest of the app. */
const GZ = { data: null, lastEquity: null, lastFetch: 0, fetching: false };

async function gzRefresh(force) {
  if (GZ.fetching || (!force && Date.now() - GZ.lastFetch < 15_000)) return;
  GZ.fetching = true;
  try {
    const d = await api('/api/gizmo');
    GZ.data = d; GZ.lastFetch = Date.now();
    gzRender(d);
  } catch (e) {
    const note = $('gzMandateNote');
    if (note) note.textContent = 'Operator dashboard unavailable: ' + e.message;
  } finally { GZ.fetching = false; }
}

function gzCountdown() {
  const d = GZ.data; if (!d) return;
  const ms = Math.max(0, d.mandate.targetTs - Date.now());
  const days = Math.floor(ms / 86_400_000);
  const hh = String(Math.floor(ms / 3_600_000) % 24).padStart(2, '0');
  const mm = String(Math.floor(ms / 60_000) % 60).padStart(2, '0');
  const ss = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  $('gzCountdown').textContent = `${days} days · ${hh}:${mm}:${ss} left`;
  $('gzProgressFill').style.width = d.mandate.progressPct.toFixed(1) + '%';
}

function gzRender(d) {
  const b = d.book, m = d.mandate;
  $('gzMandateNote').textContent = m.note || `${m.operator} is operating this book under the mandate Jeff set on Dec 26, 2026.`;
  $('gzCountdownSub').textContent = `of the run elapsed · final report ${new Date(m.targetTs).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
  gzCountdown();

  // equity hero (+ tick flash when the number moves)
  const eq = $('gzEquity');
  eq.textContent = fmtUsd(b.equity);
  if (GZ.lastEquity != null && b.equity !== GZ.lastEquity) {
    eq.classList.remove('tick-up', 'tick-down'); void eq.offsetWidth;
    eq.classList.add(b.equity > GZ.lastEquity ? 'tick-up' : 'tick-down');
  }
  GZ.lastEquity = b.equity;
  const dayBit = b.dayChangePct != null ? ` · today <span class="${pctClass(b.dayChangePct)}">${fmtPct(b.dayChangePct)}</span>` : '';
  $('gzPnl').innerHTML = `<span class="${pctClass(b.totalPnlUsd)}">${fmtUsd(b.totalPnlUsd)} (${fmtPct(b.totalReturnPct)})</span> <span class="w-sub">vs the $1,000 start</span>${dayBit}`;
  $('gzCash').textContent = `${fmtUsd(b.cash)} (${b.equity ? (b.cash / b.equity * 100).toFixed(1) : '0.0'}%)`;
  $('gzDeployed').textContent = `${fmtUsd(b.positionsValue)} (${b.deployedPct.toFixed(1)}%)`;
  $('gzSplitCash').style.width = (b.equity ? (b.cash / b.equity * 100) : 100) + '%';
  $('gzSplitDep').style.width = b.deployedPct + '%';
  gzDrawCurve(d.curve, m.startEquity);

  // status dot: on when the operator has skin in the game, pulsing while
  // the server cycle is fresh.
  const dot = $('gizmoDot');
  const active = d.positions.length > 0 || d.workingOrders.length > 0;
  dot.classList.toggle('on', active);
  dot.classList.toggle('pulse', active && !!d.activity.liveNow);
  $('gizmoBtn').title = active
    ? `Gizmo — operator dashboard · ${d.positions.length} open position(s), ${d.workingOrders.length} working order(s)`
    : 'Gizmo — operator dashboard · book is all cash right now';

  gzRenderPositions(d);
  gzRenderOrders(d);
  gzRenderWatching(d);
  $('gzRules').innerHTML = d.rules.map(r => `<div>${esc(r)}</div>`).join('') || '<div class="w-sub">No rules on file.</div>';
  $('gzLog').innerHTML = d.log.map(e => `<div class="gz-log-item">
      <h4>${esc(e.title)}<span class="gz-kind ${esc(e.kind)}">${esc(e.kind)}</span></h4>
      <div class="gz-log-when">${new Date(e.ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div>
      <p>${esc(e.body)}</p></div>`).join('') || '<div class="gz-empty">No operator decisions logged yet.</div>';
}

function gzRenderPositions(d) {
  $('gzPosMeta').textContent = d.positions.length
    ? `${d.positions.length} open · ${fmtUsd(d.book.positionsValue)} deployed`
    : 'all cash';
  if (!d.positions.length) {
    $('gzPositions').innerHTML = `<div class="gz-empty">No open positions right now — the book is all cash. Gizmo opens a scout or a graded position only when the board earns it; cash is a position too.</div>`;
    return;
  }
  $('gzPositions').innerHTML = d.positions.map(p => {
    const { takeProfit: tp, stopLoss: sl } = p.bracket || {};
    let meter = '';
    if (tp?.price && sl?.price && p.currentPrice) {
      const span = tp.price - sl.price;
      const at = Math.max(0, Math.min(100, ((p.currentPrice - sl.price) / span) * 100));
      const entryAt = Math.max(0, Math.min(100, ((p.avgCost - sl.price) / span) * 100));
      meter = `<div class="gz-meter"><div class="gz-meter-fill" style="width:${at.toFixed(1)}%"></div>
          <div class="gz-meter-entry" style="left:${entryAt.toFixed(1)}%" title="Entry ${fmtPrice(p.avgCost)}"></div>
          <div class="gz-meter-dot" style="left:${at.toFixed(1)}%"></div></div>
        <div class="gz-meter-labels"><span class="sl">STOP ${fmtPrice(sl.price)} (${fmtPct(sl.distPct)})</span><span>entry ${fmtPrice(p.avgCost)}</span><span class="tp">TARGET ${fmtPrice(tp.price)} (${fmtPct(tp.distPct)})</span></div>`;
    } else {
      meter = `<div class="w-sub" style="margin-top:6px">No live bracket legs found for this position on the book right now.</div>`;
    }
    // v9: governance tag from the position's own source field — OPERATOR
    // positions are bracket/operator-managed only; AGENT positions are the
    // house agent's own. 'manual' (Jeff's UI trades) gets no chip.
    const tag = p.source === 'operator'
      ? '<span class="gz-tag gz-tag-op" title="Opened by the operator (Gizmo) — the house agent never exits this position">OPERATOR</span>'
      : (p.source === 'agent' || p.source === 'graded-pick')
        ? `<span class="gz-tag gz-tag-agent" title="Opened by the house agent (${esc(p.source)}) — agent rules manage it">AGENT</span>`
        : '';
    return `<div class="gz-pos">
      <div class="gz-pos-head"><div class="gz-pos-sym">${esc(p.symbol)} <span>${esc(p.name || '')}</span> ${tag}</div>
      <div class="gz-pos-pl ${pctClass(p.pnlPct)}">${p.pnlPct != null ? fmtPct(p.pnlPct) : '—'}${p.pnlUsd != null ? ` · ${fmtUsd(p.pnlUsd)}` : ''}</div></div>
      <div class="gz-pos-nums"><span>Units <b>${fmtQty(p.qty)}</b></span><span>Entry <b>${fmtPrice(p.avgCost)}</b></span><span>Now <b>${p.currentPrice != null ? fmtPrice(p.currentPrice) : '—'}</b>${p.stale ? ' <span class="neg">(stale)</span>' : ''}</span><span>Value <b>${fmtUsd(p.value)}</b></span></div>
      ${meter}
      <div class="gz-thesis"><b>MY THESIS</b>${p.thesis ? esc(p.thesis) : 'No written thesis on file for this position.'}</div>
      ${p.invalidation ? `<div class="gz-thesis inv"><b>WHAT PROVES ME WRONG</b>${esc(p.invalidation)}</div>` : ''}
    </div>`;
  }).join('');
}

function gzRenderOrders(d) {
  if (!d.workingOrders.length) {
    $('gzOrders').innerHTML = `<div class="w-sub">No working orders on this book right now.</div>`;
    return;
  }
  $('gzOrders').innerHTML = d.workingOrders.map(o => {
    const px = o.type === 'limit' ? o.limitPrice : o.stopPrice;
    return `<div class="gz-order"><span><b>${esc(o.symbol)}</b> ${esc(o.side)} ${esc(o.type)}${o.ocoGroup ? ' · OCO' : ''}${o.parentId ? ` · bracket leg of #${o.parentId}` : ''}</span>
      <span class="w-sub">${fmtQty(o.qty)}${px ? ' @ ' + fmtPrice(px) : ''} · ${esc(o.status)}</span></div>`;
  }).join('');
}

function gzRenderWatching(d) {
  if (d.boardError) { $('gzWatching').innerHTML = `<div class="gz-empty">${esc(d.boardError)}</div>`; return; }
  if (!d.watching.length) { $('gzWatching').innerHTML = `<div class="gz-empty">The Utility Board has no qualifying names to watch right now.</div>`; return; }
  $('gzWatching').innerHTML = d.watching.map(w => `<div class="gz-watch-row">
      <div class="gz-grade">${esc(w.grade)}<div class="w-sub">${w.gradeScore}</div></div>
      <div class="gz-watch-main"><b>${esc(w.symbol)}</b> <span class="w-sub">${w.price != null ? fmtPrice(w.price) : '—'} · ${esc(w.recommendation || '')}</span>
      <div class="stance">${esc(w.stance)}</div></div></div>`).join('')
    + (d.boardNote ? `<div class="w-sub" style="margin-top:8px">${esc(d.boardNote)}</div>` : '');
}

/* Equity curve: the app's real snapshots, drawn big — cyan line with a
   holographic fill and the $1,000 start as a dashed baseline. With fewer
   than 2 snapshots there is no curve to draw and we say so. */
function gzDrawCurve(curve, startEquity) {
  const cv = $('gzCurve'); if (!cv) return;
  const note = $('gzCurveNote');
  if (!curve || curve.length < 2) {
    note.textContent = 'Equity curve builds from live-cycle snapshots (one per minute) — not enough snapshots yet to draw it honestly.';
    const ctx = cv.getContext('2d'); ctx.clearRect(0, 0, cv.width, cv.height);
    return;
  }
  const w = cv.clientWidth || 640, h = 190, dpr = window.devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr;
  const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const vals = curve.map(p => p.equity);
  let min = Math.min(...vals, startEquity), max = Math.max(...vals, startEquity);
  if (min === max) { min *= 0.999; max *= 1.001; }
  const pad = (max - min) * 0.12; min -= pad; max += pad;
  const X = (i) => 8 + (i / (curve.length - 1)) * (w - 16);
  const Y = (v) => (h - 22) - ((v - min) / (max - min)) * (h - 36);
  // start baseline
  ctx.strokeStyle = 'rgba(255,255,255,.28)'; ctx.setLineDash([5, 5]); ctx.beginPath();
  ctx.moveTo(8, Y(startEquity)); ctx.lineTo(w - 8, Y(startEquity)); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(255,255,255,.45)'; ctx.font = '10px sans-serif'; ctx.fillText('$1,000 start', 10, Y(startEquity) - 4);
  // area fill
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(34,211,238,.30)'); grad.addColorStop(1, 'rgba(34,211,238,.02)');
  ctx.beginPath();
  curve.forEach((p, i) => i ? ctx.lineTo(X(i), Y(p.equity)) : ctx.moveTo(X(i), Y(p.equity)));
  ctx.lineTo(X(curve.length - 1), h - 14); ctx.lineTo(X(0), h - 14); ctx.closePath();
  ctx.fillStyle = grad; ctx.fill();
  // line with glow
  ctx.beginPath();
  curve.forEach((p, i) => i ? ctx.lineTo(X(i), Y(p.equity)) : ctx.moveTo(X(i), Y(p.equity)));
  ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 2; ctx.shadowColor = 'rgba(34,211,238,.55)'; ctx.shadowBlur = 9; ctx.stroke();
  ctx.shadowBlur = 0;
  const last = curve[curve.length - 1];
  ctx.beginPath(); ctx.arc(X(curve.length - 1), Y(last.equity), 3.5, 0, 7); ctx.fillStyle = '#2dd4bf'; ctx.fill();
  note.textContent = `${curve.length} snapshots · ${new Date(curve[0].ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} → now · peak ${fmtUsd(Math.max(...vals))} · low ${fmtUsd(Math.min(...vals))}`;
}

/* Wiring: the button jumps through the shell like everything else; the
   dashboard refreshes on the shared SSE stream (ticks throttled, fills
   immediate), and the countdown ticks every second. */
document.getElementById('gizmoBtn')?.addEventListener('click', () => {
  if (window.nhrGoto) window.nhrGoto('wGizmo');
  setTimeout(() => gzRefresh(true), 60);
});
document.querySelector('.sm-item[data-section="gizmo"]')?.addEventListener('click', () => setTimeout(() => gzRefresh(true), 60));
try {
  const es = new EventSource('/api/stream');
  es.addEventListener('tick', () => gzRefresh(false));
  es.addEventListener('fills', () => gzRefresh(true));
} catch { /* polling fallback: the countdown interval still re-renders */ }
setInterval(gzCountdown, 1000);
gzRefresh(true);
