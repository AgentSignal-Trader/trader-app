import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEngine, makeStrategy, FakeExchange } from "./helpers.mjs";

const { db } = await loadEngine();
const {
  positionsFromFills, labelEndings, uptimeFacts, replayRule, settingsMismatches,
  describeChanges, snapshotOf, buildFindings, reviewStrategy, conditionText,
} = await import("../review.mjs");

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 1);
const fill = (hours, dir, sz, px, extra = {}) => ({ coin: "NEAR", time: T0 + hours * H, dir, sz: String(sz), px: String(px), closedPnl: "0", fee: "0.01", startPosition: "0", ...extra });

// ── positions from fills ─────────────────────────────────────────────────────

test("fills become positions: open, close, still open", () => {
  const p = positionsFromFills([
    fill(0, "Open Long", 10, 4),
    fill(5, "Close Long", 10, 3.68, { closedPnl: "-3.2", startPosition: "10" }),
    fill(6, "Open Long", 5, 3.7),
    { ...fill(7, "Open Long", 1, 9), coin: "BTC" },          // another coin is ignored
  ], "NEAR");
  assert.equal(p.length, 2);
  assert.equal(p[0].entry_price, 4);
  assert.equal(p[0].exit_price, 3.68);
  assert.equal(p[0].move_pct, -8);
  assert.equal(p[0].pnl, -3.2);
  assert.equal(p[0].close_ms, T0 + 5 * H);
  assert.equal(p[1].close_ms, null);
  assert.equal(p[1].size, 5);
});

test("adding to a position averages the entry; a split entry is one position", () => {
  const p = positionsFromFills([
    fill(0, "Open Long", 3.3, 3.3373),
    fill(0, "Open Long", 9.1, 3.3373, { startPosition: "3.3" }),
    fill(9, "Close Long", 12.4, 3.0687, { closedPnl: "-3.33", startPosition: "12.4" }),
  ], "NEAR");
  assert.equal(p.length, 1);
  assert.equal(p[0].size, 12.4);
  assert.equal(p[0].entry_price, 3.3373);
  assert.equal(p[0].adds, 1);
});

test("a position opened before the window gets its entry back from the close", () => {
  // Added 8 to an existing 12.7, then closed all 20.7 for -12.80
  const p = positionsFromFills([
    fill(0, "Open Long", 8, 3.7659, { startPosition: "12.7" }),
    fill(5, "Close Long", 20.7, 3.7375, { closedPnl: "-12.801294", startPosition: "20.7" }),
  ], "NEAR");
  assert.equal(p.length, 1);
  assert.equal(p[0].open_ms, null);
  assert.equal(p[0].size, 20.7);
  assert.ok(Math.abs(p[0].entry_price - 4.3559) < 0.001);     // 3.7375 + 12.80/20.7
  assert.equal(p[0].pnl, -12.8);
});

test("shorts and liquidations", () => {
  const p = positionsFromFills([
    fill(0, "Open Short", 10, 4),
    fill(3, "Close Short", 10, 3.8, { closedPnl: "2", startPosition: "-10" }),
    fill(4, "Open Long", 10, 4),
    fill(6, "Close Long", 10, 2.7, { closedPnl: "-13", startPosition: "10", liquidation: { liquidatedUser: "0xabc" } }),
  ], "NEAR");
  assert.equal(p[0].side, "short");
  assert.equal(p[0].move_pct, 5);
  assert.equal(p[1].liquidated, true);
});

test("endings come from the app's own trade log", () => {
  const at = h => new Date(T0 + h * H).toISOString().slice(0, 19).replace("T", " ");
  const positions = [
    { close_ms: T0 + 1 * H, liquidated: false },
    { close_ms: T0 + 2 * H, liquidated: false },
    { close_ms: T0 + 3 * H, liquidated: false },
    { close_ms: T0 + 4 * H, liquidated: false },
    { close_ms: T0 + 5 * H, liquidated: true },
    { close_ms: null, liquidated: false },
  ];
  const trades = [
    { created_at: at(1), action: "CLOSED 10 NEAR @ ~$3.7" },
    { created_at: at(2), action: "TRAIL STOP @ $4.1 (best $4.3)" },
    { created_at: at(3), action: "CLOSED NEAR @ ~$1.798 [manual]" },
    { created_at: at(9), action: "ENTERED LONG 5 NEAR" },
  ];
  assert.deepEqual(labelEndings(positions, trades).map(p => p.ended), ["rule", "trail", "manual", "exchange", "liquidated", "open"]);
});

// ── uptime ───────────────────────────────────────────────────────────────────

test("uptime counts runs against the schedule and lists the gaps", () => {
  const from = T0, to = T0 + 48 * H;
  const times = [];
  for (let m = 0; m < 48 * 60; m += 30) {
    const h = m / 60;
    if (h >= 10 && h < 22) continue;                 // 12 hours off
    times.push(T0 + m * 60_000);
  }
  const u = uptimeFacts(times, 30, from, to);
  assert.equal(u.runs, 72);
  assert.ok(u.ran_pct > 70 && u.ran_pct < 80);
  assert.equal(u.gaps.length, 1);
  assert.ok(Math.abs(u.gaps[0].hours - 12.5) < 0.01);
  assert.equal(u.longest_gap_hours, 12.5);
});

test("uptime with no runs, and judged from the first run", () => {
  assert.equal(uptimeFacts([], 30, T0, T0 + 24 * H).runs, 0);
  // Strategy first ran 20 hours into a 24 hour window and never missed after
  const times = [];
  for (let m = 20 * 60; m <= 24 * 60; m += 30) times.push(T0 + m * 60_000);
  const u = uptimeFacts(times, 30, T0, T0 + 24 * H);
  assert.equal(u.ran_pct, 100);
  assert.equal(u.gaps.length, 0);
});

// ── rule replay ──────────────────────────────────────────────────────────────

/** 4h candles: 60 flat warm-up, then a fall and a partial recovery. */
function candles() {
  const out = [];
  let price = 4;
  for (let i = 0; i < 120; i++) {
    if (i >= 60 && i < 80) price *= 0.985;          // falls about 26%
    else if (i >= 80 && i < 95) price *= 1.012;     // recovers part of it
    const c = +price.toFixed(4);
    out.push({ t: T0 + i * 4 * H, h: +(c * 1.01).toFixed(4), l: +(c * 0.99).toFixed(4), c });
  }
  return out;
}
const SELL = { operator: "AND", conditions: [
  { field: "rsi", op: "gte", value: 80, period: 14, interval: "4h" },
  { field: "pct_above_entry", op: "gte", value: 10 },
] };

test("an exit rule that is never true says how close it came", () => {
  const cs = candles();
  const fromMs = cs[60].t;
  const pos = [{ side: "long", open_ms: cs[80].t, close_ms: null, entry_price: cs[80].c }];
  const r = replayRule({ rules: SELL, candles: cs, fromMs, positions: pos, side: "long" });
  assert.equal(r.true_candles, 0);
  assert.equal(r.operator, "AND");
  const rsi = r.conditions[0];
  assert.equal(rsi.text, "RSI(14, 4h) ≥ 80");
  assert.equal(rsi.true_pct, 0);
  assert.ok(rsi.highest > 0 && rsi.highest < 100);
  assert.ok(r.per_position[0].candles_held > 30);
  assert.ok(r.per_position[0].best_gain_pct > 15);          // recovered about 19% from the entry
  assert.equal(r.per_position[0].rule_true_candles, 0);
});

test("with OR the same position would have been closed by the gain target", () => {
  const cs = candles();
  const pos = [{ side: "long", open_ms: cs[80].t, close_ms: null, entry_price: cs[80].c }];
  const r = replayRule({ rules: { ...SELL, operator: "OR" }, candles: cs, fromMs: cs[60].t, positions: pos, side: "long" });
  assert.ok(r.true_candles > 0);
});

test("an entry rule is counted over every candle; unknown fields are not replayed", () => {
  const cs = candles();
  const r = replayRule({ rules: { operator: "AND", conditions: [{ field: "rsi", op: "lte", value: 45, period: 14 }] }, candles: cs, fromMs: cs[60].t });
  assert.equal(r.candles, 60);
  assert.ok(r.true_pct > 20);
  assert.equal(replayRule({ rules: { operator: "AND", conditions: [{ field: "adx", op: "lte", value: 20 }] }, candles: cs, fromMs: cs[60].t }), null);
  assert.equal(replayRule({ rules: { operator: "AND", conditions: [] }, candles: cs, fromMs: 0 }), null);
});

test("condition text", () => {
  assert.equal(conditionText({ field: "pct_above_entry", op: "gte", value: 10 }), "gain since entry ≥ 10%");
  assert.equal(conditionText({ field: "close", op: "lt", value: 2.5 }), "price < 2.5");
});

// ── settings ─────────────────────────────────────────────────────────────────

test("settings that differ between the app, the site and the exchange", () => {
  const strategy = { tp_pct: 25, trail_pct: 5, sl_pct: 12, leverage: 3 };
  const m = settingsMismatches({
    strategy, siteRisk: { tp_pct: 15, trail_pct: 2, sl_pct: 8, leverage: 5 },
    position: { szi: "6.8", entryPx: "2.6242" }, stops: [{ triggerPrice: 2.4142, size: 6.8, side: "sell" }],
  });
  assert.deepEqual(m.map(x => x.code), ["take_profit", "trail", "stop_loss", "leverage", "stop_order_differs"]);
  assert.equal(m[4].order_pct, 8);

  const same = settingsMismatches({ strategy: { tp_pct: 15, sl_pct: 8, leverage: 5 }, siteRisk: { tp_pct: 15, sl_pct: 8, leverage: 5 },
    position: { szi: "1", entryPx: "100" }, stops: [{ triggerPrice: 92, size: 1 }] });
  assert.deepEqual(same, []);

  const noStop = settingsMismatches({ strategy: { sl_pct: 8 }, siteRisk: {}, position: { szi: "1", entryPx: "100" }, stops: [] });
  assert.equal(noStop[0].code, "no_stop_order");
  assert.deepEqual(settingsMismatches({ strategy: { sl_pct: 8 }, siteRisk: {}, position: null, stops: [] }), []);
});

test("changes between two reviews are described in words", () => {
  const site = (exitValue, op = "AND") => ({
    long_entry: { operator: "AND", conditions: [{ field: "rsi", op: "lte", value: 45, period: 14, interval: "4h" }] },
    long_exit: { operator: op, conditions: [{ field: "rsi", op: "gte", value: exitValue, period: 14, interval: "4h" }, { field: "pct_above_entry", op: "gte", value: 10 }] },
    risk: { leverage: 5, sl_pct: 8 },
  });
  const a = snapshotOf({ leverage: 3, tp_pct: 25, sl_pct: 12 }, site(80));
  const b = snapshotOf({ leverage: 1, tp_pct: 25, sl_pct: 12 }, site(55, "OR"));
  const changes = describeChanges(a, b);
  assert.equal(changes.length, 2);
  assert.match(changes[0], /^Sell rule: was "RSI\(14, 4h\) ≥ 80 and gain since entry ≥ 10%", now "RSI\(14, 4h\) ≥ 55 or gain since entry ≥ 10%"/);
  assert.match(changes[1], /In this app: leverage was 3, now 1/);
  assert.deepEqual(describeChanges(a, a), []);
  assert.deepEqual(describeChanges(null, a), []);
});

// ── whole review ─────────────────────────────────────────────────────────────

class ReviewExchange extends FakeExchange {
  constructor(opts, { fills, candles }) { super(opts); this._fills = fills; this._candles = candles; }
  async getFills() { return this._fills; }
  async getCandles() { return this._candles.map(k => ({ t: k.t, h: String(k.h), l: String(k.l), c: String(k.c) })); }
}

const DEF = {
  name: "NEAR Mean Reversion", universe: { symbol: "NEAR" }, exchange: "hyperliquid",
  long_entry: JSON.stringify({ operator: "AND", conditions: [{ field: "rsi", op: "lte", value: 45, period: 14, interval: "4h", source: "trigger" }] }),
  long_exit: JSON.stringify(SELL),
  risk: JSON.stringify({ mode: "scalp", leverage: 5, sl_pct: 8, tp_pct: 15, trail_pct: 2 }),
};

test("a review: stops on the exchange, an exit rule that cannot fire, and saved history", async () => {
  const cs = candles();
  const now = cs.at(-1).t + 4 * H;
  const s = makeStrategy(db, { name: "NEAR Mean Reversion", tp_pct: 25, trail_pct: 5 });
  db.setStrategySlPct(s.id, 12);
  const strategy = db.getStrategy(s.id);

  // Two stop-outs the app never logged, then a position still open
  const e1 = cs[62].c, e2 = cs[70].c, e3 = cs[80].c;
  const fills = [
    { coin: "NEAR", time: cs[62].t + H, dir: "Open Long", sz: "10", px: String(e1), closedPnl: "0", fee: "0.01", startPosition: "0" },
    { coin: "NEAR", time: cs[68].t + H, dir: "Close Long", sz: "10", px: String(+(e1 * 0.92).toFixed(4)), closedPnl: String(+(-e1 * 0.08 * 10).toFixed(2)), fee: "0.01", startPosition: "10" },
    { coin: "NEAR", time: cs[70].t + H, dir: "Open Long", sz: "10", px: String(e2), closedPnl: "0", fee: "0.01", startPosition: "0" },
    { coin: "NEAR", time: cs[76].t + H, dir: "Close Long", sz: "10", px: String(+(e2 * 0.92).toFixed(4)), closedPnl: String(+(-e2 * 0.08 * 10).toFixed(2)), fee: "0.01", startPosition: "10" },
    { coin: "NEAR", time: cs[80].t + H, dir: "Open Long", sz: "6.8", px: String(e3), closedPnl: "0", fee: "0.01", startPosition: "0" },
  ];
  const exchange = new ReviewExchange({ mid: cs.at(-1).c, szi: 6.8, entryPx: e3 }, { fills, candles: cs });
  exchange.stops = [{ id: 1, asset: "NEAR", side: "sell", size: 6.8, triggerPrice: +(e3 * 0.92).toFixed(4) }];

  let siteCalls = 0;
  const siteCheck = async (sent) => {
    siteCalls++;
    assert.equal(sent.long_exit.operator, "AND");                 // rules arrive parsed, not as JSON text
    assert.equal(sent.risk.sl_pct, 12);                           // this app's stop and take-profit, not the site's 8 and 15
    assert.equal(sent.risk.tp_pct, 25);
    assert.equal(sent.risk.mode, "scalp");
    return {
      check: { from: "2024-11-27", to: "2026-11-27", interval: "4h", rules: [], outcomes: { closed: 111, by_rule: 10, by_stop: 67 },
        warnings: [
          { level: "caution", code: "long_exit_rarely_true", message: "The sell rule was true on only 1% of candles." },
          { level: "problem", code: "liquidations", message: "3 positions were liquidated." },
          { level: "note", code: "stop_cost", message: "Each stop-loss costs about 40%." },
        ] },
      variations: { periods: [], caveats: [], current: { label: "Current rules", changes: [], beat_current_in: null, strategy: {} },
        variations: [{ label: "No leverage", changes: ["No leverage (now 5x)"], trades: 112, total_trades_pct: 64.5, beat_current_in: 2, small_sample: false, strategy: { big: "object" } }] },
    };
  };

  const review = await reviewStrategy(strategy.id, { windowDays: 10, deps: { exchange, def: DEF, siteCheck, now } });
  const codes = review.findings.map(f => f.code);

  assert.equal(review.facts.positions.length, 3);
  assert.deepEqual(review.facts.positions.map(p => p.ended), ["exchange", "exchange", "open"]);
  assert.equal(review.facts.unlogged_closes, 2);
  assert.equal(review.facts.exit_rule.true_candles, 0);
  assert.ok(codes.includes("exit_never_true"));
  assert.ok(codes.includes("how_positions_ended"));
  assert.ok(codes.includes("unlogged_closes"));
  assert.ok(codes.includes("open_position"));
  assert.ok(codes.includes("never_ran"));                           // no runs recorded in this test
  assert.ok(codes.includes("no_clear_improvement"));
  assert.ok(!codes.includes("no_changes_since"));                   // first review: nothing to compare with

  const settings = review.findings.find(f => f.code === "settings_differ");
  assert.equal(settings.details.length, 4);                         // take-profit, trail, stop-loss, leverage
  const longer = review.findings.find(f => f.code === "longer_history");
  assert.deepEqual(longer.details, ["3 positions were liquidated."]); // the repeat and the note are left out
  assert.equal(longer.level, "problem");

  // Stored without each variation's full strategy object
  assert.equal(review.facts.site.variations.rows[0].strategy, undefined);
  assert.equal(siteCalls, 1);
  assert.equal(db.getLatestReview(strategy.id).id, review.id);
  assert.equal(exchange.calls.length, 0);                           // a review places and cancels nothing

  // A second review after the app's leverage changed says so
  db.upsertStrategy({ ...strategy, leverage: 1 });
  const second = await reviewStrategy(strategy.id, { windowDays: 10, deps: { exchange, def: DEF, siteCheck, now: now + 2 * 24 * H } });
  const since = second.findings.find(f => f.code === "changes_since");
  assert.match(since.message, /In this app: leverage was 3, now 1/);
  assert.equal(db.listReviews(strategy.id).length, 2);
  assert.equal(exchange.calls.length, 0);
});

test("a review still completes when the exchange and the site cannot be reached", async () => {
  const s = makeStrategy(db);
  const exchange = new FakeExchange();
  exchange.getPosition = async () => { throw new Error("network down"); };
  const review = await reviewStrategy(s.id, { deps: { exchange, def: null, siteCheck: async () => { throw new Error("offline"); } } });
  assert.ok(review.facts.position_error);
  assert.ok(review.facts.rules_error);
  assert.ok(review.findings.some(f => f.code === "fills_unavailable"));
  await assert.rejects(() => reviewStrategy("no-such-strategy"), /Strategy not found/);
});

test("findings: a sell missed while the app was off is called out", () => {
  const f = buildFindings({
    window_days: 30, positions: [], mismatches: [],
    exit_rule: { operator: "OR", candles: 40, true_candles: 6, true_pct: 15, conditions: [] },
    uptime: { runs: 100, ran_pct: 60, first_run: "2026-11-01 00:00", longest_gap_hours: 30, gaps: [{ from: "a", to: "b", hours: 30 }] },
    exit_true_during_gaps: 4,
  });
  assert.ok(f.some(x => x.code === "missed_exit" && x.level === "problem"));
  assert.ok(!f.some(x => x.code === "gaps_cost_nothing"));
});

// ── scheduled reviews ────────────────────────────────────────────────────────

const { losingStreak, reviewDue, runDueReviews } = await import("../review.mjs");
const { renderReviewBody } = await import("../review-page.mjs");
const analyst = await import("../analyst.mjs");

test("losing streak: entries with no close between mean the exchange closed them", () => {
  const t = (action, pnl = null) => ({ action, pnl });
  // The real NEAR log from November: five entries in a row
  assert.equal(losingStreak([t("CLOSED 20.7 NEAR", -12.8), t("ENTERED LONG 15.2"), t("ENTERED LONG 12.4"), t("ENTERED LONG 10.1"), t("ENTERED LONG 8.2"), t("ENTERED LONG 6.8")]), 5);
  assert.equal(losingStreak([t("ENTERED LONG 1"), t("CLOSED 1", 3), t("ENTERED LONG 1")]), 0);
  assert.equal(losingStreak([t("ENTERED LONG 1"), t("CLOSED 1", -1), t("ENTERED LONG 1"), t("TRAIL STOP @ $4", 2)]), 0);
  assert.equal(losingStreak([t("ENTERED LONG 1"), t("LIQUIDATED"), t("ENTERED LONG 1"), t("CLOSED 1", -2)]), 2);
  assert.equal(losingStreak([]), 0);
});

test("when a review is due", () => {
  const now = Date.UTC(2026, 10, 27, 12);
  const at = ms => ({ created_at: new Date(ms).toISOString().slice(0, 19).replace("T", " ") });
  const DAYMS = 86_400_000;
  const stops = [{ action: "ENTERED LONG" }, { action: "ENTERED LONG" }, { action: "ENTERED LONG" }, { action: "ENTERED LONG" }];
  assert.equal(reviewDue({ schedule: "off", latest: null, tradesSince: stops, now }), null);
  assert.equal(reviewDue({ schedule: "weekly", latest: null, tradesSince: [], now }), "weekly");            // never reviewed
  assert.equal(reviewDue({ schedule: "weekly", latest: at(now - 3 * DAYMS), tradesSince: [], now }), null);
  assert.equal(reviewDue({ schedule: "weekly", latest: at(now - 8 * DAYMS), tradesSince: [], now }), "weekly");
  assert.equal(reviewDue({ schedule: "weekly", latest: at(now - 3 * DAYMS), tradesSince: stops, now }), "stopouts");
  assert.equal(reviewDue({ schedule: "weekly", latest: at(now - 2 * 3_600_000), tradesSince: stops, now }), null);   // one a day at most
});

test("due reviews run, add a summary when the skill is on, and raise a notice", async () => {
  for (const s of db.getActiveStrategies()) db.setStrategyActive(s.id, false);
  const s = makeStrategy(db, { name: "Scheduled" });
  const exchange = new FakeExchange();
  const summarised = [];
  const deps = { exchange, def: null, siteCheck: async () => { throw new Error("offline"); }, summarise: async id => { summarised.push(id); } };

  assert.deepEqual(await runDueReviews({ schedule: "off", deps }), []);
  const done = await runDueReviews({ schedule: "weekly", deps });
  assert.equal(done.length, 1);
  assert.equal(done[0].trigger, "weekly");
  assert.deepEqual(summarised, [done[0].review_id]);
  const alert = db.getOpenAlerts().find(a => a.strategy_id === s.id && a.code === "review_ready");
  assert.match(alert.message, /Scheduled: a review is ready/);
  assert.deepEqual(await runDueReviews({ schedule: "weekly", deps }), []);       // not again the same day
  assert.equal(exchange.calls.length, 0);
});

// ── the reviewer skill ───────────────────────────────────────────────────────

test("the reviewer skill summarises a saved review, within the daily cap", async () => {
  const s = makeStrategy(db);
  const id = db.insertReview({ strategy_id: s.id, window_days: 30, snapshot: null,
    facts: { strategy: { name: s.name }, window_days: 30, positions: [{ side: "long", ended: "exchange", pnl: -4.41 }], site: null },
    findings: [{ level: "problem", code: "exit_never_true", message: "Your sell rule was never true." }] });

  process.env.CLAUDE_SKILL_REVIEWER = "false";
  delete process.env.AGENT_API_KEY;
  await assert.rejects(() => analyst.summariseReview(id), /switched off/);

  // No Claude Code, but an account key: agentsignal.app is asked, and answers for an alpha plan only
  process.env.AGENT_API_KEY = "a307_test";
  const answer = (status, body) => async (url, opts) => { asked = { url, opts }; return { ok: status === 200, status, json: async () => body }; };
  let asked = null;
  await assert.rejects(() => analyst.summariseReview(id, { fetcher: answer(403, { error: "no" }) }), /alpha plan/);
  assert.equal(db.getReview(id).summary, null);
  const viaSite = db.insertReview({ strategy_id: s.id, window_days: 30, facts: { strategy: { name: "NEAR" } }, findings: [{ level: "problem", message: "Sell rule never true." }], snapshot: null });
  assert.equal(await analyst.summariseReview(viaSite, { fetcher: answer(200, { summary: "What happened: site." }) }), "What happened: site.");
  assert.match(asked.url, /\/api\/review\/summarise$/);
  assert.equal(asked.opts.headers.Authorization, "Bearer a307_test");
  assert.match(asked.opts.body, /Sell rule never true/);
  assert.ok(!("system" in JSON.parse(asked.opts.body)) && !asked.opts.body.includes("strategy reviewer inside"));   // the instructions live on the site
  assert.equal(db.getReview(viaSite).summary_by, "site");
  delete process.env.AGENT_API_KEY;

  Object.assign(process.env, { CLAUDE_SKILL_REVIEWER: "true", CLAUDE_ANALYST_DAILY_CAP: "500" });
  let seen = null;
  const run = async (prompt, opts) => { seen = { prompt, opts }; return "What happened: four stops."; };
  assert.equal(await analyst.summariseReview(id, { run }), "What happened: four stops.");
  assert.match(seen.prompt, /Your sell rule was never true/);
  assert.match(seen.opts.systemPrompt, /strategy reviewer/);
  assert.match(seen.opts.systemPrompt, /do not tell the owner what to do/);
  assert.equal(db.getReview(id).summary, "What happened: four stops.");
  // Already written: returned without another call
  assert.equal(await analyst.summariseReview(id, { run: async () => { throw new Error("should not be called"); } }), "What happened: four stops.");

  process.env.CLAUDE_ANALYST_DAILY_CAP = "1";
  const other = db.insertReview({ strategy_id: s.id, window_days: 30, facts: {}, findings: [], snapshot: null });
  await assert.rejects(() => analyst.summariseReview(other, { run }), /Daily limit reached/);
  await assert.rejects(() => analyst.summariseReview(999999, { run }), /Review not found|Daily limit/);
  process.env.CLAUDE_ANALYST_DAILY_CAP = "500";

  const skills = analyst.skillsStatus();
  assert.deepEqual(skills.map(k => k.id), ["alert_explainer", "strategy_reviewer"]);
  assert.equal(skills[1].enabled, true);
});

// ── the page ─────────────────────────────────────────────────────────────────

test("the review page escapes what it shows and offers the right next step", () => {
  const strategy = { id: "abc", name: "<b>NEAR</b>", symbol: "NEAR-USD" };
  const empty = renderReviewBody({ strategy, review: null, builderUrl: "https://agentsignal.app/scalper?load=abc" });
  assert.match(empty, /Run review/);
  assert.ok(!empty.includes("<b>NEAR</b>"));

  const review = {
    id: 7, created_at: "2026-11-27 15:00:00", window_days: 30, trigger: "manual", summary: null,
    findings: [{ level: "problem", code: "x", message: "Sell rule <never> true", details: ["a & b"] }],
    facts: {
      positions: [{ opened: "2026-11-11 23:06", closed: null, side: "long", size: 6.8, entry_price: 2.6242, exit_price: null, move_pct: null, pnl: 0, ended: "open", replay: { best_gain_pct: 24.9 } }],
      rules: { buy: "RSI ≤ 45", sell: "RSI ≥ 80" }, uptime: { runs: 10, expected_runs: 12, ran_pct: 83.3, first_run: "x", gaps: [] },
      site: { from: "2024-11-27", to: "2026-11-27", variations: { periods: [{ from: "2024-11-27", to: "2025-07-27" }], caveats: ["Past prices."],
        current: { changes: [], trades: 112, win_rate: 37.5, total_trades_pct: 144, max_drawdown_pct: 616.7, period_returns_pct: [-246.1], beat_current_in: null },
        rows: [{ changes: ["No leverage (now 5x)"], trades: 112, win_rate: 37.5, total_trades_pct: 64.5, max_drawdown_pct: 89.7, period_returns_pct: [-25.4], beat_current_in: 2, small_sample: false }] } },
    },
  };
  const off = renderReviewBody({ strategy, review, claudeFound: true, reviewerOn: false, builderUrl: "https://agentsignal.app/scalper?load=abc" });
  assert.match(off, /Sell rule &lt;never&gt; true/);
  assert.match(off, /a &amp; b/);
  assert.match(off, /Turn on/);
  assert.match(off, /No leverage \(now 5x\)/);
  assert.match(off, /still open/);
  const alpha = renderReviewBody({ strategy, review, claudeFound: false, reviewerOn: false, siteSummary: true, builderUrl: "x" });
  assert.match(alpha, /onclick="summarise\(this, 7\)"/);
  assert.match(alpha, /alpha plan/);
  assert.match(renderReviewBody({ strategy, review: { ...review, summary: "x", summary_by: "site" }, builderUrl: "x" }), /Claude on agentsignal\.app/);
  const on = renderReviewBody({ strategy, review, claudeFound: true, reviewerOn: true, builderUrl: "x" });
  assert.match(on, /onclick="summarise\(this, 7\)"/);
  const done = renderReviewBody({ strategy, review: { ...review, summary: "What happened: <stops>." }, reviewerOn: true, builderUrl: "x" });
  assert.match(done, /What happened: &lt;stops&gt;\./);
  assert.ok(!done.includes("onclick=\"summarise("));
});
