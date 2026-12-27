'use strict';
/**
 * SQLite persistence via Node's built-in node:sqlite (Node >= 22). No native deps.
 * DB path can be overridden with NHR_DB_PATH (used by the smoke test for a temp DB).
 */
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.NHR_DB_PATH || path.join(__dirname, '..', 'data', 'rally.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  max_price REAL NOT NULL,
  result_count INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  symbol TEXT,
  message TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  symbol TEXT NOT NULL,
  name TEXT,
  asset_type TEXT NOT NULL,
  qty REAL NOT NULL,
  price REAL NOT NULL,
  total REAL NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('agent','manual','graded-pick')),
  rationale TEXT
);
CREATE TABLE IF NOT EXISTS positions (
  symbol TEXT PRIMARY KEY,
  name TEXT,
  asset_type TEXT NOT NULL,
  qty REAL NOT NULL,
  avg_cost REAL NOT NULL,
  opened_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  name TEXT,
  asset_type TEXT NOT NULL,
  entry_price REAL NOT NULL,
  entry_ts INTEGER NOT NULL,
  best_pct REAL NOT NULL DEFAULT 0,
  worst_pct REAL NOT NULL DEFAULT 0,
  note TEXT,
  UNIQUE(symbol)
);
CREATE TABLE IF NOT EXISTS price_points (
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  price REAL NOT NULL,
  PRIMARY KEY (symbol, ts)
);
`);

/* --- v2 migrations -------------------------------------------------------
 * 1) trades.source must accept 'graded-pick' (SQLite CHECK is fixed at
 *    CREATE time, so an existing v1 table is rebuilt in place).
 * 2) Jeff's v2 rule: the sim starts FRESH at $1,000. Existing v1 databases
 *    are RESET on upgrade (positions/trades cleared, cash set to $1,000) —
 *    the clean option, chosen over migrating a $10,000 balance. Runs once,
 *    guarded by meta:balanceVersion. */
{
  const t = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='trades'").get();
  if (t && t.sql && !t.sql.includes('graded-pick')) {
    db.exec(`
      ALTER TABLE trades RENAME TO trades_v1;
      CREATE TABLE trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('buy','sell')),
        symbol TEXT NOT NULL,
        name TEXT,
        asset_type TEXT NOT NULL,
        qty REAL NOT NULL,
        price REAL NOT NULL,
        total REAL NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('agent','manual','graded-pick')),
        rationale TEXT
      );
      INSERT INTO trades (id, ts, side, symbol, name, asset_type, qty, price, total, source, rationale)
        SELECT id, ts, side, symbol, name, asset_type, qty, price, total, source, rationale FROM trades_v1;
      DROP TABLE trades_v1;
    `);
  }
  const ver = db.prepare("SELECT value FROM settings WHERE key = 'meta:balanceVersion'").get();
  if (!ver) {
    db.exec('DELETE FROM positions; DELETE FROM trades;');
    db.prepare("INSERT INTO settings (key, value) VALUES ('cfg:startingCash', '1000') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('account:cash', '1000') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('meta:balanceVersion', '2')").run();
    db.prepare('INSERT INTO alerts (ts, kind, symbol, message) VALUES (?, ?, NULL, ?)')
      .run(Date.now(), 'system', 'Paper sim reset for v2: fresh $1,000 starting balance (Jeff\'s rule). Any v1 positions/trades were cleared by the upgrade reset.');
  }
}

/* --- v3 migrations: pro workstation -------------------------------------
 * New tables for working orders, watchlists, alert rules, annotations,
 * journal notes/tags, checklists, equity snapshots, screener presets,
 * multiple paper accounts + cash ledger. All additive; account_id defaults
 * to 1 (the original account) so v1/v2 data keeps working untouched. */
db.exec(`
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  account_id INTEGER NOT NULL DEFAULT 1,
  symbol TEXT NOT NULL,
  name TEXT,
  asset_type TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  type TEXT NOT NULL CHECK (type IN ('market','limit','stop','stop-limit','trailing-stop','bracket')),
  qty REAL,
  amount_usd REAL,
  limit_price REAL,
  stop_price REAL,
  trail_pct REAL,
  take_profit_price REAL,
  stop_loss_price REAL,
  expiry TEXT NOT NULL DEFAULT 'gtc',
  time_in_force TEXT,
  status TEXT NOT NULL DEFAULT 'working' CHECK (status IN ('working','triggered','filled','partial','cancelled','expired','rejected')),
  filled_qty REAL NOT NULL DEFAULT 0,
  avg_fill_price REAL,
  peak_price REAL,
  parent_id INTEGER,
  oco_group TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  note TEXT,
  created_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  event TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS watchlists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS watchlist_items (
  watchlist_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  note TEXT,
  added_ts INTEGER NOT NULL,
  PRIMARY KEY (watchlist_id, symbol)
);
CREATE TABLE IF NOT EXISTS alert_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  symbol TEXT,
  watchlist_id INTEGER,
  kind TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  snoozed_until INTEGER,
  last_fired_ts INTEGER,
  last_state TEXT,
  label TEXT
);
CREATE TABLE IF NOT EXISTS annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  price REAL,
  text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS trade_notes (
  trade_id INTEGER PRIMARY KEY,
  note TEXT,
  tags TEXT
);
CREATE TABLE IF NOT EXISTS position_notes (
  symbol TEXT PRIMARY KEY,
  thesis TEXT,
  updated_ts INTEGER
);
CREATE TABLE IF NOT EXISTS checklists (
  symbol TEXT NOT NULL,
  item TEXT NOT NULL,
  checked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (symbol, item)
);
CREATE TABLE IF NOT EXISTS equity_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL DEFAULT 1,
  ts INTEGER NOT NULL,
  equity REAL NOT NULL,
  cash REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS screener_presets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  params TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recent_symbols (
  symbol TEXT PRIMARY KEY,
  ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  starting_cash REAL NOT NULL,
  created_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cash_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL DEFAULT 1,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  amount REAL NOT NULL,
  note TEXT
);
`);
for (const [table, col, ddl] of [
  ['trades', 'account_id', 'ALTER TABLE trades ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1'],
  ['trades', 'order_id', 'ALTER TABLE trades ADD COLUMN order_id INTEGER'],
  ['positions', 'account_id', 'ALTER TABLE positions ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1'],
]) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
  if (!cols.includes(col)) db.exec(ddl);
}
// positions PK was symbol-only in v1/v2; per-account positions need (account_id, symbol).
// SQLite can't alter a PK — rebuild once, guarded by a meta flag.
{
  const done = db.prepare("SELECT value FROM settings WHERE key = 'meta:positionsV3'").get();
  if (!done) {
    const t = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='positions'").get();
    if (t && !t.sql.includes('PRIMARY KEY (account_id, symbol)')) {
      db.exec(`
        ALTER TABLE positions RENAME TO positions_v2;
        CREATE TABLE positions (
          account_id INTEGER NOT NULL DEFAULT 1,
          symbol TEXT NOT NULL,
          name TEXT,
          asset_type TEXT NOT NULL,
          qty REAL NOT NULL,
          avg_cost REAL NOT NULL,
          opened_ts INTEGER NOT NULL,
          updated_ts INTEGER NOT NULL,
          PRIMARY KEY (account_id, symbol)
        );
        INSERT INTO positions (account_id, symbol, name, asset_type, qty, avg_cost, opened_ts, updated_ts)
          SELECT account_id, symbol, name, asset_type, qty, avg_cost, opened_ts, updated_ts FROM positions_v2;
        DROP TABLE positions_v2;
      `);
    }
    db.prepare("INSERT INTO settings (key, value) VALUES ('meta:positionsV3', '1')").run();
  }
  if (!db.prepare('SELECT id FROM accounts WHERE id = 1').get()) {
    db.prepare('INSERT INTO accounts (id, name, starting_cash, created_ts) VALUES (1, ?, ?, ?)')
      .run('Main Sim', 1000, Date.now());
  }
  if (!db.prepare("SELECT id FROM watchlists WHERE name = 'My Watchlist'").get()) {
    const info = db.prepare('INSERT INTO watchlists (name, created_ts) VALUES (?, ?)').run('My Watchlist', Date.now());
    const wlId = Number(info.lastInsertRowid);
    const seed = new Set(['BTC', 'ETH', 'SOL', 'SHIB', 'PEPE']);
    for (const p of db.prepare('SELECT symbol FROM picks').all()) seed.add(p.symbol);
    for (const p of db.prepare('SELECT symbol FROM positions').all()) seed.add(p.symbol);
    const ins = db.prepare('INSERT OR IGNORE INTO watchlist_items (watchlist_id, symbol, added_ts) VALUES (?, ?, ?)');
    for (const s of seed) ins.run(wlId, s, Date.now());
  }
}

/* --- v9 migrations: operator authority -----------------------------------
 * 1) trades.source must accept 'operator' (the operator's own placements,
 *    RULING 1) — same CHECK-rebuild pattern as the v2 'graded-pick'
 *    migration, now copying the v3 columns (account_id, order_id) too.
 * 2) positions.source: durable tag for WHO opened the position
 *    ('manual' | 'agent' | 'graded-pick' | 'operator'). Additive column;
 *    existing rows default to 'manual' — they are NOT retroactively
 *    tagged operator or agent. */
{
  const t = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='trades'").get();
  if (t && t.sql && !t.sql.includes("'operator'")) {
    db.exec(`
      ALTER TABLE trades RENAME TO trades_v8;
      CREATE TABLE trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('buy','sell')),
        symbol TEXT NOT NULL,
        name TEXT,
        asset_type TEXT NOT NULL,
        qty REAL NOT NULL,
        price REAL NOT NULL,
        total REAL NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('agent','manual','graded-pick','operator')),
        rationale TEXT,
        account_id INTEGER NOT NULL DEFAULT 1,
        order_id INTEGER
      );
      INSERT INTO trades (id, ts, side, symbol, name, asset_type, qty, price, total, source, rationale, account_id, order_id)
        SELECT id, ts, side, symbol, name, asset_type, qty, price, total, source, rationale, account_id, order_id FROM trades_v8;
      DROP TABLE trades_v8;
    `);
  }
  const pcols = db.prepare('PRAGMA table_info(positions)').all().map(r => r.name);
  if (!pcols.includes('source')) {
    db.exec("ALTER TABLE positions ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
  }
}

function getSetting(key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}
function addAlert(kind, symbol, message) {
  db.prepare('INSERT INTO alerts (ts, kind, symbol, message) VALUES (?, ?, ?, ?)')
    .run(Date.now(), kind, symbol || null, message);
}

module.exports = { db, getSetting, setSetting, addAlert, DB_PATH };
