import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEngine, makeStrategy, FakeExchange } from "./helpers.mjs";

const { db } = await loadEngine();
const { fundingAt, journalRows, summarise, factorsOf, saveJournal } = await import("../journal.mjs");
const { readingsAt, reviewStrategy } = await import("../review.mjs");

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 1);

// ── funding at entry ─────────────────────────────────────────────────────────

test("funding at entry is the mean of the eight hours before, as a yearly percentage", () => {
  const history = Array.from({ length: 24 }, (_, i) => ({ t: T0 + i * H, rate: i < 16 ? 0.00001 : 0.00003 }));
  // Hours 16..23 are the last eight before T0 + 23.5h: all 0.00003 an hour.
  assert.equal(fundingAt(history, T0 + 23.5 * H), 26.28);
  // A rate after the position opened is not used.
  assert.equal(fundingAt(history, T0 + 0.5 * H), 8.76);
  assert.equal(fundingAt(history, T0 - H), null);
  assert.equal(fundingAt([], T0), null);
  assert.equal(fundingAt(null, T0), null);
});

// ── what the entry rule read ─────────────────────────────────────────────────

test("readings come from the last candle closed before the position opened", () => {
  // 4h candles falling steadily, so RSI is low.
  const candles = Array.from({ length: 60 }, (_, i) => ({ t: T0 + i * 4 * H, h: 100 - i + 1, l: 100 - i - 1, c: 100 - i }));
  const rules = { operator: "AND", conditions: [
    { field: "rsi", op: "lte", value: 45, period: 14, interval: "4h" },
    { field: "close", op: "lt", value: 10 },
    { field: "pct_above_entry", op: "gte", value: 10 },       // means nothing at entry: left out
    { field: "adx", op: "gte", value: 20 },                   // not worked out here: value null
  ] };
  // Opened one hour into candle 50: candle 49 is the last that had closed.
  const r = readingsAt({ rules, candles, atMs: T0 + 50 * 4 * H + H });
  assert.equal(r.candle, new Date(T0 + 49 * 4 * H).toISOString().slice(0, 16).replace("T", " "));
  assert.equal(r.conditions.length, 3);
  assert.equal(r.conditions[0].name, "RSI(14, 4h)");
  assert.equal(r.conditions[0].value, 0);
  assert.equal(r.conditions[0].met, true);
  assert.equal(r.conditions[1].value, 51);
  assert.equal(r.conditions[1].met, false);
  assert.equal(r.conditions[2].value, null);
  assert.equal(r.conditions[2].met, null);

  assert.equal(readingsAt({ rules, candles, atMs: T0 + H }), null);      // no candle had closed yet
  assert.equal(readingsAt({ rules: null, candles, atMs: T0 + 9 * 4 * H }), null);
});

// ── summary ──────────────────────────────────────────────────────────────────

const row = (i, { rsi, funding, move, pnl, ended = "rule" }) => ({
  strategy_id: "s", side: "long", open_ms: T0 + i * 24 * H, close_ms: T0 + i * 24 * H + 5 * H,
  move_pct: move, pnl, fees: 0.1, ended,
  context: { entry: { conditions: [{ name: "RSI(14, 4h)", value: rsi, met: true }] }, funding_apr_pct: funding },
});

test("the summary splits each entry reading at its middle and counts results after fees", () => {
  const rows = [];
  // Ten positions opened on a low RSI that gained, ten on a higher RSI that lost.
  for (let i = 0; i < 10; i++) rows.push(row(i, { rsi: 20 + i, funding: 5, move: 2, pnl: 1 }));
  for (let i = 10; i < 20; i++) rows.push(row(i, { rsi: 35 + i, funding: 30, move: -3, pnl: -1.5, ended: "exchange" }));
  const s = summarise(rows);

  assert.equal(s.all.positions, 20);
  assert.equal(s.all.wins, 10);
  assert.equal(s.all.net_usd, -7);                          // 10 × 0.9 − 10 × 1.6
  assert.equal(s.small_sample, false);
  assert.deepEqual(s.by_ending.map(e => [e.ended, e.positions]), [["rule", 10], ["exchange", 10]]);

  const rsi = s.factors.find(f => f.name === "RSI(14, 4h) at entry");
  assert.equal(rsi.too_few, false);
  assert.equal(rsi.lower.positions, 10);
  assert.equal(rsi.lower.win_pct, 100);
  assert.equal(rsi.lower.mean_move_pct, 2);
  assert.equal(rsi.upper.win_pct, 0);
  assert.equal(rsi.upper.mean_move_pct, -3);
  assert.equal(rsi.split_at, 37);                           // between 29 and 45
  assert.equal(rsi.small_sample, false);
  assert.ok(s.factors.some(f => f.name === "Funding at entry (% a year)"));
});

test("a win that fees turn into a loss is not counted as a win", () => {
  const s = summarise([row(0, { rsi: 30, funding: 1, move: 0.1, pnl: 0.05 })]);
  assert.equal(s.all.wins, 0);
  assert.equal(s.all.net_usd, -0.05);
});

test("few positions: said so, and a reading known for too few is not split", () => {
  const rows = Array.from({ length: 5 }, (_, i) => row(i, { rsi: 30 + i, funding: null, move: 1, pnl: 1 }));
  const s = summarise(rows);
  assert.equal(s.small_sample, true);
  assert.equal(s.factors.length, 1);
  assert.equal(s.factors[0].too_few, true);
  assert.equal(s.factors[0].positions, 5);
  assert.deepEqual(factorsOf(rows[0]), { "RSI(14, 4h) at entry": 30 });
  assert.equal(summarise([]), null);
  assert.equal(summarise(null), null);
});

// ── storage ──────────────────────────────────────────────────────────────────

test("a position is stored once: a later review does not rewrite what it was opened on", () => {
  const s = makeStrategy(db);
  const facts = (buy) => ({
    rules: { buy, sell: "RSI ≥ 80" }, stop_loss_pct: 8, take_profit_pct: 15,
    positions: [
      { side: "long", open_ms: T0, close_ms: T0 + 5 * H, entry_price: 4, exit_price: 4.2, size: 10, move_pct: 5, pnl: 2, fees: 0.02, ended: "rule", funding_apr_pct: 11 },
      { side: "long", open_ms: T0 + 9 * H, close_ms: null, entry_price: 4.1, size: 10, ended: "open" },     // still open: not journalled
      { side: "long", open_ms: null, close_ms: T0 + 2 * H, entry_price: 4, exit_price: 3.9, ended: "exchange" }, // opened before the period
    ],
  });
  assert.equal(journalRows(s, facts("RSI ≤ 45")).length, 1);
  assert.equal(saveJournal(s, facts("RSI ≤ 45")), 1);
  assert.equal(saveJournal(s, facts("RSI ≤ 30")), 0);
  const stored = db.getJournal(s.id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].context.rules.buy, "RSI ≤ 45");
  assert.equal(stored[0].context.funding_apr_pct, 11);
  assert.equal(stored[0].context.leverage, 3);
});

// ── a whole review fills the journal ─────────────────────────────────────────

class JournalExchange extends FakeExchange {
  constructor(opts, { fills, candles, funding }) { super(opts); this._fills = fills; this._candles = candles; this._funding = funding; }
  async getFills() { return this._fills; }
  async getCandles() { return this._candles.map(k => ({ t: k.t, h: String(k.h), l: String(k.l), c: String(k.c) })); }
  async getFundingHistory() { return this._funding; }
}

test("a review records its closed positions with the entry readings and funding", async () => {
  const now = T0 + 12 * 24 * H;
  const start = now - 40 * 24 * H;
  const cs = Array.from({ length: 240 }, (_, i) => {
    const c = 4 + Math.sin(i / 5) * 0.4;
    return { t: start + i * 4 * H, h: c + 0.05, l: c - 0.05, c };
  });
  const at = i => cs[i].t + H;
  const fill = (i, dir, px, extra = {}) => ({ coin: "NEAR", time: at(i), dir, sz: "10", px: String(px), closedPnl: "0", fee: "0.01", startPosition: "0", ...extra });
  const fills = [
    fill(200, "Open Long", 3.7),
    fill(206, "Close Long", 3.9, { closedPnl: "2", startPosition: "10" }),
    fill(220, "Open Long", 3.8),
  ];
  const funding = Array.from({ length: 24 * 45 }, (_, i) => ({ t: start + i * H, rate: 0.00002 }));
  const exchange = new JournalExchange({ mid: 3.8, szi: 10, entryPx: 3.8 }, { fills, candles: cs, funding });
  const s = makeStrategy(db, { risk_mode: "scalp" });
  const def = {
    name: "NEAR", universe: { symbol: "NEAR" }, exchange: "hyperliquid",
    long_entry: JSON.stringify({ operator: "AND", conditions: [{ field: "rsi", op: "lte", value: 45, period: 14, interval: "4h" }] }),
    long_exit: JSON.stringify({ operator: "AND", conditions: [{ field: "rsi", op: "gte", value: 80, period: 14, interval: "4h" }] }),
    risk: JSON.stringify({ mode: "scalp", leverage: 3, sl_pct: 8 }),
  };
  const siteCheck = async () => ({ check: { rules: [], outcomes: {}, warnings: [] }, variations: null });

  const review = await reviewStrategy(s.id, { windowDays: 10, deps: { exchange, def, siteCheck, now } });
  assert.equal(review.facts.journal_error, undefined);
  assert.equal(review.facts.journal.all.positions, 1);
  assert.equal(review.facts.journal.small_sample, true);

  const stored = db.getJournal(s.id);
  assert.equal(stored.length, 1);                              // the open position is not journalled
  assert.equal(stored[0].ended, "exchange");
  assert.equal(stored[0].context.funding_apr_pct, 17.52);      // 0.00002 an hour
  assert.equal(stored[0].context.entry.conditions[0].name, "RSI(14, 4h)");
  assert.equal(typeof stored[0].context.entry.conditions[0].value, "number");
  assert.equal(stored[0].context.rules.buy.includes("RSI"), true);

  // The same positions reviewed again add nothing.
  await reviewStrategy(s.id, { windowDays: 10, deps: { exchange, def, siteCheck, now: now + H } });
  assert.equal(db.getJournal(s.id).length, 1);
  assert.equal(exchange.calls.length, 0);                      // a review places and cancels nothing
});
