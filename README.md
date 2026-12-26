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
public/              vanilla JS frontend (no build step): index.html, style.css, app.js
data/robinhood-universe.json   Robinhood-tradable universe seed
test/smoke.js        end-to-end smoke test against a temp DB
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
| `GET/PUT /api/settings` | agent rules, scan interval, price ceiling, starting cash |

## Configuration (.env)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | 4173 | server port |
| `STARTING_CASH` | 10000 | paper starting cash |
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
