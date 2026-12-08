/**
 * db.mjs — local SQLite database
 * Stores strategies, signal history, and trade log.
 * No cloud database required.
 */

import Database from "better-sqlite3";
import { mkdirSync } from "fs";
import { resolve } from "path";
import { DATA_DIR } from "./paths.mjs";
import { getSecret, setSecret, deleteSecret, primeSecrets, walletSecret, cosmosSecret, bitcoinSecret, solanaSecret, vaultSecret, vaultTouchSecret, secretStoreKind } from "./secrets.mjs";

mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(resolve(DATA_DIR, "trader.db"));
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS strategies (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    symbol            TEXT NOT NULL DEFAULT 'BTC-USD',
    leverage          INTEGER NOT NULL DEFAULT 1,
    position_size_usd REAL,
    exchange          TEXT NOT NULL DEFAULT 'hyperliquid',
    interval_minutes  INTEGER NOT NULL DEFAULT 60,
    last_run_at       TEXT,
    active            INTEGER NOT NULL DEFAULT 0,
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS signals (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy_id TEXT NOT NULL,
    date        TEXT NOT NULL,
    signal      TEXT NOT NULL,
    price       REAL,
    notes       TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(strategy_id, date)
  );

  CREATE TABLE IF NOT EXISTS trades (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy_id TEXT NOT NULL,
    date        TEXT NOT NULL DEFAULT (date('now')),
    action      TEXT NOT NULL,
    asset       TEXT NOT NULL,
    size        REAL,
    price       REAL,
    leverage    INTEGER,
    pnl         REAL,
    result_json TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ── Migrations ────────────────────────────────────────────────────────────────
for (const col of [
  "ALTER TABLE strategies ADD COLUMN tp_pct REAL",
  "ALTER TABLE strategies ADD COLUMN trail_pct REAL",
  "ALTER TABLE strategies ADD COLUMN sl_pct REAL",
  "ALTER TABLE strategies ADD COLUMN max_size_usd REAL",
  "ALTER TABLE strategies ADD COLUMN cooldown_minutes INTEGER",
  "ALTER TABLE strategies ADD COLUMN subscription_period TEXT",
  "ALTER TABLE strategies ADD COLUMN subscription_expires_at TEXT",
  "ALTER TABLE strategies ADD COLUMN option_mode TEXT",
  "ALTER TABLE strategies ADD COLUMN dte_target INTEGER",
  "ALTER TABLE strategies ADD COLUMN delta_target REAL",
  "ALTER TABLE strategies ADD COLUMN contracts INTEGER",
]) {
  try { db.exec(col); } catch {}
}

// ── Strategies ────────────────────────────────────────────────────────────────

export function getStrategies() {
  return db.prepare("SELECT * FROM strategies ORDER BY created_at DESC").all();
}

export function getActiveStrategies() {
  return db.prepare("SELECT * FROM strategies WHERE active = 1").all();
}

export function getStrategy(id) {
  return db.prepare("SELECT * FROM strategies WHERE id = ?").get(id);
}

export function upsertStrategy({ id, name, symbol, leverage, position_size_usd, exchange, interval_minutes, tp_pct, trail_pct, sl_pct, max_size_usd, cooldown_minutes, subscription_period }) {
  // A strategy that is not here yet is being added, not edited. An Accumulate plan added again starts a new run: a record
  // left from an earlier one (a strategy removed by an older copy of the app, which did not clear it) must not resume it.
  if (!db.prepare("SELECT 1 FROM strategies WHERE id = ?").get(id)) {
    try { db.prepare("DELETE FROM accumulate_state WHERE strategy_id = ?").run(id); } catch { /* the table is made further down, on first load */ }
  }
  db.prepare(`
    INSERT INTO strategies (id, name, symbol, leverage, position_size_usd, exchange, interval_minutes, tp_pct, trail_pct, sl_pct, max_size_usd, cooldown_minutes, subscription_period)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      symbol = excluded.symbol,
      leverage = excluded.leverage,
      position_size_usd = excluded.position_size_usd,
      exchange = excluded.exchange,
      interval_minutes = excluded.interval_minutes,
      tp_pct = excluded.tp_pct,
      trail_pct = excluded.trail_pct,
      sl_pct = excluded.sl_pct,
      max_size_usd = excluded.max_size_usd,
      cooldown_minutes = excluded.cooldown_minutes,
      subscription_period = COALESCE(excluded.subscription_period, strategies.subscription_period)
  `).run(id, name, symbol, leverage ?? 1, position_size_usd ?? null, exchange ?? "hyperliquid", interval_minutes ?? 60, tp_pct ?? null, trail_pct ?? null, sl_pct ?? null, max_size_usd ?? null, cooldown_minutes ?? null, subscription_period ?? null);
}

export function setSubscriptionPeriod(id, period) {
  db.prepare("UPDATE strategies SET subscription_period = ? WHERE id = ?").run(period ?? null, id);
}

export function setSubscriptionExpiry(id, expires_at) {
  db.prepare("UPDATE strategies SET subscription_expires_at = ? WHERE id = ?").run(expires_at ?? null, id);
}

export function touchStrategyRun(id) {
  db.prepare("UPDATE strategies SET last_run_at = datetime('now') WHERE id = ?").run(id);
}

export function isStrategyDue(id) {
  const s = db.prepare("SELECT interval_minutes, last_run_at FROM strategies WHERE id = ?").get(id);
  if (!s) return false;
  if (!s.last_run_at) return true;
  const elapsed = (Date.now() - new Date(s.last_run_at + "Z").getTime()) / 60000;
  return elapsed >= s.interval_minutes;
}

// Migrate existing DB
try { db.exec("ALTER TABLE strategies ADD COLUMN exchange TEXT NOT NULL DEFAULT 'hyperliquid'"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN interval_minutes INTEGER NOT NULL DEFAULT 60"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN last_run_at TEXT"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN tp_pct REAL"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN trail_pct REAL"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN max_size_usd REAL"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN cooldown_minutes INTEGER"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN risk_mode TEXT"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN stop_order_id TEXT"); } catch {}
try { db.exec("ALTER TABLE strategies ADD COLUMN sl_pct_adaptive REAL"); } catch {}
// 1 = always use the user's sl_pct; the entry gate's adaptive stop is not applied
try { db.exec("ALTER TABLE strategies ADD COLUMN sl_fixed INTEGER NOT NULL DEFAULT 0"); } catch {}

export function setStrategyRiskMode(id, mode) {
  db.prepare("UPDATE strategies SET risk_mode = ? WHERE id = ?").run(mode ?? null, id);
}

export function setStrategySlPct(id, sl_pct) {
  db.prepare("UPDATE strategies SET sl_pct = ? WHERE id = ?").run(sl_pct ?? null, id);
}

// Stop-loss % computed by the entry gate for the position currently open.
// Kept apart from sl_pct so the user's own setting is never overwritten.
// Cleared (null) when the position closes.
export function setStrategyStopFixed(id, fixed) {
  db.prepare("UPDATE strategies SET sl_fixed = ? WHERE id = ?").run(fixed ? 1 : 0, id);
}

export function setStrategyAdaptiveSl(id, sl_pct) {
  db.prepare("UPDATE strategies SET sl_pct_adaptive = ? WHERE id = ?").run(sl_pct ?? null, id);
}

export function setStrategyStopOrderId(id, oid) {
  db.prepare("UPDATE strategies SET stop_order_id = ? WHERE id = ?").run(oid != null ? String(oid) : null, id);
}

export function getStrategyStopOrderId(id) {
  return db.prepare("SELECT stop_order_id FROM strategies WHERE id = ?").get(id)?.stop_order_id ?? null;
}

// ── TP / Trail state (one row per open position) ──────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS tp_state (
    strategy_id   TEXT PRIMARY KEY,
    entry_price   REAL NOT NULL,
    tp_price      REAL NOT NULL,
    trail_pct     REAL NOT NULL,
    trail_mode    INTEGER NOT NULL DEFAULT 0,
    high_water    REAL,
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export function setTpState({ strategy_id, entry_price, tp_price, trail_pct }) {
  db.prepare(`
    INSERT INTO tp_state (strategy_id, entry_price, tp_price, trail_pct, trail_mode, high_water)
    VALUES (?, ?, ?, ?, 0, NULL)
    ON CONFLICT(strategy_id) DO UPDATE SET
      entry_price = excluded.entry_price,
      tp_price    = excluded.tp_price,
      trail_pct   = excluded.trail_pct,
      trail_mode  = 0,
      high_water  = NULL,
      updated_at  = datetime('now')
  `).run(strategy_id, entry_price, tp_price, trail_pct);
}

export function getTpState(strategy_id) {
  return db.prepare("SELECT * FROM tp_state WHERE strategy_id = ?").get(strategy_id);
}

export function updateTpTrailMode(strategy_id, high_water) {
  db.prepare(`
    UPDATE tp_state SET trail_mode = 1, high_water = ?, updated_at = datetime('now')
    WHERE strategy_id = ?
  `).run(high_water, strategy_id);
}

export function updateTpHighWater(strategy_id, high_water) {
  db.prepare(`
    UPDATE tp_state SET high_water = ?, updated_at = datetime('now')
    WHERE strategy_id = ?
  `).run(high_water, strategy_id);
}

export function clearTpState(strategy_id) {
  db.prepare("DELETE FROM tp_state WHERE strategy_id = ?").run(strategy_id);
}

export function setStrategyActive(id, active) {
  db.prepare("UPDATE strategies SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
}

export function deleteStrategy(id) {
  db.prepare("DELETE FROM strategies WHERE id = ?").run(id);
  // An Accumulate plan's record goes with it: a plan added again starts from the beginning, not in the middle of the old run.
  // What it bought stays in the ledger (swap_holdings): the tokens are still in the wallet.
  try { db.prepare("DELETE FROM accumulate_state WHERE strategy_id = ?").run(id); } catch { /* the table is made further down, on first load */ }
}
/** Correct what a strategy trades. Used by the Accumulate runner, where the plan says it. */
export function setStrategySymbol(id, symbol) {
  db.prepare("UPDATE strategies SET symbol = ? WHERE id = ?").run(symbol, id);
}

// ── Signal events (feed — every fetch) ───────────────────────────────────────

try {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS signal_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy_id TEXT NOT NULL,
      signal      TEXT NOT NULL,
      prev_signal TEXT,
      price       REAL,
      notes       TEXT,
      type        TEXT DEFAULT 'flip',
      created_at  TEXT DEFAULT (datetime('now'))
    )
  `).run();
} catch {}

// Add type column to existing DBs
try { db.prepare("ALTER TABLE signal_events ADD COLUMN type TEXT DEFAULT 'flip'").run(); } catch {}

export function insertSignalEvent({ strategy_id, signal, prev_signal, price, notes, type = "flip" }) {
  db.prepare(`
    INSERT INTO signal_events (strategy_id, signal, prev_signal, price, notes, type)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(strategy_id, signal, prev_signal ?? null, price ?? null, notes ?? null, type);
}

export function getRecentSignalEvents(hours = 48) {
  return db.prepare(`
    SELECT e.*, s.name as strategy_name, s.symbol, s.leverage
    FROM signal_events e
    JOIN strategies s ON s.id = e.strategy_id
    WHERE e.created_at >= datetime('now', '-${hours} hours')
    ORDER BY e.created_at DESC
  `).all();
}

// ── Signals (current state — one row per strategy per day) ────────────────────

export function upsertSignal({ strategy_id, date, signal, price, notes }) {
  // Add updated_at column if it doesn't exist yet
  try { db.prepare("ALTER TABLE signals ADD COLUMN updated_at TEXT").run(); } catch {}
  db.prepare(`
    INSERT INTO signals (strategy_id, date, signal, price, notes, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(strategy_id, date) DO UPDATE SET
      signal = excluded.signal,
      price = excluded.price,
      notes = excluded.notes,
      updated_at = datetime('now')
  `).run(strategy_id, date, signal, price ?? null, notes ?? null);
}

export function getLatestSignal(strategy_id) {
  return db.prepare(`
    SELECT * FROM signals WHERE strategy_id = ?
    ORDER BY date DESC LIMIT 1
  `).get(strategy_id);
}

export function getPriorSignal(strategy_id) {
  const today = new Date().toISOString().slice(0, 10);
  return db.prepare(`
    SELECT * FROM signals WHERE strategy_id = ? AND date < ?
    ORDER BY date DESC LIMIT 1
  `).get(strategy_id, today);
}

export function countSignals() {
  return db.prepare("SELECT COUNT(*) as total FROM signals").get().total;
}

// ── Signal fetch log (one row per actual x402 call) ───────────────────────────

try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signal_fetches (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy_id TEXT NOT NULL,
      network     TEXT,
      cost_usd    REAL NOT NULL DEFAULT 0.01,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
} catch {}

export function logFetch({ strategy_id, network, cost_usd = 0.01 }) {
  db.prepare(`
    INSERT INTO signal_fetches (strategy_id, network, cost_usd)
    VALUES (?, ?, ?)
  `).run(strategy_id, network ?? null, cost_usd);
}

/**
 * This year's logged P&L for strategies on every exchange except one. Used with
 * the excluded exchange's own figures (see getRealizedPnl in hyperliquid.mjs),
 * which are more complete than the log.
 */
export function getYtdPnlExcept(exchange) {
  const year = new Date().getFullYear().toString();
  const row = db.prepare(`
    SELECT COALESCE(SUM(t.pnl), 0) AS total FROM trades t
    JOIN strategies s ON s.id = t.strategy_id
    WHERE t.pnl IS NOT NULL AND t.date LIKE ? AND s.exchange != ?
  `).get(`${year}-%`, exchange);
  return row?.total ?? 0;
}

export function getYtdPnl() {
  const year = new Date().getFullYear().toString();
  const row = db.prepare(
    "SELECT COALESCE(SUM(pnl), 0) as total FROM trades WHERE pnl IS NOT NULL AND date LIKE ?"
  ).get(`${year}-%`);
  return row?.total ?? 0;
}

export function countFetchesToday() {
  return db.prepare(`
    SELECT COUNT(*) as total, COALESCE(SUM(cost_usd), 0) as spend
    FROM signal_fetches
    WHERE date(created_at) = date('now')
  `).get();
}

export function countFetchesTotal() {
  return db.prepare(`
    SELECT COUNT(*) as total, COALESCE(SUM(cost_usd), 0) as spend
    FROM signal_fetches
  `).get();
}

export function getSignalHistory(strategy_id, limit = 30) {
  return db.prepare(`
    SELECT * FROM signals WHERE strategy_id = ?
    ORDER BY date DESC LIMIT ?
  `).all(strategy_id, limit);
}

export function getRecentSignals(hours = 48) {
  return db.prepare(`
    SELECT sig.*, s.name as strategy_name, s.symbol, s.leverage
    FROM signals sig
    JOIN strategies s ON s.id = sig.strategy_id
    WHERE sig.created_at >= datetime('now', '-${hours} hours')
    ORDER BY sig.created_at DESC
  `).all();
}

// ── Trades ────────────────────────────────────────────────────────────────────

export function insertTrade({ strategy_id, action, asset, size, price, leverage, pnl, result, exchange }) {
  // The venue is kept on the row: a removed strategy can no longer say where it traded.
  const venue = exchange ?? result?.exchange ?? result?.venue
    ?? db.prepare("SELECT exchange FROM strategies WHERE id = ?").get(strategy_id)?.exchange ?? null;
  db.prepare(`
    INSERT INTO trades (strategy_id, action, asset, size, price, leverage, pnl, result_json, exchange)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(strategy_id, action, asset, size ?? null, price ?? null, leverage ?? null, pnl ?? null, result ? JSON.stringify(result) : null, venue);
}

// Fills imported from exchanges (trade-import.mjs). Apart from `trades`, which is the app's own log.
db.exec(`CREATE TABLE IF NOT EXISTS exchange_fills (
  venue TEXT NOT NULL, id TEXT NOT NULL, ms INTEGER NOT NULL, asset TEXT NOT NULL, side TEXT NOT NULL,
  qty REAL NOT NULL, usd REAL, fee_usd REAL, effect TEXT, kind TEXT, PRIMARY KEY (venue, id))`);
export function saveExchangeFills(fills) {
  const add = db.prepare("INSERT OR IGNORE INTO exchange_fills (venue, id, ms, asset, side, qty, usd, fee_usd, effect, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  return db.transaction(list => list.reduce((n, f) => n + add.run(f.venue, f.id, f.ms, f.asset, f.side, f.qty, f.usd ?? null, f.fee_usd ?? 0, f.effect ?? null, f.kind ?? "trade").changes, 0))(fills);
}
export function listResultRows() { return db.prepare("SELECT strategy_id, action, pnl, exchange, result_json, date, created_at FROM trades WHERE pnl IS NOT NULL").all(); }
export function listExchangeFills() { return db.prepare("SELECT * FROM exchange_fills").all(); }
export function deleteExchangeFills(venue) { return db.prepare("DELETE FROM exchange_fills WHERE venue = ?").run(venue).changes; }

// The owner's corrections, apart from the imported rows so importing or deleting leaves them alone.
db.exec(`CREATE TABLE IF NOT EXISTS fill_corrections (
  venue TEXT NOT NULL, id TEXT NOT NULL, excluded INTEGER NOT NULL DEFAULT 0, usd REAL, unit_cost REAL, PRIMARY KEY (venue, id))`);
db.exec("CREATE TABLE IF NOT EXISTS import_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
export function listFillCorrections() { return db.prepare("SELECT * FROM fill_corrections").all(); }
export function saveFillCorrection({ venue, id, excluded = false, usd = null, unit_cost = null }) {
  if (!excluded && usd == null && unit_cost == null) return void db.prepare("DELETE FROM fill_corrections WHERE venue = ? AND id = ?").run(venue, id);
  db.prepare("INSERT OR REPLACE INTO fill_corrections (venue, id, excluded, usd, unit_cost) VALUES (?, ?, ?, ?, ?)").run(venue, id, excluded ? 1 : 0, usd, unit_cost);
}
export function getImportSettingRows() { return db.prepare("SELECT * FROM import_settings").all(); }
export function setImportSetting(key, value) { db.prepare("INSERT OR REPLACE INTO import_settings (key, value) VALUES (?, ?)").run(key, value); }

// Migrate existing DB: add pnl column if it doesn't exist yet
try { db.exec("ALTER TABLE trades ADD COLUMN pnl REAL"); } catch {}
// Migrate: the exchange a trade was on. Rows of strategies that still exist are filled in.
try {
  db.exec("ALTER TABLE trades ADD COLUMN exchange TEXT");
  db.exec("UPDATE trades SET exchange = (SELECT exchange FROM strategies WHERE strategies.id = trades.strategy_id)");
} catch {}
// Migrate: add fill_hash for dedup of exchange-sourced events (liquidations)
try { db.exec("ALTER TABLE trades ADD COLUMN fill_hash TEXT"); } catch {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS trades_fill_hash ON trades(fill_hash) WHERE fill_hash IS NOT NULL"); } catch {}

/**
 * Insert a liquidation fill sourced from the exchange (not triggered by the trader).
 * No-ops if this fill_hash already exists.
 * @param {{ coin: string, px: string, sz: string, closedPnl: string, time: number, hash: string }} fill
 * @param {number|null} strategyId
 */
export function insertLiquidationTrade(fill, strategyId) {
  const existing = db.prepare("SELECT id FROM trades WHERE fill_hash = ?").get(fill.hash);
  if (existing) return;
  const ts = new Date(fill.time).toISOString().replace("T", " ").slice(0, 19);
  db.prepare(`
    INSERT INTO trades (strategy_id, action, asset, size, price, pnl, fill_hash, created_at)
    VALUES (?, 'LIQUIDATED', ?, ?, ?, ?, ?, ?)
  `).run(
    strategyId ?? null,
    fill.coin,
    parseFloat(fill.sz),
    parseFloat(fill.px),
    parseFloat(fill.closedPnl),
    fill.hash,
    ts,
  );
}


/** Whose position was this? The last row for the coin before `time` (epoch ms) that belongs to a strategy. */
export function lastStrategyForAsset(asset, time) {
  const at = new Date(time).toISOString().replace("T", " ").slice(0, 19);
  return db.prepare("SELECT strategy_id FROM trades WHERE asset = ? AND created_at <= ? AND strategy_id != 'manual' AND (exchange IS NULL OR exchange = 'hyperliquid') ORDER BY created_at DESC, id DESC LIMIT 1").get(asset, at)?.strategy_id ?? null;
}

/** A trade that happened before the app saw it (lp/history.mjs): dated when it happened, written once per `fill_hash`. → true when added. */
export function insertPastTrade({ strategy_id, action, asset, size, date, created_at, fill_hash, result, pnl }) {
  if (!fill_hash) throw new Error("A past trade needs the transaction it came from.");
  if (hasTradeFill(fill_hash)) return false;
  db.prepare("INSERT INTO trades (strategy_id, date, action, asset, size, price, leverage, pnl, result_json, fill_hash, created_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)")
    .run(strategy_id, date, action, asset, size ?? null, pnl ?? null, result ? JSON.stringify(result) : null, fill_hash, created_at);
  return true;
}
/** Fee collections written without a P&L figure get their dollar value as P&L, like every other collection. Unpriced ones (size 0) are left. → rows changed. */
export function fillCollectPnl() { return db.prepare("UPDATE trades SET pnl = size WHERE strategy_id = 'uniswap' AND action = 'COLLECT FEES' AND pnl IS NULL AND size > 0").run().changes; }
export function hasTradeFill(fill_hash) { return !!db.prepare("SELECT id FROM trades WHERE fill_hash = ?").get(fill_hash); }
/** Every row's result for one strategy id: for finding what is already recorded. */
export function listTradeResults(strategy_id) { return db.prepare("SELECT id, result_json FROM trades WHERE strategy_id = ?").all(strategy_id); }

export function getTradeHistory(strategy_id, limit = 30) {
  return db.prepare(`
    SELECT * FROM trades WHERE strategy_id = ?
    ORDER BY created_at DESC, id DESC LIMIT ?
  `).all(strategy_id, limit);
}

// Returns price from the most recent ENTERED trade for an asset (for spot PnL)
export function getLastEntry(asset) {
  return db.prepare(`
    SELECT price, leverage FROM trades
    WHERE asset = ? AND action LIKE 'ENTERED%'
    ORDER BY created_at DESC LIMIT 1
  `).get(asset) ?? null;
}

export function getLastEntryPrice(asset) {
  return getLastEntry(asset)?.price ?? null;
}

export function getLastStrategyEntry(strategy_id) {
  return db.prepare(`
    SELECT price, leverage, size FROM trades
    WHERE strategy_id = ? AND action LIKE 'ENTERED%'
    ORDER BY created_at DESC LIMIT 1
  `).get(strategy_id) ?? null;
}

export function getAllRecentTrades(limit = 50) {
  return db.prepare(`
    SELECT t.*, s.name as strategy_name FROM trades t
    LEFT JOIN strategies s ON s.id = t.strategy_id
    ORDER BY t.created_at DESC LIMIT ?
  `).all(limit);
}

export function getLastTradeTime(strategy_id) {
  const row = db.prepare(
    "SELECT MAX(created_at) as last_at FROM trades WHERE strategy_id = ?"
  ).get(strategy_id);
  return row?.last_at ?? null;
}

// ── Wallets ───────────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS wallets (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    key               TEXT NOT NULL,
    use_for_trading   INTEGER NOT NULL DEFAULT 1,
    show_on_portfolio INTEGER NOT NULL DEFAULT 1,
    show_on_uniswap   INTEGER NOT NULL DEFAULT 1,
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS vault_watchlist (
    id               TEXT PRIMARY KEY,
    chain            TEXT NOT NULL,
    contract_address TEXT NOT NULL,
    symbol           TEXT,
    decimals         INTEGER NOT NULL DEFAULT 18,
    label            TEXT,
    created_at       TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

export function getVaultWatchlist() {
  return db.prepare("SELECT * FROM vault_watchlist ORDER BY chain, created_at ASC").all();
}

export function addVaultToken({ id, chain, contractAddress, symbol, decimals, label }) {
  db.prepare(`
    INSERT OR REPLACE INTO vault_watchlist (id, chain, contract_address, symbol, decimals, label)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, chain, contractAddress.toLowerCase(), symbol ?? null, decimals ?? 18, label ?? null);
}

export function removeVaultToken(id) {
  db.prepare("DELETE FROM vault_watchlist WHERE id = ?").run(id);
}

// ── Where a wallet's key lives ───────────────────────────────────────────────
//
// On a Mac the key is in the Keychain (secrets.mjs) and the `key` column holds
// only the marker below. Every function here that returns a wallet row fills in
// `key` from the Keychain, so callers read `wallet.key` as they always have and
// never see the marker. A row written before 2026-11-27 still has the key in
// the column until the owner runs the move in Settings (key-migration.mjs).
//
// On a computer with no Keychain the key stays in the column, as before.
export const KEY_IN_KEYCHAIN = "keychain";

/** True when new keys go to the Keychain rather than into this file. */
export const keysGoToKeychain = () => secretStoreKind() !== "none";

let lockAlertRaised = false;
function withKey(row) {
  if (!row) return null;
  if (row.key !== KEY_IN_KEYCHAIN) return row;
  let key;
  try {
    // With fingerprint protection on, the first read opens every wallet key with one touch (secrets.mjs).
    // The same touch opens the passwords of Fast Vaults allowed to sign unattended.
    primeSecrets(db.prepare("SELECT id, key FROM wallets").all().flatMap(r => r.key === KEY_IN_KEYCHAIN ? [walletSecret(r.id)] : r.key === KEY_VAULT ? [vaultSecret(r.id)] : []));
    key = getSecret(walletSecret(row.id));
    if (lockAlertRaised) { lockAlertRaised = false; try { resolveAlert("", "keys_locked"); } catch {} }
  } catch (e) {
    // Locked (the fingerprint was not given): the row is returned without a key, as a missing key is, and says why.
    if (e?.code === "keys_locked" || e?.code === "touch_cancelled") {
      if (!lockAlertRaised) {
        lockAlertRaised = true;
        try { raiseAlert({ code: "keys_locked", level: "critical", message: "Wallet keys are locked: Touch ID was not given. Nothing can be signed or traded with a key wallet until you unlock them in Settings → Wallets." }); } catch {}
      }
      return { ...row, key: null, key_missing: true, key_locked: true };
    }
    throw e;
  }
  // A marker with nothing behind it: say so, rather than hand callers the word "keychain" as a key.
  return key ? { ...row, key } : { ...row, key: null, key_missing: true };
}

/** The Keychain name of every wallet key this app holds, of every kind, and of the vault passwords it may hold. For fingerprint protection (key-migration.mjs). */
export function walletKeySecretNames() {
  return db.prepare("SELECT id, key FROM wallets").all().flatMap(r =>
    r.key === KEY_IN_KEYCHAIN ? [walletSecret(r.id)]
    : r.key === KEY_COSMOS ? [cosmosSecret(r.id)]
    : r.key === KEY_BITCOIN ? [bitcoinSecret(r.id)]
    : r.key === KEY_SOLANA ? [solanaSecret(r.id)]
    : r.key === KEY_VAULT ? [vaultSecret(r.id), vaultTouchSecret(r.id)] : []);
}

/** A key for a new or existing row: stored in the Keychain when there is one. Returns what to put in the column. */
function storeKey(id, key) {
  if (!keysGoToKeychain()) return key;
  const name = walletSecret(id);
  const there = getSecret(name);
  // Two installs on one Mac share the Keychain. Never overwrite a different key under the same name.
  if (there && there !== key) throw new Error(`The Keychain already holds a different key for wallet "${id}". Nothing was changed.`);
  if (!there) setSecret(name, key);
  return KEY_IN_KEYCHAIN;
}

// ── Kinds and roles (wallet-book.mjs) ────────────────────────────────────────
//
// A wallet row is either one the app holds a key for, or an address it only
// watches. A watched row has KEY_NONE in the `key` column and can never sign.
//   kind        how it signs: eoa | hl_agent | scw | address
//   role        what the app may do: watch | manual | automated
//   address     the wallet's address (filled in for key rows the first time the list is built)
//   controller  for a smart contract wallet: the address that controls it
// Everything that returns wallets for SIGNING (listWallets, getTradingWallet)
// leaves watched rows out, so no caller is ever handed a row without a key.
export const KEY_NONE = "none";
// A vault share (vaults.mjs): the share is a file in data/vaults, and signing
// needs the vault's other party (a phone, or VultiServer with the password).
// No key of its own, so it too is left out of everything that signs with a key.
export const KEY_VAULT = "vault";
// A Cosmos key wallet (cosmos/keys.mjs). Its key is in the Keychain under its own
// name and is never returned by anything here: a Cosmos key handed to code that
// signs EVM transactions would sign them, from an address its owner never used.
export const KEY_COSMOS = "cosmos-key";
// A Bitcoin key wallet (bitcoin/keys.mjs): the same rule, for the same reason.
export const KEY_BITCOIN = "bitcoin-key";
// A Solana key wallet (solana/keys.mjs): the same rule.
export const KEY_SOLANA = "solana-key";
const NO_KEY_SQL = `('${KEY_NONE}', '${KEY_VAULT}', '${KEY_COSMOS}', '${KEY_BITCOIN}', '${KEY_SOLANA}')`;
//   sort_order  the owner's order for the list (drag to reorder); NULL = after the ordered ones, oldest first
for (const col of ["kind TEXT", "role TEXT", "address TEXT", "controller TEXT", "sort_order INTEGER"]) {
  try { db.exec(`ALTER TABLE wallets ADD COLUMN ${col}`); } catch {}
}

/** Rows the app holds a key for, as stored, without reading the Keychain. For the move in Settings and its status. */
export function listWalletRowsRaw() {
  return db.prepare(`SELECT * FROM wallets WHERE key NOT IN ${NO_KEY_SQL} ORDER BY created_at ASC`).all();
}

/** Every row, watched ones included, with the key column left out. For the wallet list. */
export function listWalletBookRows() {
  return db.prepare(`SELECT id, name, kind, role, address, controller, hl_account, use_for_trading, show_on_portfolio, show_on_uniswap, created_at, daily_buy_limit_usd,
                            (key NOT IN ${NO_KEY_SQL}) AS has_key, (key = '${KEY_VAULT}') AS is_vault, (key = '${KEY_COSMOS}') AS is_cosmos_key, (key = '${KEY_BITCOIN}') AS is_bitcoin_key, (key = '${KEY_SOLANA}') AS is_solana_key
                     FROM wallets ORDER BY (sort_order IS NULL), sort_order ASC, created_at ASC`).all();
}

/** Save the owner's order for the wallet list: the ids, first to last. Ids not given keep their place after these. */
export function setWalletOrder(ids) {
  const set = db.prepare("UPDATE wallets SET sort_order = ? WHERE id = ?");
  db.transaction(() => { ids.forEach((id, i) => set.run(i, id)); })();
}

/** An address the app only watches. No key is stored for it. */
// A Solana address is case-sensitive; every other kind is stored in lower case.
export function insertWatchWallet({ id, name, address, kind = "address", controller = null }) {
  db.prepare(`
    INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap, kind, role, address, controller)
    VALUES (?, ?, ?, 0, 1, 1, ?, 'watch', ?, ?)
  `).run(id, name, KEY_NONE, kind, kind === "solana" ? String(address) : String(address).toLowerCase(), controller ? String(controller).toLowerCase() : null);
}

/** A vault share the app holds. `kind` is "secure_vault" or "fast_vault". Always Manual: every signature needs the other party. */
export function insertVaultWallet({ id, name, address, kind }) {
  db.prepare(`
    INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap, kind, role, address)
    VALUES (?, ?, ?, 0, 1, 1, ?, 'manual', ?)
  `).run(id, name, KEY_VAULT, kind, String(address).toLowerCase());
}

/** A Cosmos key wallet. The key itself goes to the Keychain (cosmos/keys.mjs), not here. */
export function insertCosmosKeyWallet({ id, name, address }) {
  db.prepare(`
    INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap, kind, role, address)
    VALUES (?, ?, ?, 0, 1, 0, 'cosmos_key', 'manual', ?)
  `).run(id, name, KEY_COSMOS, String(address).toLowerCase());
}
export function getCosmosKeyRow(id) {
  return db.prepare(`SELECT id, name, address FROM wallets WHERE id = ? AND key = '${KEY_COSMOS}'`).get(id) ?? null;
}

/** A Bitcoin key wallet. The key itself goes to the Keychain (bitcoin/keys.mjs), not here. The address keeps its case. */
export function insertBitcoinKeyWallet({ id, name, address }) {
  db.prepare(`
    INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap, kind, role, address)
    VALUES (?, ?, ?, 0, 1, 0, 'bitcoin_key', 'manual', ?)
  `).run(id, name, KEY_BITCOIN, String(address));
}
/** A Solana key wallet. The key itself goes to the Keychain (solana/keys.mjs), not here. The address keeps its case. */
export function insertSolanaKeyWallet({ id, name, address }) {
  db.prepare(`
    INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap, kind, role, address)
    VALUES (?, ?, ?, 0, 1, 0, 'solana_key', 'manual', ?)
  `).run(id, name, KEY_SOLANA, String(address));
}
export function getSolanaKeyRow(id) {
  return db.prepare(`SELECT id, name, address FROM wallets WHERE id = ? AND key = '${KEY_SOLANA}'`).get(id) ?? null;
}
export function getBitcoinKeyRow(id) {
  return db.prepare(`SELECT id, name, address FROM wallets WHERE id = ? AND key = '${KEY_BITCOIN}'`).get(id) ?? null;
}

/** Record what the wallet list worked out or the owner chose. Only the given fields change. */
export function setWalletMeta(id, meta) {
  const fields = [], values = [];
  for (const k of ["kind", "role", "address", "controller", "name"]) {
    if (meta[k] === undefined) continue;
    fields.push(`${k} = ?`);
    values.push(meta[k] == null ? null : (k === "address" || k === "controller") ? String(meta[k]).toLowerCase() : meta[k]);
  }
  if (!fields.length) return;
  db.prepare(`UPDATE wallets SET ${fields.join(", ")} WHERE id = ?`).run(...values, id);
}

/** Mark a row as held in the Keychain. The caller has already stored and checked the key there. */
export function markWalletKeyInKeychain(id) {
  db.prepare("UPDATE wallets SET key = ? WHERE id = ?").run(KEY_IN_KEYCHAIN, id);
}

export function maybeCreateDefaultWallet(key) {
  const count = db.prepare(`SELECT COUNT(*) as c FROM wallets WHERE key NOT IN ${NO_KEY_SQL}`).get().c;
  if (count === 0 && key) {
    db.prepare(`
      INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap)
      VALUES ('wallet-default', 'Default', ?, 1, 1, 1)
    `).run(storeKey("wallet-default", key));
  }
}

export function listWallets() {
  return listWalletRowsRaw().map(withKey);
}

// A wallet whose key is a Hyperliquid trading-only key (API wallet): `hl_account`
// is the address of the account it trades for. NULL for an ordinary wallet,
// whose key is the account's own. See security-plan.md, step 1.
try { db.exec("ALTER TABLE wallets ADD COLUMN hl_account TEXT"); } catch {}

export function insertWallet({ id, name, key, hl_account = null }) {
  // A trading-only key holds nothing itself, so it is kept off the portfolio and Uniswap views.
  const shown = hl_account ? 0 : 1;
  db.prepare(`
    INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap, hl_account)
    VALUES (?, ?, ?, 0, ?, ?, ?)
  `).run(id, name, storeKey(id, key), shown, shown, hl_account ? String(hl_account).toLowerCase() : null);
}

/** Rewrite the database file so deleted rows (a removed key) do not linger in it or its journal. */
export function compactDatabase() {
  try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch {}
  try { db.exec("VACUUM"); } catch {}
  try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch {}
}

export function getWallet(id) {
  const row = db.prepare("SELECT * FROM wallets WHERE id = ?").get(id) ?? null;
  if (row?.key === KEY_NONE) return { ...row, key: null, watch_only: true };
  if (row?.key === KEY_VAULT) return { ...row, key: null, vault: true };
  if (row?.key === KEY_COSMOS) return { ...row, key: null, cosmos_key: true };
  if (row?.key === KEY_BITCOIN) return { ...row, key: null, bitcoin_key: true };
  if (row?.key === KEY_SOLANA) return { ...row, key: null, solana_key: true };
  return withKey(row);
}

export function deleteWallet(id) {
  db.prepare("DELETE FROM wallets WHERE id = ?").run(id);
  try { deleteSecret(walletSecret(id)); } catch (e) { console.warn(`[db] could not remove the Keychain item for wallet ${id}: ${e.message}`); }
  try { deleteSecret(cosmosSecret(id)); } catch (e) { console.warn(`[db] could not remove the Keychain item for Cosmos wallet ${id}: ${e.message}`); }
  try { deleteSecret(solanaSecret(id)); } catch (e) { console.warn(`[db] could not remove the Keychain item for Solana wallet ${id}: ${e.message}`); }
  try { deleteSecret(bitcoinSecret(id)); } catch (e) { console.warn(`[db] could not remove the Keychain item for Bitcoin wallet ${id}: ${e.message}`); }
}

export function updateWalletFlags(id, flags) {
  const fields = [];
  const values = [];
  if (flags.show_on_portfolio !== undefined) { fields.push("show_on_portfolio = ?"); values.push(flags.show_on_portfolio ? 1 : 0); }
  if (flags.show_on_uniswap   !== undefined) { fields.push("show_on_uniswap = ?");   values.push(flags.show_on_uniswap   ? 1 : 0); }
  if (flags.name              !== undefined) { fields.push("name = ?");               values.push(flags.name); }
  if (!fields.length) return;
  values.push(id);
  db.prepare(`UPDATE wallets SET ${fields.join(", ")} WHERE id = ?`).run(...values);
}

export function setTradingWallet(id) {
  const row = db.prepare("SELECT key FROM wallets WHERE id = ?").get(id);
  if (row?.key === KEY_NONE) throw new Error("A watched address has no key, so it cannot be the trading wallet.");
  if (row?.key === KEY_VAULT) throw new Error("This vault needs its other device for every signature, so strategies cannot trade with it unattended.");
  if (row?.key === KEY_SOLANA) throw new Error("A Solana wallet cannot be the trading wallet: strategies trade on Hyperliquid and the exchanges, not on Solana.");
  if (row?.key === KEY_BITCOIN) throw new Error("A Bitcoin wallet cannot be the trading wallet: strategies trade on Hyperliquid and the exchanges, not on Bitcoin.");
  if (row?.key === KEY_COSMOS) throw new Error("A Cosmos wallet cannot be the trading wallet: strategies trade on Hyperliquid and the exchanges, not on Cosmos.");
  db.prepare("UPDATE wallets SET use_for_trading = 0").run();
  db.prepare("UPDATE wallets SET use_for_trading = 1 WHERE id = ?").run(id);
}

// The single wallet currently flagged for trading, or null. Source of truth for
// which key signs trades / funds Hyperliquid. When the Vultisig vault is the
// active signer (VAULT_ACTIVE=true) all rows are cleared, so this returns null.
export function getTradingWallet() {
  return withKey(db.prepare(`SELECT * FROM wallets WHERE use_for_trading = 1 AND key NOT IN ${NO_KEY_SQL} LIMIT 1`).get() ?? null);
}

// Clear the trading flag on every wallet — used when the Vultisig vault becomes
// the active signer, so no raw-key wallet also claims to be trading.
export function clearTradingWallet() {
  db.prepare("UPDATE wallets SET use_for_trading = 0").run();
}

// ── Staking contracts ─────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS staking_contracts (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    chain        TEXT NOT NULL DEFAULT 'arbitrum',
    address      TEXT NOT NULL,
    token_symbol TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

export function listStakingContracts() {
  return db.prepare("SELECT * FROM staking_contracts ORDER BY created_at ASC").all();
}

try { db.exec("ALTER TABLE staking_contracts ADD COLUMN token_address TEXT"); } catch {}

export function insertStakingContract({ id, name, chain, address, token_symbol, token_address }) {
  db.prepare(`
    INSERT INTO staking_contracts (id, name, chain, address, token_symbol, token_address)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, name, chain, address, token_symbol ?? null, token_address ?? null);
}

export function deleteStakingContract(id) {
  db.prepare("DELETE FROM staking_contracts WHERE id = ?").run(id);
}

// ── Account snapshots (equity curve) ─────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS snapshots (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp       TEXT NOT NULL DEFAULT (datetime('now')),
    net_liq         REAL NOT NULL,
    unrealized_pnl  REAL NOT NULL DEFAULT 0,
    realized_pnl    REAL NOT NULL DEFAULT 0,
    total_value     REAL NOT NULL
  )
`);

// Which Hyperliquid account a point was read from. Rows saved before 2026-11-28
// have none: they were read from whichever account the Portfolio page showed
// at the time.
try { db.exec("ALTER TABLE snapshots ADD COLUMN account TEXT"); } catch {}

/** At most one point an hour. Returns true when saved. */
export function insertSnapshot({ net_liq, unrealized_pnl = 0, realized_pnl = 0, total_value, account = null }, now = Date.now()) {
  const last = db.prepare("SELECT MAX(timestamp) as t FROM snapshots").get()?.t;
  if (last) {
    const minutesSince = (now - new Date(last.replace(" ", "T") + "Z").getTime()) / 60000;
    if (minutesSince < 60) return false;
  }
  db.prepare(`
    INSERT INTO snapshots (timestamp, net_liq, unrealized_pnl, realized_pnl, total_value, account)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(new Date(now).toISOString().slice(0, 19).replace("T", " "), net_liq, unrealized_pnl, realized_pnl, total_value ?? net_liq, account ? String(account).toLowerCase() : null);
  return true;
}

/** Every saved point for one account, plus the older rows that name none. Oldest first: [{ t, v }]. */
export function getAccountValuePoints(account) {
  return db.prepare("SELECT timestamp, net_liq FROM snapshots WHERE account IS NULL OR account = ? ORDER BY timestamp ASC")
    .all(String(account ?? "").toLowerCase())
    .map(r => ({ t: new Date(r.timestamp.replace(" ", "T") + "Z").getTime(), v: r.net_liq }));
}

export function getSnapshots(days = 90) {
  return db.prepare(`
    SELECT date(timestamp) as date,
           AVG(net_liq)        as net_liq,
           AVG(unrealized_pnl) as unrealized_pnl,
           AVG(realized_pnl)   as realized_pnl,
           AVG(total_value)    as total_value
    FROM snapshots
    WHERE timestamp >= datetime('now', '-${days} days')
    GROUP BY date(timestamp)
    ORDER BY date ASC
  `).all();
}

export function hasSnapshots() {
  return (db.prepare("SELECT COUNT(*) as c FROM snapshots").get()?.c ?? 0) > 0;
}

export function backfillSnapshotsFromTrades(currentAccountValue) {
  const totalPnl = db.prepare(
    "SELECT COALESCE(SUM(pnl), 0) as total FROM trades WHERE pnl IS NOT NULL"
  ).get()?.total ?? 0;
  const startingValue = currentAccountValue - totalPnl;

  const days = db.prepare(`
    SELECT date, SUM(pnl) as daily_pnl
    FROM trades
    WHERE pnl IS NOT NULL
    GROUP BY date
    ORDER BY date ASC
  `).all();

  let running = startingValue;
  for (const day of days) {
    running += day.daily_pnl;
    db.prepare(`
      INSERT INTO snapshots (timestamp, net_liq, unrealized_pnl, realized_pnl, total_value)
      VALUES (datetime(?, '12:00:00'), ?, 0, ?, ?)
    `).run(day.date, running, running - startingValue, running);
  }
}

// ── Whole-portfolio value over time ──────────────────────────────────────────
// `snapshots` above is the Hyperliquid account only. This is every venue added
// up, with the split kept beside it. At most one row an hour.

db.exec(`
  CREATE TABLE IF NOT EXISTS portfolio_values (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        INTEGER NOT NULL,
    total     REAL NOT NULL,
    venues    TEXT
  )
`);

export const PORTFOLIO_VALUE_EVERY_MS = 60 * 60_000;

/** Saves a point unless one was saved within the hour. Returns true when saved. */
// What the liquidity pools came to, for the Pools tab's chart. Points from before 2026-12-04 have none.
try { db.exec("ALTER TABLE portfolio_values ADD COLUMN pools REAL"); } catch {}

/** Oldest first, with the split: [{ t, venues: [{ name, usd }], pools }]. */
export function getPortfolioHistory(days = 730, now = Date.now()) {
  return db.prepare("SELECT at AS t, venues, pools FROM portfolio_values WHERE at >= ? ORDER BY at ASC").all(now - days * 86_400_000)
    .map(r => ({ t: r.t, venues: JSON.parse(r.venues || "[]"), pools: r.pools }));
}

export function insertPortfolioValue({ total, venues = [], pools = null }, now = Date.now()) {
  if (!Number.isFinite(total) || total <= 0) return false;
  const last = db.prepare("SELECT MAX(at) AS at FROM portfolio_values").get()?.at;
  if (last && now - last < PORTFOLIO_VALUE_EVERY_MS) return false;
  db.prepare("INSERT INTO portfolio_values (at, total, venues, pools) VALUES (?, ?, ?, ?)").run(now, total, JSON.stringify(venues), pools);
  return true;
}

/** Oldest first: [{ t, v }]. */
export function getPortfolioValues(days = 730, now = Date.now()) {
  return db.prepare("SELECT at AS t, total AS v FROM portfolio_values WHERE at >= ? ORDER BY at ASC").all(now - days * 86_400_000);
}

// ── Alerts ────────────────────────────────────────────────────────────────────
// Things a human must look at: a position with no stop, a failed payment, a
// runner that stopped. At most one open alert per (strategy_id, code).

db.exec(`
  CREATE TABLE IF NOT EXISTS alerts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy_id TEXT NOT NULL DEFAULT '',
    code        TEXT NOT NULL,
    level       TEXT NOT NULL DEFAULT 'warning',
    message     TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT
  )
`);

// Claude's explanation of an alert (see analyst.mjs)
try { db.exec("ALTER TABLE alerts ADD COLUMN analysis TEXT"); } catch {}
try { db.exec("ALTER TABLE alerts ADD COLUMN analysis_at TEXT"); } catch {}

db.exec(`
  CREATE TABLE IF NOT EXISTS analyst_calls (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    alert_id   INTEGER,
    model      TEXT,
    ok         INTEGER NOT NULL DEFAULT 1,
    ms         INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

export function getAlert(id) {
  return db.prepare("SELECT * FROM alerts WHERE id = ?").get(id) ?? null;
}

export function setAlertAnalysis(id, analysis) {
  db.prepare("UPDATE alerts SET analysis = ?, analysis_at = datetime('now') WHERE id = ?").run(analysis, id);
}

/** Latest explanation written for the same strategy + alert code within `hours`. */
export function getRecentAnalysis(strategy_id, code, hours = 6) {
  return db.prepare(`
    SELECT analysis, analysis_at FROM alerts
    WHERE strategy_id = ? AND code = ? AND analysis IS NOT NULL
      AND analysis_at >= datetime('now', ?)
    ORDER BY analysis_at DESC LIMIT 1
  `).get(strategy_id ?? "", code, `-${Number(hours)} hours`) ?? null;
}

export function logAnalystCall({ alert_id, model, ok, ms }) {
  db.prepare("INSERT INTO analyst_calls (alert_id, model, ok, ms) VALUES (?, ?, ?, ?)")
    .run(alert_id ?? null, model ?? null, ok ? 1 : 0, ms ?? null);
}

/** Calls made today (UTC), successful or not — what the daily cap counts. */
export function countAnalystCallsToday() {
  return db.prepare("SELECT COUNT(*) AS c FROM analyst_calls WHERE date(created_at) = date('now')").get().c;
}

/**
 * Open an alert, or refresh the message of the one already open.
 * @returns {boolean} true when a new alert was created
 */
export function raiseAlert({ strategy_id = "", code, message, level = "warning" }) {
  const open = db.prepare(
    "SELECT id FROM alerts WHERE strategy_id = ? AND code = ? AND resolved_at IS NULL"
  ).get(strategy_id ?? "", code);
  if (open) {
    db.prepare("UPDATE alerts SET message = ?, level = ?, updated_at = datetime('now') WHERE id = ?")
      .run(message, level, open.id);
    return false;
  }
  db.prepare("INSERT INTO alerts (strategy_id, code, level, message) VALUES (?, ?, ?, ?)")
    .run(strategy_id ?? "", code, level, message);
  return true;
}

export function resolveAlert(strategy_id, code) {
  db.prepare(`
    UPDATE alerts SET resolved_at = datetime('now')
    WHERE strategy_id = ? AND code = ? AND resolved_at IS NULL
  `).run(strategy_id ?? "", code);
}

export function resolveAlertById(id) {
  db.prepare("UPDATE alerts SET resolved_at = datetime('now') WHERE id = ? AND resolved_at IS NULL").run(id);
}

export function getOpenAlerts() {
  return db.prepare(`
    SELECT a.*, s.name AS strategy_name FROM alerts a
    LEFT JOIN strategies s ON s.id = a.strategy_id
    WHERE a.resolved_at IS NULL
    ORDER BY a.created_at DESC
  `).all();
}

/** Alerts created after the given id — used by the desktop app for notifications. */
export function getAlertsAfter(id = 0) {
  return db.prepare("SELECT * FROM alerts WHERE id > ? ORDER BY id ASC").all(id);
}

// ── Liquidity positions: in or out of range at the last look (lp/watch.mjs) ──
// An alert is raised when this changes, not every time a position is seen out of
// range: an alert the owner dismissed stays dismissed until the position moves.
db.exec(`CREATE TABLE IF NOT EXISTS lp_range_state (
  key TEXT PRIMARY KEY, in_range INTEGER NOT NULL, changed_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
export function listLpRangeStates() {
  return db.prepare("SELECT key, in_range, changed_at FROM lp_range_state").all();
}
export function setLpRangeState(key, inRange) {
  db.prepare(`INSERT INTO lp_range_state (key, in_range) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET in_range = excluded.in_range, changed_at = datetime('now')`).run(key, inRange ? 1 : 0);
}
export function deleteLpRangeState(key) {
  db.prepare("DELETE FROM lp_range_state WHERE key = ?").run(key);
}

// ── Positions watched as limit orders (lp/autoclose.mjs) ─────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS lp_limits (
  key TEXT PRIMARY KEY, chain TEXT NOT NULL, version TEXT NOT NULL, token_id TEXT NOT NULL,
  direction TEXT NOT NULL, pending_json TEXT, failures INTEGER NOT NULL DEFAULT 0, armed_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
const lpLimitRow = r => r && { key: r.key, chain: r.chain, version: r.version, token_id: r.token_id, direction: r.direction, failures: r.failures, pending: r.pending_json ? JSON.parse(r.pending_json) : null };
export function listLpLimits() { return db.prepare("SELECT * FROM lp_limits ORDER BY armed_at").all().map(lpLimitRow); }
export function getLpLimit(key) { return lpLimitRow(db.prepare("SELECT * FROM lp_limits WHERE key = ?").get(key)) ?? null; }
export function saveLpLimit(r) {
  db.prepare(`INSERT INTO lp_limits (key, chain, version, token_id, direction, pending_json, failures) VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET direction = excluded.direction, pending_json = excluded.pending_json, failures = excluded.failures`)
    .run(r.key, r.chain, r.version, r.token_id, r.direction, r.pending ? JSON.stringify(r.pending) : null, r.failures ?? 0);
}
export function deleteLpLimit(key) { db.prepare("DELETE FROM lp_limits WHERE key = ?").run(key); }

// ── Liquidity pools the owner added to the Yield page (lp/pools.mjs) ─────────
// A pool is listed so a position can be opened in it. Nothing here is a position or holds funds.
db.exec(`CREATE TABLE IF NOT EXISTS lp_pools (
  id TEXT PRIMARY KEY, chain TEXT NOT NULL, address TEXT NOT NULL, token0 TEXT NOT NULL, token1 TEXT NOT NULL,
  sym0 TEXT NOT NULL, sym1 TEXT NOT NULL, dec0 INTEGER NOT NULL, dec1 INTEGER NOT NULL, fee INTEGER NOT NULL, tick_spacing INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
try { db.exec("ALTER TABLE lp_pools ADD COLUMN version TEXT NOT NULL DEFAULT 'v3'"); } catch {}
try { db.exec("ALTER TABLE lp_pools ADD COLUMN hooks TEXT"); } catch {}          // a V4 pool's hook contract, NULL when it has none
export function listLpPools() { return db.prepare("SELECT * FROM lp_pools ORDER BY created_at ASC").all(); }
export function insertLpPool(r) {
  db.prepare(`INSERT OR REPLACE INTO lp_pools (id, chain, address, token0, token1, sym0, sym1, dec0, dec1, fee, tick_spacing, version, hooks)
              VALUES (@id, @chain, @address, @token0, @token1, @sym0, @sym1, @dec0, @dec1, @fee, @tick_spacing, @version, @hooks)`).run({ version: "v3", hooks: null, ...r });
}
export function deleteLpPool(id) { return db.prepare("DELETE FROM lp_pools WHERE id = ?").run(id).changes; }

// The most strategies may buy through a wallet in a day, in dollars. The owner's own number (Settings → Wallets);
// NULL = no limit. There is no default: a plan's budget and a strategy's position size are the ordinary bounds.
try { db.exec("ALTER TABLE wallets ADD COLUMN daily_buy_limit_usd REAL"); } catch {}
export function setWalletDailyBuyLimit(id, usd) {
  db.prepare("UPDATE wallets SET daily_buy_limit_usd = ? WHERE id = ?").run(usd == null ? null : Number(usd), id);
}

// ── Uniswap as a strategy's venue (exchanges/uniswap.mjs) ────────────────────
// Where a Uniswap strategy trades: the chain, the token's contract and the wallet that signs.
// NULL wallet_id means the trading wallet.
for (const col of ["chain TEXT", "token_address TEXT", "wallet_id TEXT"]) {
  try { db.exec(`ALTER TABLE strategies ADD COLUMN ${col}`); } catch {}
}
export function setStrategyVenue(id, { chain = null, token_address = null, wallet_id = null } = {}) {
  db.prepare("UPDATE strategies SET chain = ?, token_address = ?, wallet_id = ? WHERE id = ?")
    .run(chain, token_address ? String(token_address).toLowerCase() : null, wallet_id, id);
}

// What each strategy bought and still holds. A wallet's balance is not a strategy's
// position: the owner may hold the same token for other reasons, and FLAT must sell
// only what the strategy bought (owner, 2026-12-02). Amounts are whole numbers in the
// token's smallest unit, kept as text. `pending` is a swap that was sent and had no
// receipt yet: nothing else is traded for the strategy until it is settled.
db.exec(`CREATE TABLE IF NOT EXISTS swap_holdings (
  strategy_id TEXT PRIMARY KEY, chain TEXT NOT NULL, token TEXT NOT NULL, wallet TEXT NOT NULL,
  amount_raw TEXT NOT NULL DEFAULT '0', cost_usd_raw TEXT NOT NULL DEFAULT '0', pending TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE TABLE IF NOT EXISTS swap_fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT, strategy_id TEXT NOT NULL, chain TEXT NOT NULL, token TEXT NOT NULL, wallet TEXT NOT NULL,
  side TEXT NOT NULL, token_raw TEXT NOT NULL, usd_raw TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
/** Every strategy's on-chain holding that is not empty, with the strategy's name. For the Positions page. */
export function listSwapHoldings() {
  return db.prepare(`SELECT h.*, s.name AS strategy_name, s.active AS strategy_active FROM swap_holdings h LEFT JOIN strategies s ON s.id = h.strategy_id
                     WHERE h.amount_raw != '0' ORDER BY h.updated_at DESC`).all();
}
export function getSwapHolding(strategy_id) {
  return db.prepare("SELECT * FROM swap_holdings WHERE strategy_id = ?").get(strategy_id) ?? null;
}
export function setSwapPending(strategy_id, { chain, token, wallet }, pending) {
  db.prepare(`INSERT INTO swap_holdings (strategy_id, chain, token, wallet, pending) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(strategy_id) DO UPDATE SET pending = excluded.pending, updated_at = datetime('now')`)
    .run(strategy_id, chain, String(token).toLowerCase(), String(wallet).toLowerCase(), pending ? JSON.stringify(pending) : null);
}
/**
 * Record a swap that is on chain, once. A buy adds what arrived and what it cost; a sell
 * takes away what left and the same share of the cost. → the holding after, or null when
 * this transaction was already recorded.
 */
export const applySwapFill = db.transaction(({ strategy_id, chain, token, wallet, side, token_raw, usd_raw, hash }) => {
  token = String(token).toLowerCase(); wallet = String(wallet).toLowerCase();
  const added = db.prepare("INSERT OR IGNORE INTO swap_fills (strategy_id, chain, token, wallet, side, token_raw, usd_raw, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(strategy_id, chain, token, wallet, side, String(token_raw), String(usd_raw), hash).changes;
  if (!added) return null;
  const h = getSwapHolding(strategy_id);
  // A holding in another token or wallet is not this one: the strategy was pointed somewhere new, and starts from nothing.
  const sameThing = h && h.chain === chain && h.token === token && h.wallet === wallet;
  let amount = sameThing ? BigInt(h.amount_raw) : 0n, cost = sameThing ? BigInt(h.cost_usd_raw) : 0n;
  const t = BigInt(token_raw), u = BigInt(usd_raw);
  if (side === "buy") { amount += t; cost += u; }
  else {
    const sold = t > amount ? amount : t;
    cost = amount > 0n ? cost - cost * sold / amount : 0n;
    amount -= sold;
  }
  db.prepare(`INSERT INTO swap_holdings (strategy_id, chain, token, wallet, amount_raw, cost_usd_raw, pending) VALUES (?, ?, ?, ?, ?, ?, NULL)
              ON CONFLICT(strategy_id) DO UPDATE SET chain = excluded.chain, token = excluded.token, wallet = excluded.wallet,
                amount_raw = excluded.amount_raw, cost_usd_raw = excluded.cost_usd_raw, pending = NULL, updated_at = datetime('now')`)
    .run(strategy_id, chain, token, wallet, amount.toString(), cost.toString());
  return getSwapHolding(strategy_id);
});
/** Dollars (smallest unit) that strategies spent buying through a wallet since a moment, for the daily cap. */
export function swapBoughtSince(wallet, sinceSql) {
  const rows = db.prepare("SELECT usd_raw FROM swap_fills WHERE wallet = ? AND side = 'buy' AND created_at >= ?").all(String(wallet).toLowerCase(), sinceSql);
  return rows.reduce((sum, r) => sum + BigInt(r.usd_raw), 0n);
}

// ── Accumulate plans (accumulate.mjs) ────────────────────────────────────────
// This app's record of a plan it runs: is a run in progress, which scheduled part is next,
// what is left in the reserve, the last dip. One row per strategy, kept as JSON.
db.exec(`CREATE TABLE IF NOT EXISTS accumulate_state (
  strategy_id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
export function getAccumulateState(strategy_id) {
  const row = db.prepare("SELECT state FROM accumulate_state WHERE strategy_id = ?").get(strategy_id);
  try { return row ? JSON.parse(row.state) : null; } catch { return null; }
}
export function setAccumulateState(strategy_id, state) {
  db.prepare(`INSERT INTO accumulate_state (strategy_id, state) VALUES (?, ?)
              ON CONFLICT(strategy_id) DO UPDATE SET state = excluded.state, updated_at = datetime('now')`).run(strategy_id, JSON.stringify(state));
}

// ── Strategy reviews (see review.mjs) ────────────────────────────────────────
// One row per review. `snapshot` is the rules and settings the review looked at,
// so the next review can tell what changed since and whether it helped.

db.exec(`
  CREATE TABLE IF NOT EXISTS strategy_reviews (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy_id TEXT NOT NULL,
    trigger     TEXT NOT NULL DEFAULT 'manual',
    window_days INTEGER,
    facts       TEXT NOT NULL,
    findings    TEXT NOT NULL,
    snapshot    TEXT,
    summary     TEXT,
    summary_at  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

// A variation applied from this review: what changed, and what it replaced (for undo).
try { db.exec("ALTER TABLE strategy_reviews ADD COLUMN applied TEXT"); } catch {}

// A variation being watched from this review: tracked against live prices without being applied.
try { db.exec("ALTER TABLE strategy_reviews ADD COLUMN watching TEXT"); } catch {}

const parseReview = r => r && ({
  ...r,
  facts:    JSON.parse(r.facts),
  findings: JSON.parse(r.findings),
  snapshot: r.snapshot ? JSON.parse(r.snapshot) : null,
  applied:  r.applied ? JSON.parse(r.applied) : null,
  watching: r.watching ? JSON.parse(r.watching) : null,
});

export function setReviewWatching(id, watching) {
  db.prepare("UPDATE strategy_reviews SET watching = ? WHERE id = ?").run(watching ? JSON.stringify(watching) : null, id);
}

/** The review holding the strategy's most recent applied change that has not been undone, or null. */
export function getActiveChange(strategy_id) {
  const r = parseReview(db.prepare("SELECT * FROM strategy_reviews WHERE strategy_id = ? AND applied IS NOT NULL ORDER BY id DESC LIMIT 1").get(strategy_id));
  return r && !r.applied.undone_at ? r : null;
}

/** The review holding the change the strategy is watching now, or null. */
export function getActiveWatch(strategy_id) {
  const r = parseReview(db.prepare("SELECT * FROM strategy_reviews WHERE strategy_id = ? AND watching IS NOT NULL ORDER BY id DESC LIMIT 1").get(strategy_id));
  return r && !r.watching.ended_at ? r : null;
}

export function setReviewApplied(id, applied) {
  db.prepare("UPDATE strategy_reviews SET applied = ? WHERE id = ?").run(applied ? JSON.stringify(applied) : null, id);
}

export function insertReview({ strategy_id, trigger = "manual", window_days, facts, findings, snapshot }) {
  const info = db.prepare(`
    INSERT INTO strategy_reviews (strategy_id, trigger, window_days, facts, findings, snapshot)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(strategy_id, trigger, window_days ?? null, JSON.stringify(facts), JSON.stringify(findings), snapshot ? JSON.stringify(snapshot) : null);
  return Number(info.lastInsertRowid);
}

export function getReview(id) {
  return parseReview(db.prepare("SELECT * FROM strategy_reviews WHERE id = ?").get(id)) ?? null;
}

export function getLatestReview(strategy_id) {
  return parseReview(db.prepare("SELECT * FROM strategy_reviews WHERE strategy_id = ? ORDER BY id DESC LIMIT 1").get(strategy_id)) ?? null;
}

/** Newest first, without the bulky facts — for a history list. */
export function listReviews(strategy_id, limit = 20) {
  return db.prepare(`
    SELECT id, strategy_id, trigger, window_days, findings, summary, created_at
    FROM strategy_reviews WHERE strategy_id = ? ORDER BY id DESC LIMIT ?
  `).all(strategy_id, limit).map(r => ({ ...r, findings: JSON.parse(r.findings) }));
}

// Who wrote the summary: "claude_code" (the owner's own) or "site" (agentsignal.app, alpha plan). Empty on older rows: Claude Code.
try { db.exec("ALTER TABLE strategy_reviews ADD COLUMN summary_by TEXT"); } catch {}
export function setReviewSummary(id, summary, by = "claude_code") {
  db.prepare("UPDATE strategy_reviews SET summary = ?, summary_at = datetime('now'), summary_by = ? WHERE id = ?").run(summary, by, id);
}

// ── Trade journal (see journal.mjs) ──────────────────────────────────────────
// One row per closed position, taken from the exchange's fills when a review
// runs. A review only looks back a set number of days; the journal keeps every
// position it has seen, with what the entry rule read when it opened.

db.exec(`
  CREATE TABLE IF NOT EXISTS trade_journal (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy_id TEXT NOT NULL,
    side        TEXT NOT NULL,
    open_ms     INTEGER NOT NULL,
    close_ms    INTEGER NOT NULL,
    entry_price REAL,
    exit_price  REAL,
    size        REAL,
    move_pct    REAL,
    pnl         REAL,
    fees        REAL,
    ended       TEXT,
    context     TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(strategy_id, open_ms)
  )
`);

/**
 * Add a closed position. A position already in the journal is left as it is:
 * its context records the rules in force when it was first seen, and a later
 * review, run after the rules changed, must not rewrite that.
 * Returns true when a row was added.
 */
export function addJournalRow(row) {
  const info = db.prepare(`
    INSERT INTO trade_journal (strategy_id, side, open_ms, close_ms, entry_price, exit_price, size, move_pct, pnl, fees, ended, context)
    VALUES (@strategy_id, @side, @open_ms, @close_ms, @entry_price, @exit_price, @size, @move_pct, @pnl, @fees, @ended, @context)
    ON CONFLICT(strategy_id, open_ms) DO NOTHING
  `).run({ ...row, context: JSON.stringify(row.context ?? {}) });
  return info.changes > 0;
}

/** Every journal row of a strategy, oldest first, with `context` parsed. */
export function getJournal(strategy_id) {
  return db.prepare("SELECT * FROM trade_journal WHERE strategy_id = ? ORDER BY open_ms ASC").all(strategy_id)
    .map(r => { let context = {}; try { context = JSON.parse(r.context ?? "{}"); } catch {} return { ...r, context }; });
}

/** When each run of the strategy happened (UTC text), oldest first — for uptime. */
export function getRunTimes(strategy_id, sinceIso) {
  return db.prepare(`
    SELECT created_at FROM signal_events
    WHERE strategy_id = ? AND created_at >= ? ORDER BY created_at ASC
  `).all(strategy_id, sinceIso).map(r => r.created_at);
}

/** The app's own trade log since a time (UTC text), oldest first. */
export function getTradesSince(strategy_id, sinceIso) {
  return db.prepare(`
    SELECT * FROM trades WHERE strategy_id = ? AND created_at >= ? ORDER BY created_at ASC
  `).all(strategy_id, sinceIso);
}

// ── Orders placed by hand that have not filled yet (see manual-orders.mjs) ───
// A limit order is not a position. It is recorded here when placed and only
// becomes an "ENTERED" trade when the exchange reports the fill.

db.exec(`
  CREATE TABLE IF NOT EXISTS pending_orders (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    oid         TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    asset       TEXT NOT NULL,
    side        TEXT NOT NULL,
    size        REAL NOT NULL,
    limit_price REAL NOT NULL,
    leverage    INTEGER,
    stop_pct    REAL,
    status      TEXT NOT NULL DEFAULT 'resting',
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT
  )
`);

export function insertPendingOrder({ oid, strategy_id, asset, side, size, limit_price, leverage, stop_pct = null }) {
  const info = db.prepare(`
    INSERT INTO pending_orders (oid, strategy_id, asset, side, size, limit_price, leverage, stop_pct)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(String(oid), strategy_id, asset, side, size, limit_price, leverage ?? null, stop_pct ?? null);
  return Number(info.lastInsertRowid);
}

export function getRestingOrders() {
  return db.prepare("SELECT * FROM pending_orders WHERE status = 'resting' ORDER BY id ASC").all();
}

export function getPendingOrderByOid(oid) {
  return db.prepare("SELECT * FROM pending_orders WHERE oid = ? ORDER BY id DESC LIMIT 1").get(String(oid)) ?? null;
}

/** Put a closed record back to resting: the order turned out to be still open on the exchange. */
export function reopenPendingOrder(id) {
  db.prepare("UPDATE pending_orders SET status = 'resting', resolved_at = NULL WHERE id = ?").run(id);
}
/** The newest trade-log row of a strategy whose action starts with the given text. */
export function getLatestTradeStartingWith(strategy_id, prefix) {
  return db.prepare("SELECT * FROM trades WHERE strategy_id = ? AND substr(action, 1, ?) = ? ORDER BY id DESC LIMIT 1").get(strategy_id, prefix.length, prefix) ?? null;
}
export function resolvePendingOrder(id, status) {
  db.prepare("UPDATE pending_orders SET status = ?, resolved_at = datetime('now') WHERE id = ?").run(status, id);
}

/** Correct what a trade-log row says happened (used when an old row called a resting order "entered"). */
export function setTradeAction(id, action) {
  db.prepare("UPDATE trades SET action = ? WHERE id = ?").run(action, id);
}

/** Manual-order rows from the last few days whose text says a limit order was entered. */
export function getLimitEntryTrades(days = 7) {
  return db.prepare(`
    SELECT * FROM trades
    WHERE created_at >= datetime('now', ?) AND action LIKE '%(limit @%' AND action LIKE '%[manual]%'
      AND (action LIKE 'ENTERED LONG%' OR action LIKE 'SHORTED%')
    ORDER BY id DESC
  `).all(`-${Number(days)} days`);
}
