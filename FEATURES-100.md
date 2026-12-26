# Nexus Hood Rally — The 100-Feature Expansion List

Jeff's direction (2026-12-26, via Main): "add 100 more features and functionality to this".
This is the official numbered list (numbering is canonical). Features ship in waves:
v3 core first, then expansion features in follow-up commits/PRs. Every shipped feature
has smoke coverage; nothing is rushed half-broken. Binding rules throughout: **real data
only** (an honest "unavailable from free source" state where a keyless source can't
deliver), **paper trading only** — no broker login, no real money, no credentials.

Status key: **shipped** = in v3 (this branch) with smoke coverage · **honest-unavailable** =
the UI/API ships an explicit unavailable state because no keyless source delivers the data ·
**queued** = not yet built, scheduled for a follow-up wave.

**v7 update (2026-12-26):** every feature was re-audited against the v6 app
shell (side menu + tabs, no page scroll) — full table in
`docs/FEATURE-AUDIT-V7.md`. Statuses below now read **shipped-in-shell** where
the feature is live in the shell UI. The queued item (#46) is built; the four
honest-unavailable items stay honest-unavailable in the shell, labelled with
why and what unlocks them.

## CHARTING & INDICATORS
| # | Feature | Status |
|---|---------|--------|
| 1 | Multi-pane chart (price+volume+RSI/MACD subpanes) | shipped |
| 2 | EMA ribbon preset (8/21/50/200) | shipped |
| 3 | Ichimoku Cloud | shipped |
| 4 | Stochastic oscillator | shipped |
| 5 | ATR indicator | shipped |
| 6 | Volume profile (visible range) | shipped |
| 7 | Compare overlay (2nd symbol, %-normalized) | shipped |
| 8 | Benchmark overlay on main chart | shipped |
| 9 | Log-scale toggle | shipped |
| 10 | Pre/post-market shading for stocks (labelled by source availability) | shipped (shading labelled approximate — free feed does not flag extended-hours trades) |
| 11 | Chart export PNG | shipped |
| 12 | Chart price lines for open positions + working orders | shipped |

## ORDERS & FILL ENGINE
| # | Feature | Status |
|---|---------|--------|
| 13 | GTC vs day expiry on working orders | shipped |
| 14 | Partial-fill simulation (liquidity-based) | shipped |
| 15 | Slippage model toggle (0/0.1%/0.5%) | shipped |
| 16 | Spread-cost estimator on order ticket | shipped (estimate from candle range, labelled — free feeds publish no live bid/ask) |
| 17 | Order templates (saved bracket presets) | shipped (saved on-device) |
| 18 | OCO pairs | shipped |
| 19 | Position-size calculator (risk % -> qty) | shipped |
| 20 | Trade-from-chart price picker | shipped |
| 21 | Order history status timeline | shipped |
| 22 | Repeat-last-order | shipped |
| 23 | Daily max-loss kill switch (agent + manual sim) | shipped |
| 24 | Fill-or-kill / immediate-or-cancel toggles | shipped |

## SCREENERS
| # | Feature | Status |
|---|---------|--------|
| 25 | Save/load custom screener presets | shipped |
| 26 | Relative-volume filter | shipped (stocks; crypto rows carry no free relative-volume field) |
| 27 | Gap up/down filter (stocks) | shipped |
| 28 | New 52-week high/low filter | shipped (stocks via Yahoo meta; crypto technical filters are stock-only on free data, noted in API) |
| 29 | RSI range filter | shipped (stocks) |
| 30 | MA-cross scan (golden/death cross) | shipped (stocks) |
| 31 | Market-cap tier filter | shipped (crypto; stock market cap is not in the free chart feed) |
| 32 | Sector rotation view | shipped |
| 33 | BTC/ETH dominance context strip | shipped |
| 34 | Screener results CSV export | shipped |

## WATCHLISTS
| # | Feature | Status |
|---|---------|--------|
| 35 | Import symbols (paste list) | shipped |
| 36 | Export/share watchlist as text | shipped |
| 37 | Column customizer (show/hide/reorder) | shipped (show/hide; order is fixed) |
| 38 | Multi-column sort | shipped (click = primary, shift-click adds keys) |
| 39 | Quick-add alert from a watchlist row | shipped |
| 40 | Per-symbol notes on rows | shipped |
| 41 | Recently-viewed symbols rail | shipped |
| 42 | Watchlist performance summary (avg/best/worst) | shipped |

## PORTFOLIO ANALYTICS & RISK
| # | Feature | Status |
|---|---------|--------|
| 43 | Sharpe ratio from equity curve | shipped (from daily snapshots; labelled estimate, needs ≥3 days of snapshots) |
| 44 | Max drawdown stat + chart shading | shipped |
| 45 | Per-position beta estimate vs S&P | shipped |
| 46 | Holdings correlation matrix | shipped-in-shell (v7: visual grid in Research → Analytics, rendered from the matrix /api/analytics computes; n/a cells labelled when <10 overlapping days) |
| 47 | Exposure by asset class (stock/crypto/cash) | shipped |
| 48 | Portfolio risk meter (concentration + volatility) | shipped (concentration-based score) |
| 49 | Dividend income tracker (held stocks, real data where sourced) | shipped (Yahoo chart events, trailing 12m) |
| 50 | FIFO tax-lot view for paper positions | shipped |
| 51 | Realized vs unrealized P/L split | shipped |
| 52 | Daily P/L calendar heatmap | shipped |
| 53 | Position thesis/notes field | shipped |
| 54 | What-if price-shock simulator (+/- % portfolio impact) | shipped (uniform or beta-adjusted) |

## ALERTS
| # | Feature | Status |
|---|---------|--------|
| 55 | Indicator-cross alerts (price vs SMA/EMA) | shipped |
| 56 | New 52-week high/low alerts | shipped (stocks use Yahoo's real 52w range; crypto falls back to the tracked 90d range and the alert says so) |
| 57 | Earnings-within-X-days alerts (watched stocks) | honest-unavailable (rule engine shipped and evaluates only when earnings data exists; the Nasdaq calendar API does not answer keyless requests from here, so these rules currently never fire and the Earnings panel says why) |
| 58 | Alert on any sim trade execution | shipped (agent + graded-pick executions) |
| 59 | Alert digest mode (batched) | shipped |
| 60 | Alert sound toggle | shipped |
| 61 | Alert history search/filter | shipped |
| 62 | Snooze/pause a rule | shipped |
| 63 | Alert templates | shipped |
| 64 | Watchlist-wide move alert (any member > X%) | shipped (engine + API; create with kind watchlist_move + watchlistId) |

## NEWS & RESEARCH
| # | Feature | Status |
|---|---------|--------|
| 65 | News sentiment tag (heuristic, labelled as heuristic) | shipped |
| 66 | News source filter | shipped |
| 67 | SEC filing links per stock (EDGAR, real links) | shipped |
| 68 | Analyst ratings summary (real source or honest unavailable) | honest-unavailable (Yahoo quoteSummary is crumb-blocked; panel states this, no invented ratings) |
| 69 | Insider transactions via SEC Form 4/EDGAR for held stocks | shipped |
| 70 | Short interest (real source or honest unavailable) | honest-unavailable (no keyless per-symbol feed; panel states this) |
| 71 | Crypto supply/ATH-distance block in reports (CoinGecko) | shipped (Research → Crypto Supply tab + /api/crypto-detail) |
| 72 | Research report print/PDF view | shipped-in-shell (v7: print CSS un-pins the shell; an open report prints alone — browser Print → Save as PDF) |
| 73 | Per-asset diligence checklist (user-checkable) | shipped |
| 74 | Side-by-side asset comparison report | shipped |

## MARKET DATA SECTIONS
| # | Feature | Status |
|---|---------|--------|
| 75 | Futures strip (ES/NQ/GC/CL via Yahoo) | shipped |
| 76 | Forex majors strip | shipped |
| 77 | Treasury yields strip (^TNX etc.) | shipped |
| 78 | Crypto Fear & Greed index (alternative.me free API) | shipped |
| 79 | Market breadth (advancers/decliners from universe) | shipped (labelled as universe breadth, not whole-exchange) |
| 80 | Most-active-by-volume section | shipped |
| 81 | IPO calendar (real source or honest unavailable) | honest-unavailable (Nasdaq IPO calendar API does not answer keyless requests; panel states this) |
| 82 | Splits calendar from source data | shipped (per-stock splits history from Yahoo chart events in the Div/Splits tab; a forward calendar is honest-unavailable — the free feed publishes only splits that already happened, and the panel says so) |
| 83 | Anomaly movers flag (volume + move outliers) | shipped (move outliers vs universe median) |
| 84 | Global indices strip (FTSE/Nikkei/DAX via Yahoo) | shipped |

## TRADE JOURNAL & REPORTING
| # | Feature | Status |
|---|---------|--------|
| 85 | Auto weekly performance report (in-app) | shipped |
| 86 | Trade review mode (replay entry/exit on the chart) | shipped-in-shell (entry/exit markers on the pro chart; v7: Review jumps you to the chart tab) |
| 87 | Mistake tags (FOMO / early exit / chased) user-applied | shipped |
| 88 | Journal print/PDF export | shipped-in-shell (print stylesheet; v7 un-pinned for the shell) |
| 89 | Trades CSV import (paper history) | shipped |
| 90 | Equity-curve CSV export | shipped |

## PAPER ACCOUNT MANAGEMENT
| # | Feature | Status |
|---|---------|--------|
| 91 | Multiple paper accounts (e.g. Aggressive / Conservative) | shipped |
| 92 | Per-account starting balance + confirmed reset | shipped (reset asks for confirmation in the v1/v2 account widget; balance is per-account) |
| 93 | Account switcher in top bar | shipped-in-shell (v6/v7: lives in the side-menu account block, persistent chrome beside the paper equity) |
| 94 | Fake-cash deposit/withdraw (logged) | shipped |
| 95 | Full cash activity ledger | shipped (opens, deposits, withdrawals, resets, and every trade settlement) |

## UX, LAYOUT & DATA QUALITY
| # | Feature | Status |
|---|---------|--------|
| 96 | Command palette (Ctrl-K: jump to symbol/feature) | shipped-in-shell (v7: jump list covers every widget + Settings) |
| 97 | Keyboard shortcuts (timeframes, widget focus) | shipped (keys 1–6 timeframes, C toggles candles, Ctrl-K palette) |
| 98 | Multiple saved layouts (Legend-style layout tabs) | shipped-in-shell (v6 retired the presets as subsumed by side-menu sections + tabs; v7 restores the persistence: active section + per-section tab + icon-rail state are remembered and restored on load) |
| 99 | Data Freshness Centre (per-feed last success, latency, error log, cache state) | shipped (per-feed last success + last error + cycle state; latency/cache detail is summarised in the freshness note) |
| 100 | Theme + density settings (dark/light, comfortable/compact) | shipped-in-shell (v7: controls live in Account → Settings and Account → Data Freshness) |

## Wave summary (v7, current)
- **Shipped-in-shell: 96 / 100** — every shipped feature verified present and usable in the v6 shell by the v7 audit (`docs/FEATURE-AUDIT-V7.md`), including #46, built in v7.
- **Honest-unavailable: 4** — #57 (earnings-alert data), #68 (analyst ratings), #70 (short interest), #81 (IPO calendar). Each ships an explicit unavailable state in the UI/API instead of fabricated data, labelled with what would unlock it.
- **Queued: 0.**
