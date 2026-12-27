'use strict';
/**
 * Gizmo operator dashboard (v8) — Jeff's window into what the operator
 * agent is doing with the paper book he handed over on 2026-12-26.
 *
 * Data sources, all real, nothing fabricated:
 *  - data/gizmo-log.json: the operator log — mandate, rules, per-position
 *    thesis/invalidation, watch stances, and the chronological decision
 *    log. Seeded with the true Dec 26 entries; future entries append via
 *    POST /api/gizmo/log. (NHR_GIZMO_LOG_PATH overrides the path in tests,
 *    same pattern as NHR_DB_PATH.)
 *  - The live book itself: paper.portfolio(), orders.listOrders(),
 *    pro.equityCurve() — so the dashboard shows whatever book the server
 *    it runs on actually holds (on Jeff's MSI: the real MON scout book).
 *  - The Utility Board (utility.evaluateBoard) for the WATCHING panel.
 */
const fs = require('fs');
const path = require('path');
const paper = require('./paper');
const orders = require('./orders');
const pro = require('./pro');
const live = require('./live');
const agent = require('./agent');
const utility = require('./utility');

const LOG_PATH = process.env.NHR_GIZMO_LOG_PATH || path.join(__dirname, '..', 'data', 'gizmo-log.json');

/* Used only if the log file is missing/unreadable — the mandate facts stay
   true, the decision log honestly reads empty rather than invented. */
const FALLBACK_LOG = {
  mandate: {
    operator: 'Gizmo', title: 'Gizmo is running this paper book',
    startEquity: 1000, startTs: Date.parse('2026-12-26T20:32:06-05:00'),
    targetDate: '2027-01-30', targetTs: Date.parse('2027-01-30T23:59:59-05:00'),
    paperOnly: true, note: '',
  },
  rules: [], positions: {}, watch: [], entries: [],
};

function readLog() {
  try {
    const raw = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
    return {
      mandate: { ...FALLBACK_LOG.mandate, ...(raw.mandate || {}) },
      rules: Array.isArray(raw.rules) ? raw.rules : [],
      positions: raw.positions && typeof raw.positions === 'object' ? raw.positions : {},
      watch: Array.isArray(raw.watch) ? raw.watch : [],
      entries: Array.isArray(raw.entries) ? raw.entries : [],
    };
  } catch { return structuredClone(FALLBACK_LOG); }
}

function writeLog(log) {
  const tmp = LOG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(log, null, 2) + '\n');
  fs.renameSync(tmp, LOG_PATH);
}

const ENTRY_KINDS = ['mandate', 'shortlist', 'trade', 'decision', 'watch', 'exit', 'note'];
function appendEntry(input = {}) {
  const title = String(input.title || '').trim().slice(0, 200);
  const body = String(input.body || '').trim().slice(0, 2000);
  if (!title || !body) throw Object.assign(new Error('A log entry needs a title and a body.'), { status: 400 });
  const entry = {
    ts: Date.now(),
    kind: ENTRY_KINDS.includes(input.kind) ? input.kind : 'note',
    title, body,
  };
  if (input.symbol) entry.symbol = String(input.symbol).toUpperCase().slice(0, 12);
  const log = readLog();
  log.entries.push(entry);
  writeLog(log);
  return entry;
}

/** Start of today in America/New_York, as a UTC timestamp. */
function etDayStartTs(now) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now));
  const g = (t) => Number(parts.find(p => p.type === t).value);
  const guess = Date.UTC(g('year'), g('month') - 1, g('day'), 5, 0, 0); // ET midnight = 05:00 UTC in EST
  const etHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(new Date(guess))) % 24;
  return guess - etHour * 3600_000;
}

const withTimeout = (p, ms) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timed out')), ms); t.unref?.(); })])
    .finally(() => clearTimeout(t));
};

/* Stance for a board name: the operator log's own words win; otherwise the
   stance is derived from the app's own grading rules — labelled, never
   invented colour. */
function stanceFor(row, held, watchMap) {
  if (held.has(row.symbol)) return 'In position — managed by its bracket.';
  if (watchMap.has(row.symbol)) return watchMap.get(row.symbol);
  if (row.gradeScore >= 80) return 'Meets the B- bar — eligible for a full graded-pick position.';
  if (row.gradeScore >= 65) return 'Watching — qualifies, but below the B- bar; waiting for a stronger setup.';
  return 'Pass for now — grade too weak; re-graded every scan.';
}

async function payload() {
  const now = Date.now();
  const log = readLog();
  const m = log.mandate;
  const pf = await paper.portfolio();
  const curve = pro.equityCurve();

  // Day change from today's first equity snapshot — null (omitted by the
  // UI) when the snapshots can't support it. Never estimated.
  let dayChangeUsd = null, dayChangePct = null;
  const dayStart = etDayStartTs(now);
  const firstToday = curve.find(p => p.ts >= dayStart);
  if (firstToday && firstToday.equity > 0) {
    dayChangeUsd = pf.equity - firstToday.equity;
    dayChangePct = (dayChangeUsd / firstToday.equity) * 100;
  }

  const working = orders.listOrders()
    .filter(o => ['working', 'triggered', 'partial'].includes(o.status))
    .map(o => ({
      id: o.id, symbol: o.symbol, side: o.side, type: o.type, qty: o.qty, filledQty: o.filled_qty,
      limitPrice: o.limit_price, stopPrice: o.stop_price, trailPct: o.trail_pct,
      status: o.status, ocoGroup: o.oco_group, parentId: o.parent_id, source: o.source, createdTs: o.created_ts,
    }));

  const positions = pf.positions.map(p => {
    const legs = working.filter(o => o.symbol === p.symbol && o.side === 'sell');
    const tpLeg = legs.find(o => o.type === 'limit');
    const slLeg = legs.find(o => ['stop', 'stop-limit', 'trailing-stop'].includes(o.type));
    const legView = (leg, price) => leg ? {
      orderId: leg.id, type: leg.type, price,
      distPct: price != null && p.currentPrice ? ((price - p.currentPrice) / p.currentPrice) * 100 : null,
    } : null;
    const note = log.positions[p.symbol] || {};
    return {
      ...p,
      thesis: note.thesis || pro.getThesis(p.symbol) || null,
      invalidation: note.invalidation || null,
      bracket: {
        takeProfit: legView(tpLeg, tpLeg?.limit_price ?? null),
        stopLoss: legView(slLeg, slLeg ? (slLeg.stop_price ?? null) : null),
      },
    };
  });

  let watching = [], boardNote = null, boardError = null;
  try {
    const board = await withTimeout(utility.evaluateBoard(), 12_000);
    const held = new Set(pf.positions.map(p => p.symbol));
    const watchMap = new Map(log.watch.map(w => [String(w.symbol).toUpperCase(), w.stance]));
    watching = (board.picks || []).slice(0, 5).map(r => ({
      symbol: r.symbol, name: r.name, price: r.price, grade: r.grade, gradeScore: r.gradeScore,
      recommendation: r.recommendation, stance: stanceFor(r, held, watchMap),
    }));
    boardNote = board.simNote || null;
  } catch (e) { boardError = `Utility Board unavailable this cycle (${e.message}) — watching list refreshes next cycle.`; }

  const fresh = live.freshness();
  return {
    ok: true, paperOnly: true, asOf: now,
    mandate: {
      ...m,
      msRemaining: Math.max(0, m.targetTs - now),
      daysRemaining: Math.floor(Math.max(0, m.targetTs - now) / 86_400_000),
      progressPct: Math.max(0, Math.min(100, ((now - m.startTs) / (m.targetTs - m.startTs)) * 100)),
    },
    book: {
      equity: pf.equity, cash: pf.cash, positionsValue: pf.positionsValue,
      deployedPct: pf.equity ? (pf.positionsValue / pf.equity) * 100 : 0,
      startingCash: pf.startingCash,
      totalPnlUsd: pf.equity - m.startEquity,
      totalReturnPct: ((pf.equity - m.startEquity) / m.startEquity) * 100,
      dayChangeUsd, dayChangePct,
      unrealizedPnlUsd: pf.unrealizedPnlUsd,
      positionsCount: pf.positions.length,
      priceErrors: pf.priceErrors,
    },
    curve,
    curveStats: pro.curveStats(curve),
    positions,
    workingOrders: working,
    watching, boardNote, boardError,
    rules: log.rules,
    log: [...log.entries].sort((a, b) => b.ts - a.ts),
    activity: {
      lastScanTs: agent.getLastScan()?.ts || null,
      lastCycleTs: live.getLastCycle()?.ts || null,
      liveNow: fresh.live,
    },
  };
}

module.exports = { payload, appendEntry, readLog, LOG_PATH, ENTRY_KINDS };
