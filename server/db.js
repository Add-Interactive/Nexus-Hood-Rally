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
