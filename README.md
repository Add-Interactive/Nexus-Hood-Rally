# ▲ Nexus Hood Rally

A Robinhood **Legend-style paper-trading terminal** and **momentum-scanner agent**, built by **Add Interactive Studio**.

It watches **Robinhood-tradable stocks and crypto priced under $0.05 that are climbing over the past month**, scores them, paper-trades them with fake money against **real live prices**, and tracks everything — including *your own picks*, scored live as good calls or bad calls.

> **PAPER TRADING ONLY.** Real market data, fake money. No real orders, no Robinhood account connection, no real funds — ever. **This is not financial advice.** Sub-5¢ assets are extremely volatile and risky; this tool exists to learn and experiment safely.

---

## Quick start

```bash
npm install
cp .env.example .env   # optional — sensible defaults built in
npm start              # http://localhost:4173
npm run smoke          # boots a temp instance and tests the APIs end-to-end
```

Requires Node.js ≥ 22 (uses the built-in `node:sqlite` — no native modules to compile).

## What it does

- **Live real data, keyless**
  - Crypto prices/history/candles: **CoinGecko** public API
  - Stocks: **Yahoo Finance** chart API, with **Stooq** CSV as fallback
  - Responses cached (crypto 60s, stocks 60s, history 5 min). The UI shows the source + as-of time on every widget, and marks data **STALE** honestly when a feed fails. Prices are never fabricated.
- **Under-5¢ Climbers Scanner** — every Robinhood-universe asset under the price ceiling (default $0.05) is scored 0–100 on 30d % (must be > 0 to count as "climbing"), 7d %, 24h %, volume trend, and position inside its 30d range. Each row carries a plain-English rationale. Runs on boot and every 5 minutes (configurable).
- **The Agent** — paper-trades by fixed, visible rules:
  - Buys top-scoring climbers (score ≥ 55), max 10% of equity per position, max 5 positions
  - Sells on stop-loss −15%, take-profit +40%, or momentum-score collapse (< 25)
  - Every trade is logged with timestamp, real feed price, quantity and rationale
  - Assets it scores but doesn't buy appear in **Agent Suggestions** with the reason why
- **Your Picks** — add any universe symbol; the system records the live entry price and tracks current P/L %, best/worst since the pick, and a live verdict (**Good call / Bad call / Too early**), plus a scoreboard (win rate, average return, best/worst pick). Alerts fire at +20% / −10%.
- **Alerts** — agent buys/sells, scanner new entrants, pick milestones. Persisted, clickable to mark read.
- **Legend-style UI** — dark widget grid (Account Summary, Main Chart with SMA(10) + optional candles and 24H/7D/30D/90D timeframes, Scanner, Watchlist, Snapshot/Trade panel, Positions, Suggestions, Picks Scoreboard, Trade Log, Alerts). Clicking any asset anywhere links every widget to it, like Robinhood Legend.

## v2 — Utility Picks, Meme Spotlight, research reports

### The graded Utility Board (headline)

Jeff's refinement (2026-12-26): stop chasing everything under 5¢ — grade the **utility** coins in the most promising band. A coin appears on the Utility Board **only if ALL of these pass**:

1. **Tradable on Robinhood** (verified against Robinhood's official crypto availability page)
2. **Category = utility** — meme coins are excluded entirely
3. **Live price ≥ $0.005 and < $0.05** (CoinGecko)
4. **Launched on/after 2024-12-26** — within the last 2 years (launch = TGE / first public trading; the date type and source are recorded per coin in `data/utility-research.json`)

Every other researched coin lands in **Evaluated & Excluded** with its exact failed criteria (price out of band / too old / meme / not on Robinhood) — the research is never cherry-picked. Research data (launch dates, utility summaries, evidence links, risk notes, news) lives in `data/utility-research.json`; prices are always live.

### Grading rubric (transparent, 100 points)

| Component | Points | How |
|---|---|---|
| Utility strength | 0–30 | From the research file: real product, token actually used (gas/staking/governance with teeth), evidence links |
| Momentum | 0–25 | Live 30d % (15 pts, scaled −20%…+50%) + 7d % (10 pts, scaled −10%…+20%) |
| Liquidity | 0–20 | Live 24h volume (12 pts, log scale $10K…$10M+) + market cap (8 pts, log scale $1M…$1B+) |
| Newness | 0–10 | Inside the 2-year window: ≤3 months old = 10 … 18–24 months = 4 |
| Risk | 0–15 | From the research file: unlock schedule, drawdown, governance/legal exposure (higher = safer) |

Letters: A+ ≥97, A ≥93, A- ≥90, B+ ≥87, B ≥83, **B- ≥80**, C+ ≥77, C ≥73, C- ≥70, D+ ≥67, D ≥63, D- ≥60, F <60.
Recommendations: grade ≥ B- → **"Sim pick — watching in simulation"**; score 65–79 → **"Watch"**; otherwise **"Pass"** (with the reason shown).

**Simulation in action:** qualifying picks graded B- or better are bought by the paper sim with the usual rules (max 10% of equity per position — $100 at the $1,000 start — max 5 positions across the whole book, −15% stop / +40% take-profit), tagged `source='graded-pick'` so they're distinct from momentum-agent trades, and logged with grade + rationale. No duplicates of open positions. **If zero coins qualify at B- on a given day, the sim makes no forced buys** — the board says so plainly and keeps re-grading every scan. Criteria are never loosened to manufacture picks. (First live run, Dec 26 2026: 7 coins qualified on criteria — MON, SENT, XPL, BIO, SKR, MEGA, WLFI — but the best grade was MON at D/64 in a falling market, so the sim correctly bought nothing.)

### Meme Spotlight (separate, clearly labelled)

Memes stay **out** of the utility board and **out** of graded-pick sim entries. But a meme coin that is genuinely **climbing (7d AND 30d both positive)** earns a Spotlight slot with research into **why** it's climbing — catalysts, volume/social drivers — labelled *"Meme Spotlight — not a graded utility pick"*. If the momentum agent trades a meme under its own rules, that's a separate `agent` trade, as before. First live spotlight (Dec 26, 2026): **PUMP** (+7.4% 7d / +17.0% 30d) on a short squeeze plus pump.fun's programmatic buyback-and-burn — and flagged honestly as *below the $0.005 floor* and *not tradable on Robinhood*, so it's a watch-only momentum note, not an actionable pick.

### News in every report

Every graded pick, evaluated/excluded entry (where feasible) and spotlight coin carries **recent news**: headline, source, date, link and a one-line why-it-matters, stored in `data/utility-research.json` with a `newsFetchedAt` timestamp so staleness is visible. If no recent news was found, the UI says **"No recent news found"** — headlines are never invented.

### Click any asset → full research report

Clicking any stock or crypto anywhere (utility board, scanner, watchlist, positions, spotlight, evaluated list, picks, trade log) opens its **full research report** (`GET /api/report/:symbol`): live quote, grade (crypto rubric above; **stocks use an adapted rubric** — business strength instead of token utility, track record instead of newness — and the report labels the basis), price-history chart, asset history (launch/listing dates + milestones, sourced), the research (what it is, utility or meme status, why it's moving, risk notes), recent news, a recommendation, and its **live sim status** (open position + that asset's trade-log entries, or "Not held in sim"). Assets without a research entry get a report built from live feed data plus an explicit *"full research not yet compiled"* note — never invented prose. Stock research lives in `data/stock-research.json`.

### $1,000 starting balance (v2)

The sim starts **fresh at $1,000** (was $10,000 in v1). Percentage rules unchanged: 10% max per position = $100, max 5 positions, −15% / +40% exits. **Existing v1 databases are reset on upgrade** (the clean option): on first v2 boot, positions/trades are cleared and cash is set to exactly $1,000, guarded by a one-time `meta:balanceVersion` flag so it never repeats; an alert records the reset. Fresh installs start at $1,000 directly.

## v3 — Pro Workstation (branch `gizmo/pro-workstation-v3`)

Jeff's v3 direction: a real-time pro workstation with Robinhood + Schwab/thinkorswim
feature parity — still **paper trading only** (`paperOnly: true` everywhere; no broker
login, no real money, no credentials). Plus the 100-feature expansion
(see `FEATURES-100.md` — **95 shipped, 4 honest-unavailable, 1 queued**).

- **Live everything** — a server cycle (60s, `LIVE_CYCLE_SEC`) refreshes held/watched
  quotes, evaluates working orders + alert rules, snapshots equity, and pushes to the
  UI over **SSE** (`/api/stream`) with a LIVE/STALE pill + polling fallback. Feeds are
  keyless free sources (CoinGecko 60s cache, Yahoo) — the Freshness Centre says exactly
  what "live" means here; nothing is dressed up as exchange streaming.
- **Pro charts** — multi-pane (price + RSI/MACD/volume/stochastic/ATR subpanes),
  SMA/EMA/EMA-ribbon/Bollinger/VWAP/Ichimoku, volume profile, compare + S&P 500
  overlays, log scale, approximate pre/post shading (labelled), crosshair OHLC,
  position/order/annotation price lines, PNG export, 1D–1Y. Indicators are computed
  server-side from real OHLCV (`server/indicators.js`).
- **Pro sim orders** — market, limit, stop, stop-limit, trailing stop, bracket with
  OCO exit legs, standalone OCO pairs, GTC/day expiry, IOC/FOK, liquidity-based
  partial fills, slippage model (0/0.1/0.5%), order timeline, kill switch
  (daily max-loss blocks agent + manual buys). Fill engine: `server/orders.js`,
  deterministically tested in `test/fill-engine.js` with stubbed prices.
- **Watchlists** — multiple named lists, CRUD, import/export, sparklines, per-symbol
  notes, column customizer, multi-sort, performance summary, recently-viewed rail.
- **Screeners** — stock + crypto with price/change/volume/market-cap-tier/sector/
  category/RSI/MA-cross/gap/relative-volume/52-week filters, built-in + saved
  presets, CSV export, sector rotation. Stock rows carry full technicals from the
  Yahoo 1y series; the free CoinGecko markets endpoint publishes no crypto
  technicals, and the API says so.
- **Analytics** — live P/L, allocation donut, equity curve with drawdown shading,
  Sharpe + max drawdown from snapshots, beta + correlation vs ^GSPC, risk meter,
  FIFO tax lots, realized/unrealized split, daily P/L heatmap, dividend tracker
  (Yahoo events), what-if shock simulator, S&P 500 benchmark comparison,
  auto weekly report, CSV exports.
- **Market sections** — indices + sector-ETF heat, futures/forex/yields/global
  strips, breadth, most-active, anomaly movers, Fear & Greed, BTC/ETH dominance,
  RSS news (CNBC Markets + CoinTelegraph, sentiment = labelled keyword heuristic),
  SEC EDGAR filing links + real Form 4 insider filings, CoinGecko supply/ATH block.
- **Honest-unavailable, never fabricated** — options chain (Yahoo crumb-blocked),
  earnings calendar (Nasdaq API doesn't answer keyless), analyst ratings,
  short interest, IPO calendar, forward splits calendar, economic calendar.
  Each ships an explicit unavailable state with the reason.
- **Alert rules that fire** — price, % move, volume spike, indicator cross,
  52-week/range break, utility grade change, earnings-within (data permitting),
  watchlist-wide moves; evaluated every live cycle, with snooze/pause, digest
  mode, sound/notification toggles, templates, searchable history.
- **Trade journal** — FIFO entry/exit pairs with P/L + holding time, per-trade
  notes, mistake tags, chart review mode, CSV import/export, print view.
- **Paper accounts** — multiple accounts with per-account starting balances,
  top-bar switcher, fake deposit/withdraw, full cash ledger.

### After you pull (MSI)
- **No `npm install` needed** — no new dependencies (SSE, indicators and RSS
  parsing are all hand-rolled on Node built-ins + Express).
- **DB migrations are automatic** — v3 tables/columns are created on first boot;
  existing positions/trades/picks are preserved (positions table is rebuilt once
  with a per-account key, guarded by a meta flag). The v2 $1,000 reset rule is
  unchanged and does not re-run.
- **Restart:** restart the `NexusHoodRallyDev` task (or `npm start`) — the server
  starts the agent scanner and the live SSE cycle on boot.

## v4 — Free data stack (branch `gizmo/free-data-stack-v4`, stacked on v3)

The fragile keyless scraping is replaced with proper **free** APIs
(`server/freefeeds.js`). Honest labelling is unchanged: every quote names its
source, and the Data Freshness Centre tracks each feed separately.

- **Crypto quote priority: Coinbase → Kraken → Alpaca (if keyed) → CoinGecko.**
  Coinbase Exchange's public API is keyless and is now the primary crypto
  source (REST stats + an optional websocket ticker using Node's built-in
  WebSocket, REST polling as fallback); Kraken's public API (keyless, bulk
  tickers, XBT→BTC / XDG→DOGE pair mapping) is second; CoinGecko stays the
  discovery / market-cap / metadata source and the fallback. Crypto history
  comes from Coinbase candles first, CoinGecko second. Coins Coinbase doesn't
  list fall through automatically — nothing is invented for them.
- **Stocks: Alpaca is primary when keyed.** With free Alpaca Basic keys in
  `.env`, stock quotes/bars come from Alpaca (`feed=iex`, history back to
  2016) ahead of Yahoo; without keys the module is cleanly inactive, Yahoo
  stays primary, and the Freshness Centre says "Alpaca: not configured".
- **CoinGecko demo key** — `COINGECKO_API_KEY` in `.env` is sent as the
  `x-cg-demo-api-key` header (higher rate limits); anonymous still works.
- **FRED** — with a free `FRED_API_KEY`, the Economic panel serves real latest
  values (Federal Funds rate, CPI, unemployment, 10Y Treasury yield) labelled
  FRED with observation dates. No key → the honest placeholder stays and names
  the free-key option.

### Free data stack setup (Jeff's steps — the only manual part)

Keys are **free** and live **only** in the `.env` file on the MSI
(`C:\dev\repos\Nexus-Hood-Rally\.env`). `.env` is git-ignored — **never commit
a key**. Coinbase and Kraken need no key at all and work out of the box.

1. **Alpaca (stocks, primary)** — create a free account at
   https://alpaca.markets → log in → API keys are in the dashboard
   (paper-trading account → "API Keys" → Generate). Add to `.env`:
   `ALPACA_API_KEY_ID=...` and `ALPACA_API_SECRET_KEY=...`
   (the `APCA_API_KEY_ID` / `APCA_API_SECRET_KEY` names are also accepted).
   We only ever call Alpaca's **market-data** API — never its trading API.
2. **CoinGecko demo key (crypto fallback, higher limits)** — free account at
   https://www.coingecko.com/en/api → Dashboard → create a Demo API key.
   Add: `COINGECKO_API_KEY=...`
3. **FRED (economic indicators)** — free key at
   https://fred.stlouisfed.org (My Account → API Keys → request key).
   Add: `FRED_API_KEY=...`
4. Restart the `NexusHoodRallyDev` task (or `npm start`). Open the Data
   Freshness Centre: Coinbase/Kraken should show OK, Alpaca/FRED should flip
   from "not configured" to configured once their keys are in place.

Tests: `test/freefeeds.js` covers every new parser against fixtures
(Coinbase/Kraken fixtures are real payloads captured 2026-12-26; Alpaca/FRED
fixtures are labelled samples in the documented shapes, since those APIs are
keyed) and both keyed/unkeyed config states. It runs as part of `npm run smoke`.

## A note on the universe

`data/robinhood-universe.json` seeds the Robinhood-tradable universe (crypto via Robinhood Crypto; a watch seed list of Robinhood-listed low-priced stocks/ETFs). The under-$0.05 filter is applied **at scan time**. Listed stocks under $0.05 are rare on Robinhood because of exchange listing minimums (typically a $1 minimum bid), so the climbers board is expected to be **crypto-heavy**. That is transparency, not a bug.

## Architecture

```
server.js            Express app + all API routes
server/env.js        tiny .env loader (no dependency)
server/db.js         SQLite schema + settings/alerts helpers (node:sqlite)
server/feeds.js      CoinGecko / Yahoo / Stooq feeds, caching, feed health, market hours
server/agent.js      scanner scoring engine + agent auto-trade rules + scheduler
server/paper.js      paper account: cash, positions, trades, live portfolio valuation
server/utility.js    Utility Board grading, Meme Spotlight, graded-pick sim entries, /api/report aggregation
server/indicators.js v3: SMA/EMA/RSI/MACD/VWAP/Bollinger/ATR/stochastic/Ichimoku/volume profile (pure math)
server/orders.js     v3: pro order types + fill engine + kill switch
server/pro.js        v3: watchlists, screener, analytics, alert rules, journal, accounts, compare, checklists
server/market.js     v3: market overview/strips, breadth, anomalies, per-stock events, honest-unavailable states
server/live.js       v3: 60s live cycle + SSE push (/api/stream) + freshness
public/              vanilla JS frontend (no build step): index.html, style.css, app.js + pro.css, pro.js (v3)
data/robinhood-universe.json   Robinhood-tradable universe seed
data/utility-research.json     per-coin research: launch dates, utility classification, evidence, risk notes, news
data/stock-research.json       light per-stock research for the report view
test/smoke.js        end-to-end smoke test against a temp DB (runs fill-engine first)
test/fill-engine.js  deterministic fill-engine tests with stubbed prices (no network)
```

State lives in `data/rally.db` (SQLite, WAL). Delete it to start completely fresh.

## API (selected)

| Endpoint | What |
|---|---|
| `GET /api/health` | liveness + feed health + last scan time |
| `GET /api/status` | market open/closed + feed health + settings |
| `GET /api/scanner` / `POST /api/scanner/run` | latest scan / force a scan |
| `GET /api/quote/:symbol`, `GET /api/history/:symbol?days=1\|7\|30\|90` | live quote / chart series + SMA |
| `GET /api/portfolio`, `POST /api/trade`, `POST /api/portfolio/reset` | paper account |
| `GET /api/trades`, `GET /api/suggestions` | trade log / agent suggestions |
| `GET/POST/DELETE /api/picks`, `GET /api/picks/scoreboard` | your picks, scored live |
| `GET /api/alerts`, `POST /api/alerts/read-all` | alerts |
| `GET /api/utility-board` (`?refresh=1` re-grades + runs graded-pick sim cycle) | graded Utility Board + Evaluated & Excluded + Meme Spotlight |
| `GET /api/report/:symbol` | full research report for any universe asset |
| `GET/PUT /api/settings` | agent rules, scan interval, price ceiling, starting cash |

## Configuration (.env)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | 4173 | server port |
| `STARTING_CASH` | 1000 | paper starting cash (Jeff's v2 rule: the sim starts fresh at $1,000) |
| `SCAN_INTERVAL_MIN` | 5 | agent scan interval |
| `AGENT_AUTOTRADE` | true | agent places paper trades automatically |
| `SCANNER_MAX_PRICE` | 0.05 | climbers-board price ceiling |

All of these (plus buy threshold, stop-loss, take-profit) are also editable live in the ⚙️ Settings modal.

## Making it yours on GitHub + MSI (Jeff's steps)

The GitHub App available to Gizmo may not have repo-creation permission, so repo creation is a 30-second manual step:

1. On github.com, create an empty repo: **Add-Interactive/nexus-hood-rally** (no README/gitignore — this repo already has them).
2. From this repo's first checkout:
   ```bash
   git remote add origin https://github.com/Add-Interactive/nexus-hood-rally.git
   git push -u origin main
   ```
3. On the MSI (the local main dev machine), clone it to the standard repos folder:
   ```powershell
   cd C:\dev\repos
   git clone https://github.com/Add-Interactive/nexus-hood-rally.git
   cd nexus-hood-rally
   npm install
   npm start
   ```
4. Open http://localhost:4173 — the agent scans on boot.

## Disclaimer

Nexus Hood Rally is an educational paper-trading simulator. It does not connect to Robinhood or any brokerage, does not place real orders, and nothing it shows or "suggests" is financial advice. Market data comes from public CoinGecko / Yahoo Finance / Stooq endpoints and may be delayed or unavailable; the app marks stale data rather than inventing numbers.
