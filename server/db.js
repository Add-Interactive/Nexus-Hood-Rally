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
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('agent','manual')),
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
