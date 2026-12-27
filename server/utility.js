'use strict';
/**
 * Utility Board + Meme Spotlight + per-asset research reports (v2).
 *
 * Jeff's rules (2026-12-26):
 *  - Graded Utility Board: Robinhood-tradable, UTILITY category only (memes
 *    excluded entirely), price in [$0.005, $0.05), launched within 2 years.
 *  - Every researched coin that fails gets an explicit failed-criteria list.
 *  - Grades come from a transparent rubric (see README). Picks graded B-
 *    (score >= 80) or better enter the paper sim tagged source='graded-pick'.
 *  - Meme Spotlight is separate: climbing memes only, never graded picks,
 *    never sim entries from this module.
 *  - News is stored research data with source + date + link. Empty means
 *    "No recent news found" — never invented.
 * Prices always come live from feeds (CoinGecko). Nothing here fabricates
 * a price, a headline, or a launch date.
 */
const fs = require('fs');
const path = require('path');
const { db, addAlert } = require('./db');
const feeds = require('./feeds');
const paper = require('./paper');

const research = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'utility-research.json'), 'utf8'));
const stockResearch = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'stock-research.json'), 'utf8'));
const CRIT = research.meta.criteria;
const SIM_MIN_SCORE = 80; // B-
const BOARD_TTL_MS = 120_000;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const letterFor = (s) => s >= 97 ? 'A+' : s >= 93 ? 'A' : s >= 90 ? 'A-' : s >= 87 ? 'B+' : s >= 83 ? 'B' : s >= 80 ? 'B-' : s >= 77 ? 'C+' : s >= 73 ? 'C' : s >= 70 ? 'C-' : s >= 67 ? 'D+' : s >= 63 ? 'D' : s >= 60 ? 'D-' : 'F';

/* Extra CoinGecko markets for researched coins that are NOT in the
 * Robinhood universe (2Z, RESOLV, SPX, FARTCOIN, PUMP) — cached 2 min. */
let extraCache = { ts: 0, rows: [] };
async function extraMarkets() {
  if (Date.now() - extraCache.ts < BOARD_TTL_MS && extraCache.rows.length) return extraCache.rows;
  const universeIds = new Set(feeds.universe.crypto.map(c => c.coingeckoId));
  const ids = research.coins.map(c => c.coingeckoId).filter(id => !universeIds.has(id));
  if (!ids.length) return [];
  const url = `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids.join(','))}&price_change_percentage=24h,7d,30d&precision=full`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
  if (!res.ok) throw new Error(`CoinGecko extra markets HTTP ${res.status}`);
  const rows = await res.json();
  const byId = new Map(rows.map(r => [r.id, r]));
  extraCache = {
    ts: Date.now(),
    rows: research.coins.filter(c => byId.has(c.coingeckoId)).map(c => {
      const r = byId.get(c.coingeckoId);
      return {
        symbol: c.symbol, name: c.name, type: 'crypto', source: 'CoinGecko',
        price: r.current_price,
        pct24h: r.price_change_percentage_24h_in_currency ?? r.price_change_percentage_24h,
        pct7d: r.price_change_percentage_7d_in_currency,
        pct30d: r.price_change_percentage_30d_in_currency,
        volume24h: r.total_volume, marketCap: r.market_cap, asOf: Date.now(),
      };
    }),
  };
  return extraCache.rows;
}

async function allResearchMarkets() {
  const map = new Map();
  try { for (const m of await feeds.cryptoMarkets()) map.set(m.symbol, m); } catch { /* stale/empty handled by caller */ }
  try { for (const m of await extraMarkets()) if (!map.has(m.symbol)) map.set(m.symbol, m); } catch { /* ignore */ }
  return map;
}

/** Crypto grading rubric — 100 points. See README for the full write-up. */
function gradeCrypto(entry, m) {
  const parts = {};
  parts.utility = entry.utilityScore; // 0..30, from research file
  if (m) {
    const mom30 = m.pct30d == null ? 0 : clamp((m.pct30d + 20) / 70, 0, 1) * 15;
    const mom7 = m.pct7d == null ? 0 : clamp((m.pct7d + 10) / 30, 0, 1) * 10;
    parts.momentum = Math.round((mom30 + mom7) * 10) / 10; // 0..25
    const volPts = m.volume24h ? clamp((Math.log10(m.volume24h) - 4) / 3, 0, 1) * 12 : 0;
    const capPts = m.marketCap ? clamp((Math.log10(m.marketCap) - 6) / 3, 0, 1) * 8 : 0;
    parts.liquidity = Math.round((volPts + capPts) * 10) / 10; // 0..20
  } else { parts.momentum = 0; parts.liquidity = 0; }
  const ageMonths = (Date.now() - new Date(entry.launchedDate + 'T00:00:00Z').getTime()) / (30.44 * 86400_000);
  parts.newness = ageMonths <= 3 ? 10 : ageMonths <= 6 ? 9 : ageMonths <= 12 ? 8 : ageMonths <= 18 ? 6 : 4; // 0..10 (only meaningful inside the window)
  parts.risk = entry.riskScore; // 0..15, higher = safer, from research file
  const score = Math.round(Object.values(parts).reduce((a, b) => a + b, 0));
  return { score, letter: letterFor(score), breakdown: parts };
}

/** Stock grading rubric — adapted honestly: business strength (0..30) instead
 * of token utility, and track record (0..10) instead of newness (for stocks,
 * an established listed history scores MORE, not less). Labelled in output. */
function gradeStock(entry, row) {
  const parts = {};
  parts.business = entry.businessScore; // 0..30
  if (row) {
    const mom30 = row.pct30d == null ? 0 : clamp((row.pct30d + 20) / 70, 0, 1) * 15;
    const mom7 = row.pct7d == null ? 0 : clamp((row.pct7d + 10) / 30, 0, 1) * 10;
    parts.momentum = Math.round((mom30 + mom7) * 10) / 10; // 0..25
    parts.liquidity = row.volume24h ? Math.round(clamp((Math.log10(row.volume24h) - 5) / 3, 0, 1) * 20 * 10) / 10 : 0; // 0..20 from share volume
  } else { parts.momentum = 0; parts.liquidity = 0; }
  parts.trackRecord = 8; // 0..10 — all report-covered stocks are established listed companies
  parts.risk = entry.riskScore; // 0..15
  const score = Math.round(Object.values(parts).reduce((a, b) => a + b, 0));
  return { score, letter: letterFor(score), breakdown: parts, rubricBasis: 'stock rubric: business strength (30) + momentum (25) + liquidity (20) + track record (10) + risk (15)' };
}

/** Adapted stock rubric for UNRESEARCHED stocks (v10) — dynamic names like
 * CLRB and universe stocks with no research entry. Only live-data components
 * are scored: momentum (25) + liquidity (20) from the scan row, plus the same
 * flat track-record points (10) the researched rubric gives every established
 * listed company — normalised to 100 and labelled PARTIAL. Business strength
 * (30) and risk (15) are research scores; with no research compiled they are
 * NOT scored and NOT invented. */
function gradeStockLive(row) {
  const parts = { business: null, risk: null };
  if (row) {
    const mom30 = row.pct30d == null ? 0 : clamp((row.pct30d + 20) / 70, 0, 1) * 15;
    const mom7 = row.pct7d == null ? 0 : clamp((row.pct7d + 10) / 30, 0, 1) * 10;
    parts.momentum = Math.round((mom30 + mom7) * 10) / 10; // 0..25
    parts.liquidity = row.volume24h ? Math.round(clamp((Math.log10(row.volume24h) - 5) / 3, 0, 1) * 20 * 10) / 10 : 0; // 0..20
  } else { parts.momentum = 0; parts.liquidity = 0; }
  parts.trackRecord = 8; // 0..10 — established listed company, same constant as gradeStock
  const scored = parts.momentum + parts.liquidity + parts.trackRecord; // out of 55 live-data points
  const score = Math.round((scored / 55) * 100);
  return {
    score, letter: letterFor(score), breakdown: parts, partial: true, scoredPoints: 55,
    rubricBasis: 'adapted stock rubric — LIVE DATA ONLY (not researched): momentum (25) + liquidity (20) + track record (10), normalised to 100. Business strength (30) and risk (15) are not scored — no research has been compiled for this name, so they are left blank rather than invented.',
  };
}

function failedCriteria(entry, m) {
  const fails = [];
  if (!entry.robinhood) fails.push('Not on Robinhood');
  if (entry.category === 'meme') fails.push('Meme — excluded by your rule');
  else if (entry.category !== 'utility') fails.push(`Category is '${entry.category}', not utility`);
  if (entry.launchedDate < CRIT.launchedOnOrAfter) fails.push(`Too old — launched ${entry.launchedDate} (window opens ${CRIT.launchedOnOrAfter})`);
  if (m && m.price != null) {
    if (m.price < CRIT.priceMin) fails.push(`Price ${paper.fmtPrice(m.price)} is below the $0.005 floor`);
    else if (m.price >= CRIT.priceMaxExclusive) fails.push(`Price ${paper.fmtPrice(m.price)} is at/above the $0.05 ceiling`);
  } else {
    fails.push('No live price available this cycle');
  }
  return fails;
}

function recommendationFor(entry, grade, qualifies) {
  if (!qualifies) return { text: 'Pass', reason: 'Does not meet Jeff\'s utility-board criteria (see failed criteria).' };
  if (grade.score >= SIM_MIN_SCORE) return { text: 'Sim pick — watching in simulation', reason: `Grade ${grade.letter} (${grade.score}/100) meets the B- bar, so the paper sim takes a rules-sized position and we watch it perform.` };
  if (grade.score >= 65) return { text: 'Watch', reason: `Qualifies on every criterion, but grade ${grade.letter} (${grade.score}/100) is below the B- sim bar — mostly a momentum/liquidity problem, not a criteria problem. Watching for a stronger setup.` };
  return { text: 'Pass', reason: `Qualifies on criteria, but grade ${grade.letter} (${grade.score}/100) is too weak — the sim does not force buys. It stays on the board and is re-graded every scan.` };
}

let boardCache = null;

async function evaluateBoard() {
  if (boardCache && Date.now() - boardCache.ts < BOARD_TTL_MS) return boardCache;
  const markets = await allResearchMarkets();
  const pf = await paper.portfolio().catch(() => null);
  const held = new Map((pf?.positions || []).map(p => [p.symbol, p]));
  const gradedTrades = db.prepare("SELECT symbol FROM trades WHERE source = 'graded-pick'").all();
  const everGraded = new Set(gradedTrades.map(t => t.symbol));

  const picks = [], evaluated = [], spotlight = [];
  for (const entry of research.coins) {
    const m = markets.get(entry.symbol) || null;
    const grade = gradeCrypto(entry, m);
    const fails = failedCriteria(entry, m);
    const qualifies = fails.length === 0;
    const rec = recommendationFor(entry, grade, qualifies);
    const base = {
      symbol: entry.symbol, name: entry.name, type: 'crypto',
      price: m?.price ?? null, pct24h: m?.pct24h ?? null, pct7d: m?.pct7d ?? null, pct30d: m?.pct30d ?? null,
      volume24h: m?.volume24h ?? null, marketCap: m?.marketCap ?? null,
      launchedDate: entry.launchedDate, dateType: entry.dateType, category: entry.category,
      utilitySummary: entry.utilitySummary, riskNotes: entry.riskNotes,
      grade: grade.letter, gradeScore: grade.score, gradeBreakdown: grade.breakdown,
      recommendation: rec.text, recommendationReason: rec.reason,
      news: entry.news || [], newsFetchedAt: research.meta.newsFetchedAt,
      robinhood: entry.robinhood,
    };
    if (entry.category === 'meme') {
      const climbing = m && m.pct7d != null && m.pct30d != null && m.pct7d > 0 && m.pct30d > 0;
      if (climbing) {
        spotlight.push({
          ...base, label: 'Meme Spotlight — not a graded utility pick',
          bandStatus: m.price >= CRIT.priceMin && m.price < CRIT.priceMaxExclusive ? 'in band' : m.price < CRIT.priceMin ? 'below the $0.005 floor' : 'above the $0.05 ceiling',
          whyClimbing: entry.whyClimbing || 'Positive 7d and 30d momentum; no specific catalyst was verified in this research pass.',
          simStatus: 'Not in sim as a graded pick (meme rule). The momentum agent may still trade it under its own rules, tagged as an agent trade.',
        });
      }
    }
    if (qualifies) {
      const pos = held.get(entry.symbol);
      picks.push({
        ...base, qualifies: true, failedCriteria: [],
        simStatus: pos ? `In sim @ ${paper.fmtPrice(pos.avgCost)} (qty ${paper.fmtQty(pos.qty)}, P/L ${pos.pnlPct == null ? '—' : (pos.pnlPct >= 0 ? '+' : '') + pos.pnlPct.toFixed(2) + '%'})`
          : grade.score >= SIM_MIN_SCORE ? 'Eligible for sim entry this cycle' : 'Watching — grade below the B- sim bar, no sim position',
        simHeld: !!pos, everGradedPick: everGraded.has(entry.symbol),
      });
    } else {
      evaluated.push({ ...base, qualifies: false, failedCriteria: fails });
    }
  }
  picks.sort((a, b) => b.gradeScore - a.gradeScore);
  evaluated.sort((a, b) => b.gradeScore - a.gradeScore);
  spotlight.sort((a, b) => (b.pct30d || 0) - (a.pct30d || 0));

  boardCache = {
    ts: Date.now(), criteria: CRIT, picks, evaluated, spotlight,
    simNote: picks.some(p => p.gradeScore >= SIM_MIN_SCORE)
      ? 'At least one pick meets the B- sim bar this cycle.'
      : 'ZERO picks meet the B- sim bar this cycle — the sim makes no forced buys and keeps watching. Criteria were not loosened.',
    newsFetchedAt: research.meta.newsFetchedAt,
    stale: markets.size === 0,
  };
  return boardCache;
}

/**
 * Graded-pick sim entries: qualifying picks graded >= SIM_MIN_SCORE that are
 * not already held get a rules-sized paper buy tagged source='graded-pick'.
 * Position cap counts the WHOLE book (agent + graded + manual), per Jeff's rules.
 * Sells for graded positions are handled by agent.agentCycle's shared exit rules.
 */
async function gradedPickCycle(board) {
  const cfg = paper.settings();
  if (!cfg.autoTrade) return [];
  const made = [];
  const fresh = await paper.portfolio();
  const held = new Set(fresh.positions.map(p => p.symbol));
  let slots = cfg.maxPositions - fresh.positions.length;
  let cashAvail = fresh.cash;
  const equity = fresh.equity;
  for (const p of board.picks) {
    if (slots <= 0 || cashAvail <= 1) break;
    if (p.gradeScore < SIM_MIN_SCORE || held.has(p.symbol) || p.price == null) continue;
    const spend = Math.min(equity * (cfg.maxPositionPct / 100), cashAvail);
    if (spend < 1) break;
    const qty = spend / p.price;
    paper.setCash(paper.cash() - spend);
    paper.applyBuy(p.symbol, p.name, 'crypto', qty, p.price, 'graded-pick');
    paper.recordTrade({
      side: 'buy', symbol: p.symbol, name: p.name, assetType: 'crypto', qty, price: p.price,
      source: 'graded-pick',
      rationale: `Graded pick buy — grade ${p.grade} (${p.gradeScore}/100). ${p.utilitySummary} ${p.recommendationReason}`,
    });
    addAlert('graded-pick', p.symbol, `Graded pick entered the sim: ${paper.fmtQty(qty)} ${p.symbol} @ ${paper.fmtPrice(p.price)} ($${spend.toFixed(2)}) — grade ${p.grade}.`);
    made.push(p.symbol);
    held.add(p.symbol); slots--; cashAvail -= spend;
  }
  return made;
}

async function runUtilityCycle() {
  boardCache = null; // force fresh evaluation against the newest scan prices
  const board = await evaluateBoard();
  const made = await gradedPickCycle(board);
  if (made.length) boardCache = null; // sim statuses changed
  return { board, made };
}

/* ---------------- Full research report ---------------- */
async function reportFor(symbolRaw) {
  const requested = String(symbolRaw || '').toUpperCase();
  const meta = await feeds.lookupAsync(requested);
  if (!meta) throw Object.assign(new Error(`Unknown symbol: ${requested}`), { status: 404 });
  const symbol = meta.symbol; // canonical (dynamic class shares resolve BRK.B -> BRK-B)
  let quote = null, quoteError = null;
  try { quote = await feeds.getQuote(symbol); } catch (e) { quoteError = e.message; }

  const pf = await paper.portfolio().catch(() => null);
  const position = pf?.positions.find(p => p.symbol === symbol) || null;
  const trades = db.prepare('SELECT * FROM trades WHERE symbol = ? ORDER BY ts DESC LIMIT 50').all(symbol);
  const sim = {
    held: !!position,
    position: position ? { qty: position.qty, avgCost: position.avgCost, currentPrice: position.currentPrice, pnlPct: position.pnlPct, pnlUsd: position.pnlUsd, openedTs: position.openedTs } : null,
    trades,
    note: position ? 'Held in the paper sim — see position and trade log below.' : 'Not held in sim',
  };

  if (meta.type === 'crypto') {
    const entry = research.coins.find(c => c.symbol === symbol);
    if (entry) {
      const board = await evaluateBoard();
      const row = [...board.picks, ...board.evaluated, ...board.spotlight].find(r => r.symbol === symbol);
      return {
        symbol, name: meta.name, type: 'crypto', dynamic: false, inUniverse: true, quote, quoteError,
        grade: row ? { score: row.gradeScore, letter: row.grade, breakdown: row.gradeBreakdown, rubricBasis: 'crypto rubric: utility strength (30) + momentum (25) + liquidity (20) + newness inside the 2y window (10) + risk (15)' } : null,
        recommendation: row?.recommendation || null, recommendationReason: row?.recommendationReason || null,
        qualifies: row ? row.failedCriteria.length === 0 : false, failedCriteria: row?.failedCriteria || [],
        research: { category: entry.category, summary: entry.utilitySummary, evidence: entry.utilityEvidence, riskNotes: entry.riskNotes, whyClimbing: entry.whyClimbing || null, robinhood: entry.robinhood },
        history: { launchedDate: entry.launchedDate, dateType: entry.dateType, dateSource: entry.dateSource, milestones: (entry.news || []).map(n => ({ date: n.date, text: n.headline })) },
        news: entry.news || [], newsFetchedAt: research.meta.newsFetchedAt,
        newsNote: (entry.news || []).length ? null : 'No recent news found',
        sim,
      };
    }
    return {
      symbol, name: meta.name, type: 'crypto', dynamic: false, inUniverse: true, quote, quoteError,
      grade: null, recommendation: null, recommendationReason: null, qualifies: false, failedCriteria: [],
      research: null, researchNote: 'Full research not yet compiled for this asset — it is in the Robinhood universe but has not been through the utility-board research pass. Live price data above is real; no research prose has been invented for it.',
      history: null, news: [], newsFetchedAt: research.meta.newsFetchedAt, newsNote: 'No recent news found', sim,
    };
  }

  // Stocks
  const sEntry = stockResearch.stocks.find(s => s.symbol === symbol);
  let stockRow = null;
  try { stockRow = await feeds.stockScanRow({ symbol: meta.symbol, name: meta.name }); } catch { /* quote may still exist */ }
  if (sEntry) {
    const g = gradeStock(sEntry, stockRow);
    return {
      symbol, name: meta.name, type: 'stock', dynamic: !!meta.dynamic, inUniverse: !meta.dynamic, quote, quoteError,
      grade: { score: g.score, letter: g.letter, breakdown: g.breakdown, rubricBasis: g.rubricBasis },
      recommendation: g.score >= SIM_MIN_SCORE ? 'Sim pick — watching in simulation' : g.score >= 65 ? 'Watch' : 'Pass',
      recommendationReason: 'Graded on the adapted stock rubric (business strength instead of token utility; track record instead of newness). Stocks are graded for the report only — the graded-pick sim buys crypto utility picks; the momentum agent and manual trades cover stocks.',
      qualifies: null, failedCriteria: [],
      research: { category: 'stock', sector: sEntry.sector, summary: sEntry.businessSummary, evidence: [], riskNotes: sEntry.riskNotes },
      history: { founded: sEntry.founded, listing: sEntry.listing, milestones: [] },
      news: sEntry.news || [], newsFetchedAt: stockResearch.meta.newsFetchedAt,
      newsNote: (sEntry.news || []).length ? null : 'No recent news found',
      sim,
    };
  }
  // Unresearched stock — in the universe without a research entry, or (v10)
  // a DYNAMIC stock resolved live from Yahoo because Jeff asked for it.
  // Live data + the adapted live-data rubric; no research prose is invented.
  const liveGrade = gradeStockLive(stockRow);
  return {
    symbol, name: meta.name, type: 'stock', dynamic: !!meta.dynamic, inUniverse: !meta.dynamic, quote, quoteError,
    grade: liveGrade,
    recommendation: liveGrade.score >= 65 ? 'Watch' : 'Pass',
    recommendationReason: 'Graded on live data only (adapted stock rubric — momentum, liquidity, track record). Business strength and risk are not scored because no research has been compiled for this name, so treat this as a data snapshot, not a researched recommendation. Dynamic names are never graded-pick or agent entries — those stay inside the curated universe.',
    qualifies: null, failedCriteria: [],
    research: null,
    researchNote: meta.dynamic
      ? `Not in the researched universe — ${meta.symbol} was resolved dynamically from live Yahoo Finance data because you asked for it. Full research has not been compiled: no business summary, no risk notes and no researched news file exist for it yet, and it is not part of the graded Utility Board or the agent's tradable set. Live price data above is real; no research prose has been invented for it.`
      : 'Full research not yet compiled for this asset — it is in the Robinhood universe but has not been through the research pass. Live price data above is real; no research prose has been invented for it.',
    history: null, news: [], newsFetchedAt: stockResearch.meta.newsFetchedAt, newsNote: 'No recent news found', sim,
  };
}

module.exports = { evaluateBoard, runUtilityCycle, gradedPickCycle, reportFor, gradeCrypto, gradeStock, gradeStockLive, letterFor, SIM_MIN_SCORE, CRIT, research, stockResearch };
