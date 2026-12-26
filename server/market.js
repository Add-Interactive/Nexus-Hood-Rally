'use strict';
/**
 * Market sections (v3, Schwab-style): overview, strips (futures/forex/
 * yields/global), breadth, most-active, anomalies, per-stock events.
 * Everything comes from Yahoo chart data / CoinGecko — real or honestly
 * unavailable. Analyst ratings, short interest and the IPO calendar have
 * no keyless source that answers from here, so they ship as explicit
 * honest-unavailable states, never fabricated rows.
 */
const feeds = require('./feeds');
const pro = require('./pro');

const INDICES = [
  { symbol: '^GSPC', label: 'S&P 500' }, { symbol: '^IXIC', label: 'Nasdaq Composite' },
  { symbol: '^DJI', label: 'Dow Jones' }, { symbol: '^RUT', label: 'Russell 2000' },
  { symbol: '^VIX', label: 'VIX' },
];
const SECTOR_ETFS = ['XLK', 'XLF', 'XLE', 'XLV', 'XLY', 'XLP', 'XLI', 'XLB', 'XLU', 'XLRE', 'XLC'];
const FUTURES = [
  { symbol: 'ES=F', label: 'S&P 500 Futures' }, { symbol: 'NQ=F', label: 'Nasdaq Futures' },
  { symbol: 'GC=F', label: 'Gold' }, { symbol: 'CL=F', label: 'Crude Oil' },
];
const FOREX = [
  { symbol: 'EURUSD=X', label: 'EUR/USD' }, { symbol: 'GBPUSD=X', label: 'GBP/USD' },
  { symbol: 'JPY=X', label: 'USD/JPY' }, { symbol: 'AUDUSD=X', label: 'AUD/USD' },
];
const YIELDS = [
  { symbol: '^IRX', label: '13W T-Bill' }, { symbol: '^FVX', label: '5Y Yield' },
  { symbol: '^TNX', label: '10Y Yield' }, { symbol: '^TYX', label: '30Y Yield' },
];
const GLOBAL = [
  { symbol: '^FTSE', label: 'FTSE 100' }, { symbol: '^N225', label: 'Nikkei 225' },
  { symbol: '^GDAXI', label: 'DAX' }, { symbol: '^FCHI', label: 'CAC 40' }, { symbol: '^HSI', label: 'Hang Seng' },
];

async function quoteGroup(defs) {
  const out = [];
  for (const d of defs) {
    try {
      const q = await feeds.yahooQuote(d.symbol);
      out.push({ ...d, price: q.price, pct24h: q.pct24h, prevClose: q.prevClose, asOf: q.asOf, ok: true });
    } catch (e) {
      out.push({ ...d, price: null, pct24h: null, ok: false, error: e.message });
    }
  }
  return out;
}

async function overview() {
  const [indices, sectors, moversRows, globalCtx, fg] = await Promise.all([
    quoteGroup(INDICES),
    quoteGroup(SECTOR_ETFS.map(s => ({ symbol: s, label: s }))),
    pro.screenerBaseRows().catch(() => []),
    feeds.cryptoGlobal().catch(() => null),
    feeds.fearGreed().catch(() => ({ available: false })),
  ]);
  const withPct = moversRows.filter(r => r.pct24h != null);
  const topGainers = [...withPct].sort((a, b) => b.pct24h - a.pct24h).slice(0, 8);
  const topLosers = [...withPct].sort((a, b) => a.pct24h - b.pct24h).slice(0, 8);
  const advancers = withPct.filter(r => r.pct24h > 0).length;
  const decliners = withPct.filter(r => r.pct24h < 0).length;
  // Anomaly movers (#83): |24h move| beyond 2.5× the universe median absolute move.
  const absMoves = withPct.map(r => Math.abs(r.pct24h)).sort((a, b) => a - b);
  const median = absMoves.length ? absMoves[Math.floor(absMoves.length / 2)] : 0;
  const anomalies = withPct.filter(r => Math.abs(r.pct24h) > Math.max(2.5 * median, 15))
    .sort((a, b) => Math.abs(b.pct24h) - Math.abs(a.pct24h)).slice(0, 8)
    .map(r => ({ ...r, anomalyReason: `|24h move| ${Math.abs(r.pct24h).toFixed(1)}% vs universe median ${median.toFixed(1)}%` }));
  const mostActive = [...moversRows].filter(r => r.volume24h != null)
    .sort((a, b) => (b.volume24h * (b.price || 0)) - (a.volume24h * (a.price || 0))).slice(0, 10);
  return {
    asOf: Date.now(), indices, sectors,
    topGainers, topLosers, mostActive, anomalies,
    breadth: { scope: 'Nexus Hood Rally universe (Robinhood-tradable stocks + crypto)', advancers, decliners, unchanged: withPct.length - advancers - decliners, total: withPct.length },
    cryptoContext: globalCtx, fearGreed: fg,
    market: feeds.marketStatus(),
  };
}

async function strips() {
  const [futures, forex, yields, global] = await Promise.all([
    quoteGroup(FUTURES), quoteGroup(FOREX), quoteGroup(YIELDS), quoteGroup(GLOBAL),
  ]);
  return { asOf: Date.now(), source: 'Yahoo Finance', futures, forex, yields, global };
}

/** Dividends + splits history for one stock from Yahoo chart events (real). */
async function stockEvents(symbol) {
  const meta = feeds.lookup(String(symbol || '').toUpperCase());
  if (!meta || meta.type !== 'stock') return { available: false, symbol, reason: 'Dividends/splits apply to stocks; this symbol is not a stock in the universe.' };
  try {
    const chart = await feeds.yahooChart(meta.symbol, 365);
    return {
      available: true, symbol: meta.symbol, source: 'Yahoo Finance chart events',
      dividends: chart.dividends || [], splits: chart.splits || [], asOf: Date.now(),
      note: 'Historical events returned by the free chart feed. It does not publish future split announcements, so no forward splits calendar is shown.',
    };
  } catch (e) {
    return { available: false, symbol: meta.symbol, reason: `Events feed unavailable: ${e.message}` };
  }
}

const HONEST = {
  analyst: {
    available: false, feature: 'Analyst ratings summary',
    reason: 'Unavailable from free source: Yahoo quoteSummary (the keyless ratings source) requires a session crumb Yahoo will not issue to keyless clients (verified: "Invalid Crumb"), and no other keyless ratings feed answers from here. No ratings are shown rather than invented ratings.',
    source: 'Yahoo Finance quoteSummary (blocked)',
  },
  shortInterest: {
    available: false, feature: 'Short interest',
    reason: 'Unavailable from free source: FINRA short-interest files are bulk downloads without a per-symbol keyless API, and Yahoo quoteSummary is crumb-blocked. No short-interest figures are shown rather than invented figures.',
    source: 'FINRA / Yahoo (no keyless per-symbol feed)',
  },
  ipo: {
    available: false, feature: 'IPO calendar',
    reason: 'Unavailable from free source: the Nasdaq IPO calendar API does not answer keyless requests from here (same block as its earnings calendar). No IPO dates are shown rather than invented dates.',
    source: 'Nasdaq IPO calendar (blocked)',
  },
  splitsForward: {
    available: false, feature: 'Forward splits calendar',
    reason: 'Unavailable from free source: the Yahoo chart feed returns splits that already happened (see per-stock Events), not announced future splits. No forward calendar is shown rather than invented dates.',
    source: 'Yahoo Finance chart events (historical only)',
  },
  economicCalendar: {
    available: false, feature: 'Economic calendar',
    reason: 'No FRED_API_KEY configured. FRED (Federal Reserve Economic Data) is a free keyed source: add a free FRED_API_KEY (fred.stlouisfed.org) to .env and this panel serves real latest values for the Federal Funds rate, CPI, unemployment and the 10Y Treasury yield. Until then no indicator values are shown rather than invented ones. (A dated forward events calendar still has no verified free source, so none is shown.)',
    source: 'FRED (not configured)',
  },
};

module.exports = { overview, strips, stockEvents, HONEST, INDICES, SECTOR_ETFS };
