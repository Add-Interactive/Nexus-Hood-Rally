# Nexus Hood Rally — v7 Feature Restoration Audit

Jeff's directive (2026-12-26): *"continue adding back all the features you had
before the no scroll into this new ui all 100 + features."*

Method: every item in `FEATURES-100.md` (all 100) plus every v1/v2/v4/v5
capability not in that list was checked against the v6 app shell — DOM ids,
JS `getElementById` targets (all pro-ticket/chart/research ids are injected
at runtime; verified present in the injectors), event wiring, modal flows,
and the smoke suite. "Pre-shell" = the v3/v5 single scrolling page with all
widgets stacked; "shell" = v6 side menu (Trade / Research / Watch / Markets /
Account) + tabs, page never scrolls.

Status key: **(a)** present and fully usable in the shell · **(b)** present
but degraded / harder to reach / cramped vs pre-shell · **(c)** missing.

**Pre-fix tally: (a) 104 · (b) 8 · (c) 1** (113 rows: 100 numbered + 13 extra
capabilities). **Post-v7: every (b) restored and the (c) built** — the only
items not "fully live" are the four honest-unavailable data feeds (#57 data,
#68, #70, #81, plus the options chain state), which stay visibly labelled
unavailable by design; no data is fabricated for them.

## The degradations found (all fixed in v7)

| # | Feature | Problem in the v6 shell | v7 action |
|---|---------|------------------------|-----------|
| 46 | Holdings correlation matrix | **(c) missing** — `/api/analytics` computed the matrix; no UI ever rendered it | Built the visual grid in Research → Analytics: colour-coded pairwise table from the real computed values, unit diagonal, `n/a` cells labelled "fewer than 10 overlapping trading days", honest empty state under 2 holdings |
| 72 | Research report print/PDF | **(b)** shell pinning (100vh, overflow boxes) clipped print output to the visible slice; report modal is a fixed overlay | Print CSS un-pins everything (flow layout, overflow visible, full height); when the report modal is open, print emits the report alone |
| 86 | Trade review mode | **(b)** Review set chart markers but left the user on the Journal tab — the chart (and markers) were never seen | Review now syncs the 90D timeframe button and jumps to Trade → Chart + Order Ticket via `nhrGoto('wChart')` |
| 88 | Journal print/PDF | **(b)** same print clipping as #72 | Same print un-pinning fix |
| 96 | Command palette | **(b)** jump list covered only 11 widgets; 14 widgets (chart, positions, utility board, scanner, picks…) unreachable by palette | Jump list now covers all 25 widgets + Settings; smoke asserts ≥24 jumps |
| 98 | Saved layouts | **(b)** v3 presets retired in v6 with no memory of where you were — every reload reset to Trade → Chart | Shell now persists the active section + each section's active tab (and the icon-rail state, already persisted) and restores them on load |
| 100 | Theme + density | **(b)** toggles existed only inside the Data Freshness widget's render, and the Settings tab note pointed at a location that no longer had them ("Checklist, as before" — wrong) | Real Theme/Density buttons added to Account → Settings (shared toggle functions; Freshness copies kept), note corrected |
| 93 | Account switcher | **(b)** moved from the top bar to the side-menu account block in v6 | Accepted relocation — it sits in persistent chrome next to the always-visible paper equity; functionality identical. No code change |
| X | Empty-state directions | **(b)** Positions/Orders/Journal/Trade Log/Suggestions empty states still gave pre-shell directions ("Trade panel (top right)", "Scanner above", "Utility Board ↓") | Copy rewritten to shell locations (Trade → Chart + Order Ticket, Markets → Scanner, …) |
| X | Settings widget targeting | **(b)** the Settings widget had no `id`, so palette/flash navigation couldn't target it | Given `id="wSettings"`; palette jump added |

## FEATURES-100 — line-by-line

| # | Feature | Pre-shell home | Shell home now | Status | Action |
|---|---------|---------------|----------------|--------|--------|
| 1 | Multi-pane chart | Chart widget, page top | Trade → Chart + Order Ticket (wChart) | a | — |
| 2 | EMA ribbon preset | Chart controls (injected under chart) | Same, injected in wChart | a | — |
| 3 | Ichimoku Cloud | Chart controls | Same | a | — |
| 4 | Stochastic oscillator | Chart subpane select | Same | a | — |
| 5 | ATR indicator | Chart subpane select | Same | a | — |
| 6 | Volume profile | Chart controls | Same | a | — |
| 7 | Compare overlay | Chart controls | Same | a | — |
| 8 | Benchmark overlay | Chart controls | Same | a | — |
| 9 | Log-scale toggle | Chart controls | Same | a | — |
| 10 | Pre/post-market shading | Chart (1D) | Same | a | — |
| 11 | Chart export PNG | Chart controls button | Same | a | — |
| 12 | Position/order chart lines | Chart extras | Same | a | — |
| 13 | GTC vs day expiry | Pro Order Ticket in Trade widget | Trade → Chart + Order Ticket (ticket injected in wTrade) | a | — |
| 14 | Partial-fill simulation | Fill engine (server) | Same | a | — |
| 15 | Slippage model toggle | Working Orders widget footer | Trade → Working Orders (killSwitchBox) | a | — |
| 16 | Spread-cost estimator | Pro ticket | Same | a | — |
| 17 | Order templates | Pro ticket | Same (on-device) | a | — |
| 18 | OCO pairs | Pro ticket bracket type | Same | a | — |
| 19 | Position-size calculator | Pro ticket | Same | a | — |
| 20 | Trade-from-chart picker | Chart click → ticket | Same tab — chart and ticket side by side | a | — |
| 21 | Order history timeline | Working Orders rows | Trade → Working Orders | a | — |
| 22 | Repeat-last-order | Pro ticket | Same | a | — |
| 23 | Daily max-loss kill switch | Working Orders footer | Trade → Working Orders | a | — |
| 24 | FOK / IOC toggles | Pro ticket TIF select | Same | a | — |
| 25 | Screener presets save/load | Screener widget | Research → Screener | a | — |
| 26 | Relative-volume filter | Screener (server) | Same (API param; stock-side as before) | a | — |
| 27 | Gap filter | Screener (server) | Same | a | — |
| 28 | 52-week high/low filter | Screener | Research → Screener | a | — |
| 29 | RSI range filter | Screener | Same | a | — |
| 30 | MA-cross scan | Screener | Same | a | — |
| 31 | Market-cap tier filter | Screener | Same | a | — |
| 32 | Sector rotation view | Screener footer line | Research → Screener (`sectorRotation`) | a | — |
| 33 | BTC/ETH dominance strip | Market Overview breadth box | Markets → Overview | a | — |
| 34 | Screener CSV export | Screener button | Research → Screener | a | — |
| 35 | Watchlist import (paste) | Watchlists widget | Watch → Watchlists | a | — |
| 36 | Watchlist export/share text | Watchlists widget | Same | a | — |
| 37 | Column customizer | Watchlists (Columns toggle) | Same (show/hide, as before) | a | — |
| 38 | Multi-column sort | Watchlist headers (shift-click) | Same | a | — |
| 39 | Quick-add alert from row | Watchlist row Alert button | Same | a | — |
| 40 | Per-symbol row notes | Watchlist note cells | Same | a | — |
| 41 | Recently-viewed rail | Watchlists footer | Watch → Watchlists (`recentRail`) | a | — |
| 42 | Watchlist performance summary | Watchlists tools line | Same (`wlSummary`) | a | — |
| 43 | Sharpe ratio | Analytics stats | Research → Analytics | a | — |
| 44 | Max drawdown + shading | Analytics equity curve | Same | a | — |
| 45 | Per-position beta | Analytics Beta box | Same | a | — |
| 46 | Correlation matrix grid | **Nowhere (API only)** | Research → Analytics (`corrBox`) | **c → built** | Visual grid built (see degradations table) |
| 47 | Exposure by asset class | Analytics allocation donut | Research → Analytics | a | — |
| 48 | Portfolio risk meter | Analytics Risk box | Same | a | — |
| 49 | Dividend income tracker | Analytics Dividends box | Same | a | — |
| 50 | FIFO tax-lot view | Analytics lots box | Same | a | — |
| 51 | Realized vs unrealized split | Analytics stats | Same | a | — |
| 52 | Daily P/L heatmap | Analytics | Same | a | — |
| 53 | Position thesis/notes | Research → Checklist tab | Research → Market Data → Checklist | a | — |
| 54 | What-if shock simulator | Analytics | Same | a | — |
| 55 | Indicator-cross alerts | Alert Centre rule kinds | Watch → Alert Centre | a | — |
| 56 | 52-week high/low alerts | Alert Centre | Same | a | — |
| 57 | Earnings-within-X alerts | Rule engine (no data) | Same — engine present, Earnings research tab states why no data fires | a (honest-unavailable data) | None — unlocks with a keyed earnings source (FMP-class, see README) |
| 58 | Alert on sim trade execution | Server → Alerts feed | Watch → Alerts Feed | a | — |
| 59 | Alert digest mode | Alert Centre toggle | Watch → Alert Centre | a | — |
| 60 | Alert sound toggle | Alert Centre toggle | Same | a | — |
| 61 | Alert history search/filter | Alert Centre | Same | a | — |
| 62 | Snooze/pause a rule | Alert Centre rows | Same | a | — |
| 63 | Alert templates | Alert Centre form | Same | a | — |
| 64 | Watchlist-wide move alert | Engine + API | Same (kind offered by the rule form; created via API with watchlistId, as pre-shell) | a | — |
| 65 | News sentiment tag | News widget items | Markets → News | a | — |
| 66 | News source filter | News widget select | Same | a | — |
| 67 | SEC filing links (EDGAR) | Research → SEC tab | Research → Market Data → SEC / Insider | a | — |
| 68 | Analyst ratings | Research → Analyst tab | Same tab, honest unavailable panel | a (honest-unavailable) | None — unlocks with a paid/keyed source (FMP/Tiingo-class) |
| 69 | Insider Form 4 (EDGAR) | Research → SEC tab | Research → Market Data → SEC / Insider | a | — |
| 70 | Short interest | Research → Short tab | Same tab, honest unavailable panel | a (honest-unavailable) | None — no keyless per-symbol feed exists |
| 71 | Crypto supply/ATH block | Research → Supply tab + report | Research → Market Data → Crypto Supply | a | — |
| 72 | Report print/PDF view | Print stylesheet | Report modal | **b → restored** | Print un-pinning + report-prints-alone rule |
| 73 | Diligence checklist | Research → Checklist tab | Research → Market Data → Checklist | a | — |
| 74 | Side-by-side comparison | Research → Compare tab | Research → Market Data → Compare | a | — |
| 75 | Futures strip | Strips widget | Markets → Overview (wStrips) | a | — |
| 76 | Forex majors strip | Strips widget | Same | a | — |
| 77 | Treasury yields strip | Strips widget | Same | a | — |
| 78 | Fear & Greed index | Market Overview breadth | Markets → Overview | a | — |
| 79 | Market breadth | Market Overview | Same (labelled universe breadth) | a | — |
| 80 | Most-active section | Market Overview | Same | a | — |
| 81 | IPO calendar | Research → IPO tab | Same tab, honest unavailable panel | a (honest-unavailable) | None — Nasdaq calendar doesn't answer keyless |
| 82 | Splits calendar | Research → Div/Splits tab | Research → Market Data → Div/Splits (history real; forward calendar labelled unavailable, as before) | a | — |
| 83 | Anomaly movers flag | Market Overview | Markets → Overview (`anomalyBox`) | a | — |
| 84 | Global indices strip | Strips widget | Markets → Overview (wStrips) | a | — |
| 85 | Weekly performance report | Analytics button | Research → Analytics | a | — |
| 86 | Trade review mode | Journal Review button | Trade → Journal & Trade Log | **b → restored** | Jumps to the chart tab + syncs timeframe |
| 87 | Mistake tags | Journal rows | Trade → Journal & Trade Log | a | — |
| 88 | Journal print/PDF | Print stylesheet | Journal Print button | **b → restored** | Print un-pinning |
| 89 | Trades CSV import | Journal Import button | Trade → Journal & Trade Log | a | — |
| 90 | Equity-curve CSV export | Analytics button | Research → Analytics | a | — |
| 91 | Multiple paper accounts | Accounts widget | Account → Accounts & Cash Ledger | a | — |
| 92 | Per-account balance + confirmed reset | Account Summary widget | Account → Accounts (reset keeps its confirm dialog) | a | — |
| 93 | Account switcher in top bar | Top bar | Side-menu account block (persistent chrome) | **b → accepted relocation** | None — always visible beside paper equity |
| 94 | Fake-cash deposit/withdraw | Accounts widget | Account → Accounts & Cash Ledger | a | — |
| 95 | Cash activity ledger | Accounts widget table | Same | a | — |
| 96 | Command palette (Ctrl-K) | Top bar ⌘K + Ctrl-K | Top bar ⌘K + Ctrl-K | **b → restored** | Jump coverage expanded to all widgets |
| 97 | Keyboard shortcuts | Global key handler | Same (1–6 timeframes, C candles, Ctrl-K, Esc) | a | — |
| 98 | Multiple saved layouts | Layout tabs (top bar) | Shell sections + tabs | **b → restored in shell form** | Nav state (section + tabs + rail) now persists and restores |
| 99 | Data Freshness Centre | Freshness widget | Account → Data Freshness (incl. per-feed v4 rows: coinbase/kraken/alpaca/fred) | a | — |
| 100 | Theme + density settings | Freshness widget render | Account → Settings + Data Freshness | **b → restored** | Settings-tab controls added; wrong pointer note fixed |

## Capabilities outside FEATURES-100 (v1/v2/v4/v5)

| # | Feature | Pre-shell home | Shell home now | Status | Action |
|---|---------|---------------|----------------|--------|--------|
| X1 | Graded Utility Board rules (RH + utility + $0.005–<$0.05 + <2y, B− sim bar) | Utility widget | Research → Utility Board | a | — |
| X2 | Meme Spotlight (climbing-only, why-climbing research) | Spotlight widget | Research → Utility Board tab (wSpotlight) | a | — |
| X3 | Graded-pick sim plumbing (source tag, caps, −15%/+40%) | Server (agent cycle) | Same; board shows per-pick sim status | a | — |
| X4 | News inside every research report | Report modal | Same modal (opens over the shell) | a | — |
| X5 | Options chain tab | Research → Options | Research → Market Data → Options — real chain when Yahoo answers, honest unavailable panel when crumb-blocked | a (honest state preserved) | None — unlocks with a keyed options source (Massive/Alpaca Plus-class) |
| X6 | Kill switch (daily max-loss) | Orders widget footer | Trade → Working Orders | a | — |
| X7 | Focus chip actions (Trade/Report/Alert/+Watch) | v5 top bar | Top bar (persistent) | a | — |
| X8 | One-click row actions (Trade/Report/Alert/+Watch) | v5 rows | All shell tables/cards via `wireRowActions` | a | — |
| X9 | Scanner (under-5¢ climbers) + sortable columns | Scanner widget | Markets → Scanner | a | — |
| X10 | Your Picks scoreboard (good/bad verdicts) | Picks widget | Watch → Your Picks | a | — |
| X11 | Settings dialog (agent & account) | Top bar ⚙️ | Top bar ⚙️ + Account → Settings button | a | — |
| X12 | Per-feed freshness (Coinbase/Kraken/Alpaca/FRED, v4) | Freshness widget | Account → Data Freshness | a | — |
| X13 | Alerts bell + unread badge | Top bar | Top bar → Watch → Alerts Feed | a | — |

## Verification

Smoke now carries a per-area shell presence check (tab target + widget id +
key controls) for all 20 areas above, plus wiring assertions for each v7
restoration and a live correlation-diagonal check. See the v7 smoke block in
`test/smoke.js`.
