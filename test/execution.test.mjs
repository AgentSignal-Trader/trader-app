import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEngine, makeStrategy, FakeExchange } from "./helpers.mjs";
import { formatHlPrice } from "../hyperliquid.mjs";

const { db, engine } = await loadEngine();
const { runStrategyOnce, checkTpTrail, parseFill } = engine;

const SCALP = { risk: { mode: "scalp" } };
const PLAIN = { risk: {} };
const run = (strategy, exchange, signal, def = PLAIN) =>
  runStrategyOnce(db.getStrategy(strategy.id), { exchange, def, signalData: { signal, price: exchange.mid } });
const actions = id => db.getTradeHistory(id, 50).map(t => t.action);
const openAlerts = id => db.getOpenAlerts().filter(a => a.strategy_id === id).map(a => a.code);
const sigFigs = s => s.replace(".", "").replace(/^0+/, "").replace(/0+$/, "").length;

test("price format: at most 5 significant figures (the Sep 28 stop rejection)", () => {
  // 4.729 × (1 − 0.0371) = 4.5535… — six figures were sent, Hyperliquid refused
  assert.equal(formatHlPrice(4.729 * (1 - 0.0371), 1), "4.5535");
  assert.equal(formatHlPrice(4.326, 1), "4.326");
  assert.equal(formatHlPrice(2.2281749, 1), "2.2281");
  for (const [px, dec] of [[104233.71, 5], [0.000123456, 0], [16.14837, 2], [296.9753, 2], [3.69671, 1]]) {
    const out = formatHlPrice(px, dec);
    assert.ok(sigFigs(out) <= 5 || /^\d+$/.test(out), `${px} → ${out}`);
    assert.ok((out.split(".")[1]?.length ?? 0) <= 6 - dec, `${px} → ${out} decimals`);
  }
});

test("parseFill reads Hyperliquid statuses and ignores unknown shapes", () => {
  assert.deepEqual(parseFill({ response: { data: { statuses: [{ filled: { totalSz: "2", avgPx: "5.1" } }] } } }), { filled: true, size: 2, price: 5.1 });
  assert.equal(parseFill({ response: { data: { statuses: [{ error: "nope" }] } } }).filled, false);
  assert.equal(parseFill({ response: { data: { statuses: [{ resting: { oid: 1 } }] } } }).filled, false);
  assert.equal(parseFill({ orderId: "abc" }), null);
  assert.equal(parseFill(null), null);
});

test("entry: trade recorded, stop placed from fill price, order id stored", async () => {
  const s = makeStrategy(db, { sl_pct: 5 });
  const ex = new FakeExchange({ mid: 4.0 });
  const r = await run(s, ex, "LONG");
  assert.equal(r.ok, true);
  assert.match(actions(s.id)[0], /^ENTERED LONG /);
  assert.equal(ex.stops.length, 1);
  assert.equal(ex.stops[0].side, "sell");
  assert.ok(Math.abs(ex.stops[0].triggerPrice - 3.8) < 1e-9);
  assert.equal(db.getStrategyStopOrderId(s.id), String(ex.stops[0].id));
  assert.deepEqual(openAlerts(s.id), []);
});

test("stop order fails: position kept, trade still recorded, alert raised, retried next run", async () => {
  const s = makeStrategy(db, { sl_pct: 5 });
  const ex = new FakeExchange({ mid: 4.0 });
  ex.failStop = new Error("Order 0: Invalid TP/SL price. asset=74");
  const r = await run(s, ex, "LONG");
  assert.equal(r.ok, true, "a stop failure is not an execution error");
  assert.match(actions(s.id)[0], /^ENTERED LONG /);
  assert.ok(ex.szi > 0, "position stays open");
  assert.equal(ex.count("stop"), 2, "one retry");
  assert.equal(ex.count("close"), 0);
  assert.deepEqual(openAlerts(s.id), ["stop_missing"]);

  ex.failStop = null;
  await run(s, ex, "LONG");            // unchanged signal → hold cycle
  assert.equal(ex.stops.length, 1, "stop placed on the next run");
  assert.deepEqual(openAlerts(s.id), []);
  await run(s, ex, "LONG");
  assert.equal(ex.stops.length, 1, "no duplicate stop");
});

test("found position already past its stop level: alert only, no stop, no close", async () => {
  // The live NEAR case: long from ~4.73, stop 3.71% → 4.55, price now 3.70
  const s = makeStrategy(db, { sl_pct: 3.71 });
  const ex = new FakeExchange({ mid: 3.70, szi: 12.7, entryPx: 4.729 });
  db.upsertSignal({ strategy_id: s.id, date: new Date().toISOString().slice(0, 10), signal: "LONG", price: 5.25 });
  const r = await run(s, ex, "LONG", SCALP);
  assert.equal(r.ok, true);
  assert.equal(ex.count("stop"), 0);
  assert.equal(ex.count("close"), 0);
  assert.equal(ex.count("market"), 0);
  assert.equal(ex.szi, 12.7);
  assert.deepEqual(openAlerts(s.id), ["stop_breached"]);
  assert.deepEqual(actions(s.id), []);
});

test("entry order does not fill: no trade row, no stop, signal change retried", async () => {
  const s = makeStrategy(db, { sl_pct: 5 });
  const ex = new FakeExchange({ mid: 4.0 });
  await run(s, ex, "FLAT");
  ex.noFill = true;
  const r = await run(s, ex, "LONG");
  assert.equal(r.ok, false);
  assert.deepEqual(actions(s.id), []);
  assert.equal(ex.count("stop"), 0);
  assert.equal(db.getLatestSignal(s.id).signal, "FLAT", "stored signal put back so the flip is seen again");
  ex.noFill = false;
  const r2 = await run(s, ex, "LONG");
  assert.match(r2.action, /^ENTERED LONG /);
});

test("partial fill: recorded and protected at the filled size", async () => {
  const s = makeStrategy(db, { sl_pct: 5 });
  const ex = new FakeExchange({ mid: 4.0 });
  ex.fillFraction = 0.5;
  await run(s, ex, "LONG");
  const t = db.getTradeHistory(s.id, 1)[0];
  assert.equal(t.size, 7.5);                 // 20 × 3 / 4.0 = 15 requested
  assert.equal(ex.stops[0].size, 7.5);
});

test("cooldown blocks a new entry but never an exit", async () => {
  const s = makeStrategy(db, { cooldown_minutes: 60 });
  const ex = new FakeExchange({ mid: 4.0 });
  await run(s, ex, "LONG");
  assert.ok(ex.szi > 0);
  const r = await run(s, ex, "FLAT");        // seconds after entry, inside cooldown
  assert.equal(ex.szi, 0, "exit went through");
  assert.match(r.action, /^CLOSED /);
  const r2 = await run(s, ex, "LONG");
  assert.match(r2.action, /^Blocked: cooldown/);
  assert.equal(ex.szi, 0);
});

test("SHORT → LONG closes the short and opens a long", async () => {
  const s = makeStrategy(db, { sl_pct: 5 });
  const ex = new FakeExchange({ mid: 4.0 });
  await run(s, ex, "SHORT");
  assert.ok(ex.szi < 0);
  assert.equal(ex.stops[0].side, "buy");
  assert.ok(Math.abs(ex.stops[0].triggerPrice - 4.2) < 1e-9);
  const shortStop = String(ex.stops[0].id);
  ex.mid = 3.9;
  const r = await run(s, ex, "LONG");
  assert.ok(ex.szi > 0, "now long");
  assert.match(r.action, /^CLOSED .*\(flip\) → ENTERED LONG /);
  assert.ok(ex.calls.some(c => c[0] === "cancel" && c[1] === shortStop), "old stop cancelled");
  assert.equal(ex.stops.length, 1);
  assert.equal(ex.stops[0].side, "sell");
  const closeRow = db.getTradeHistory(s.id, 10).find(t => t.action.startsWith("CLOSED"));
  assert.ok(closeRow.pnl > 0, "short closed lower than entry is a profit");
});

test("LONG → SHORT still flips", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0 });
  await run(s, ex, "LONG");
  await run(s, ex, "SHORT");
  assert.ok(ex.szi < 0);
});

test("short trail: favourable move does not close; reversal closes with positive P&L", async () => {
  const s = makeStrategy(db, { tp_pct: 2, trail_pct: 1 });
  const ex = new FakeExchange({ mid: 100 });
  await run(s, ex, "SHORT");
  const size = Math.abs(ex.szi);
  const strat = () => ({ ...db.getStrategy(s.id) });

  ex.mid = 99;                                   // in profit, TP (98) not reached
  assert.equal(await checkTpTrail(strat(), ex), false);
  assert.equal(db.getTpState(s.id).trail_mode, 0);

  ex.mid = 97;                                   // TP reached → trail mode
  assert.equal(await checkTpTrail(strat(), ex), false);
  assert.equal(db.getTpState(s.id).trail_mode, 1);

  ex.mid = 96;                                   // new low, still open
  assert.equal(await checkTpTrail(strat(), ex), false);
  assert.equal(db.getTpState(s.id).high_water, 96);
  assert.ok(ex.szi < 0);

  ex.mid = 97.5;                                 // > 96 × 1.01 → trail stop
  assert.equal(await checkTpTrail(strat(), ex), true);
  assert.equal(ex.szi, 0);
  const t = db.getTradeHistory(s.id, 5).find(x => x.action.startsWith("TRAIL STOP"));
  assert.ok(Math.abs(t.pnl - +(2.5 * size).toFixed(2)) < 0.011, `pnl ${t.pnl}`);
});

test("long trail still works", async () => {
  const s = makeStrategy(db, { tp_pct: 2, trail_pct: 1 });
  const ex = new FakeExchange({ mid: 100 });
  await run(s, ex, "LONG");
  const strat = () => ({ ...db.getStrategy(s.id) });
  ex.mid = 103; assert.equal(await checkTpTrail(strat(), ex), false);
  ex.mid = 105; assert.equal(await checkTpTrail(strat(), ex), false);
  ex.mid = 104.5; assert.equal(await checkTpTrail(strat(), ex), false);
  ex.mid = 103.9; assert.equal(await checkTpTrail(strat(), ex), true);
  const t = db.getTradeHistory(s.id, 5).find(x => x.action.startsWith("TRAIL STOP"));
  assert.ok(t.pnl > 0);
});

test("scalper holding a position: trail check runs, no false flip events, no re-entry", async () => {
  const s = makeStrategy(db, { tp_pct: 2, trail_pct: 1 });
  const ex = new FakeExchange({ mid: 100 });
  await run(s, ex, "LONG", SCALP);
  assert.ok(ex.szi > 0);
  ex.mid = 103; await run(s, ex, "LONG", SCALP);    // TP hit
  ex.mid = 105; await run(s, ex, "LONG", SCALP);    // new high
  assert.equal(ex.count("market"), 1, "no second entry while in position");
  ex.mid = 103.5;
  const r = await run(s, ex, "LONG", SCALP);        // trail stop
  assert.equal(r.action, "Closed via TP/trail stop");
  assert.equal(ex.szi, 0);
  const events = db.getRecentSignalEvents(1).filter(e => e.strategy_id === s.id);
  assert.equal(events.filter(e => e.type === "flip").length, 1, "only the first LONG is a flip");
  assert.equal(events.filter(e => e.type === "check").length, 3);
});

test("scalper enters on signal without a flip (no-flip rule kept)", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0 });
  await run(s, ex, "LONG", SCALP);
  ex.szi = 0;                                        // position gone (e.g. stopped out)
  const r = await run(s, ex, "LONG", SCALP);         // same signal, flat → enter again
  assert.match(r.action, /^ENTERED LONG /);
});

test("adaptive stop does not overwrite the user's sl_pct", async () => {
  const s = makeStrategy(db, { sl_pct: 7 });
  const ex = new FakeExchange({ mid: 4.0 });
  // 60 candles with a steady true range of 0.2 → ATR 0.2 → 1.5×0.2/4 = 7.5%
  ex.getCandles = async () => Array.from({ length: 60 }, () => ({ h: "4.1", l: "3.9", c: "4.0" }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => [] });   // BTC macro check → no data → fail open
  try { await run(s, ex, "LONG", SCALP); } finally { globalThis.fetch = realFetch; }
  const row = db.getStrategy(s.id);
  assert.equal(row.sl_pct, 7);
  assert.equal(row.sl_pct_adaptive, 7.5);
  assert.ok(Math.abs(ex.stops[0].triggerPrice - 4.0 * (1 - 0.075)) < 1e-9);
  await run(s, ex, "FLAT", SCALP);
  assert.equal(db.getStrategy(s.id).sl_pct_adaptive, null, "cleared on close");
});

test("dry run: no orders, nothing written", async () => {
  const s = makeStrategy(db, { sl_pct: 5, tp_pct: 2, trail_pct: 1 });
  const ex = new FakeExchange({ mid: 4.0 });
  process.env.TRADER_DRY_RUN = "1";
  try {
    const r = await run(s, ex, "LONG", SCALP);
    assert.match(r.action, /^\[DRY RUN\] Would: ENTER LONG/);
  } finally { delete process.env.TRADER_DRY_RUN; }
  assert.equal(ex.calls.length, 0);
  assert.deepEqual(actions(s.id), []);
  assert.equal(db.getLatestSignal(s.id), undefined);
  assert.equal(db.getTpState(s.id), undefined);
  assert.deepEqual(openAlerts(s.id), []);
});

test("signal fetch alert clears as soon as any signal arrives", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0 });
  db.raiseAlert({ strategy_id: s.id, code: "signal_fetch_failed", message: "fetch failed", level: "warning" });
  assert.deepEqual(openAlerts(s.id), ["signal_fetch_failed"]);
  await run(s, ex, "FLAT");
  assert.deepEqual(openAlerts(s.id), []);
});

// ── Server signal must not close a position that has its own exit rules ───────
// 2026-11-11: the local check failed once, the run fell back to the server,
// the server said FLAT (entry rule not true), and a NEAR long was closed with
// neither exit condition met.

const NEAR_DEF = {
  risk: { mode: "scalp" },
  long_entry: { operator: "AND", conditions: [{ op: "lte", field: "rsi", value: 45, period: 14, interval: "4h" }] },
  long_exit:  { operator: "AND", conditions: [
    { op: "gte", field: "rsi", value: 80, period: 14, interval: "4h" },
    { op: "gte", field: "pct_above_entry", value: 10 },
  ] },
};
const serverSays = signal => { const f = async () => { f.calls++; return { signal, price: 3.74 }; }; f.calls = 0; return f; };
const runLive = (strategy, exchange, def, fetchSignal) =>
  runStrategyOnce(db.getStrategy(strategy.id), { exchange, def, fetchSignal });

test("local exit check fails with a position open: hold, never ask the server, alert", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 3.74, szi: 20.7, entryPx: 4.356 });
  ex.getCandles = async () => { throw new Error("network down"); };
  db.upsertSignal({ strategy_id: s.id, date: "2026-11-11", signal: "LONG", price: 3.78, notes: null });
  const server = serverSays("FLAT");
  const r = await runLive(s, ex, NEAR_DEF, server);
  assert.equal(r.ok, true);
  assert.equal(r.held, true);
  assert.equal(ex.szi, 20.7, "position untouched");
  assert.equal(ex.count("close"), 0);
  assert.equal(ex.count("market"), 0);
  assert.equal(server.calls, 0, "server signal not fetched");
  assert.equal(db.getLatestSignal(s.id).signal, "LONG", "stored signal unchanged");
  assert.deepEqual(openAlerts(s.id), ["local_check_failed"]);
});

test("strategy rules not loaded with a position open: hold", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 3.74, szi: 20.7, entryPx: 4.356 });
  const server = serverSays("FLAT");
  const r = await runLive(s, ex, null, server);
  assert.equal(r.held, true);
  assert.equal(ex.szi, 20.7);
  assert.equal(server.calls, 0);
  assert.deepEqual(openAlerts(s.id), ["local_check_failed"]);
});

test("local exit check works again: alert clears, exit rule not met so still holding", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 3.74, szi: 20.7, entryPx: 4.356 });
  db.raiseAlert({ strategy_id: s.id, code: "local_check_failed", message: "x", level: "warning" });
  ex.getCandles = async () => Array.from({ length: 100 }, (_, i) => ({ c: String(3.7 + (i % 2) * 0.02) }));
  const server = serverSays("FLAT");
  const r = await runLive(s, ex, NEAR_DEF, server);
  assert.equal(r.signal, "LONG");
  assert.equal(ex.szi, 20.7);
  assert.equal(server.calls, 0);
  assert.deepEqual(openAlerts(s.id), []);
});

test("no position: server signal is still used for entries", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 3.74 });
  ex.getCandles = async () => { throw new Error("network down"); };
  const server = serverSays("FLAT");
  const r = await runLive(s, ex, NEAR_DEF, server);
  assert.equal(server.calls, 1);
  assert.equal(r.signal, "FLAT");
  assert.deepEqual(openAlerts(s.id), []);
});

test("strategy with no exit rules of its own: server FLAT still closes the position", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0 });
  await run(s, ex, "LONG");
  assert.ok(ex.szi > 0);
  const server = serverSays("FLAT");
  const r = await runLive(s, ex, PLAIN, server);
  assert.equal(server.calls, 1);
  assert.equal(ex.szi, 0);
  assert.match(r.action, /^CLOSED /);
});

test("sl_fixed: the user's stop is used, no adaptive stop; TP/trail set to 0 stays off", async () => {
  const s = makeStrategy(db, { sl_pct: 8, tp_pct: 0, trail_pct: 0 });
  db.setStrategyStopFixed(s.id, true);
  const ex = new FakeExchange({ mid: 4.0 });
  ex.getCandles = async () => Array.from({ length: 60 }, () => ({ h: "4.1", l: "3.9", c: "4.0" }));  // adaptive would be 7.5%
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => [] });
  const def = { risk: { mode: "scalp", tp_pct: 15, trail_pct: 2, sl_pct: 5 } };
  try { await run(s, ex, "LONG", def); } finally { globalThis.fetch = realFetch; }
  const row = db.getStrategy(s.id);
  assert.equal(row.sl_pct_adaptive, null, "no adaptive stop stored");
  assert.ok(Math.abs(ex.stops[0].triggerPrice - 4.0 * 0.92) < 1e-9, "stop at 8%");
  assert.equal(db.getTpState(s.id) ?? null, null, "no take-profit state");
  ex.mid = 4.8;                                   // +20%, past the strategy's 15% TP
  await run(s, ex, "LONG", def);
  ex.mid = 4.6;                                   // −4% from the high, past a 2% trail
  await run(s, ex, "LONG", def);
  assert.ok(ex.szi > 0, "still holding: TP/trail is off");
});

// ── gates the local check cannot evaluate ────────────────────────────────────

test("a funding-crowded gate sends the entry decision to the server; exits stay local", async () => {
  const { tryLocalEval } = engine;
  const strategy = makeStrategy(db);
  const rules = (risk) => ({
    long_entry: JSON.stringify({ operator: "AND", conditions: [{ field: "close", op: "lte", value: 100 }] }),
    long_exit: JSON.stringify({ operator: "AND", conditions: [{ field: "close", op: "gte", value: 100 }] }),
    risk: JSON.stringify({ mode: "scalp", ...risk }),
  });

  // Flat, no gate: the price rule is decided here.
  const flat = new FakeExchange({ mid: 4 });
  assert.equal((await tryLocalEval(strategy, rules({}), flat)).signal, "LONG");

  // Flat, with either gate: no local answer, so the caller asks the server.
  assert.equal(await tryLocalEval(strategy, rules({ funding_crowded_long_gate: true }), flat), null);
  assert.equal(await tryLocalEval(strategy, rules({ funding_crowded_short_gate: true }), flat), null);

  // In a position: the gate only concerns entries, the exit rule is still checked here.
  const long = new FakeExchange({ mid: 4, szi: 5, entryPx: 3.9 });
  assert.equal((await tryLocalEval(strategy, rules({ funding_crowded_long_gate: true }), long)).signal, "LONG");
  assert.equal(flat.calls.length + long.calls.length, 0);
});

test("SMA-200 and COMPASS gates also send the entry decision to the server", async () => {
  const { tryLocalEval, serverOnlyGate } = engine;
  const strategy = makeStrategy(db);
  const J = JSON.stringify;
  const buy = J({ operator: "AND", conditions: [{ field: "close", op: "lte", value: 100 }] });
  const never = J({ operator: "AND", conditions: [{ field: "close", op: "gte", value: 1000 }] });
  const def = (risk, withShort = true) => ({
    long_entry: buy, long_exit: never, ...(withShort ? { short_entry: never, short_exit: buy } : {}),
    risk: J({ mode: "scalp", ...risk }),
  });
  const flat = new FakeExchange({ mid: 4 });

  for (const risk of [{ sma200_long_gate: true }, { sma200_short_gate: true }, { compass_long_gate: -3 }, { compass_short_gate: 0 }, { crypto_radar_long_gate: 1 }]) {
    assert.equal(await tryLocalEval(strategy, def(risk), flat), null, J(risk));
    assert.equal(await tryLocalEval(strategy, def(risk, false), flat), null, `long only ${J(risk)}`);
  }
  // A gate switched off in the builder is stored as null or false: not a gate.
  assert.equal((await tryLocalEval(strategy, def({ sma200_long_gate: null, compass_long_gate: null, sma200_short_gate: false }), flat)).signal, "LONG");
  assert.equal(serverOnlyGate({ compass_long_gate: 0 }), "COMPASS");       // 0 is a real threshold
  assert.equal(serverOnlyGate({}), null);
  assert.equal(serverOnlyGate(undefined), null);

  // With a position open the gates do not matter: the exit rule is checked here.
  const long = new FakeExchange({ mid: 4, szi: 5, entryPx: 3.9 });
  assert.equal((await tryLocalEval(strategy, def({ sma200_long_gate: true, compass_long_gate: -3 }), long)).signal, "LONG");
});

test("a funding gate applies to a strategy with long rules only", async () => {
  const { tryLocalEval } = engine;
  const strategy = makeStrategy(db);
  const J = JSON.stringify;
  const buy = J({ operator: "AND", conditions: [{ field: "close", op: "lte", value: 100 }] });
  const never = J({ operator: "AND", conditions: [{ field: "close", op: "gte", value: 1000 }] });
  const flat = new FakeExchange({ mid: 4 });
  const realFetch = globalThis.fetch;
  // Hyperliquid's market list, with NEAR funding at +0.01% an hour.
  globalThis.fetch = async () => ({ json: async () => [{ universe: [{ name: "NEAR" }] }, [{ funding: "0.0001" }]] });
  try {
    // Longs are only allowed at or below −0.01% an hour: blocked.
    assert.equal((await tryLocalEval(strategy, { long_entry: buy, long_exit: never, risk: J({ mode: "scalp", funding_long_gate: -0.0001 }) }, flat)).signal, "FLAT");
    // At or below +0.02%: allowed.
    assert.equal((await tryLocalEval(strategy, { long_entry: buy, long_exit: never, risk: J({ mode: "scalp", funding_long_gate: 0.0002 }) }, flat)).signal, "LONG");
    // The older single entry/exit model has no gates on the site either.
    assert.equal((await tryLocalEval(strategy, { entry: buy, exit: never, risk: J({ funding_long_gate: -0.0001 }) }, flat)).signal, "LONG");
  } finally { globalThis.fetch = realFetch; }
});

test("SMA and EMA without a period mean 50, and long periods get enough candles", async () => {
  const { tryLocalEval, periodOf } = engine;
  assert.equal(periodOf({ field: "rsi" }), 14);
  assert.equal(periodOf({ field: "sma" }), 50);
  assert.equal(periodOf({ field: "EMA" }), 50);
  assert.equal(periodOf({ field: "sma", period: "20" }), 20);

  class CandleExchange extends FakeExchange {
    constructor(opts) { super(opts); this.asked = []; }
    // Closes fall from 250 to 1: the last 50 average 25.5, the last 14 average 7.5, the last 200 average 100.5.
    async getCandles(asset, interval, count) { this.asked.push(count); return Array.from({ length: 250 }, (_, i) => ({ c: String(250 - i) })); }
  }
  const strategy = makeStrategy(db);
  const J = JSON.stringify;
  const never = J({ operator: "AND", conditions: [{ field: "close", op: "gte", value: 1000 }] });
  const rule = (c) => ({ long_entry: J({ operator: "AND", conditions: [c] }), long_exit: never, risk: J({ mode: "scalp" }) });

  // No period: SMA(50) = 25.5, so "SMA ≥ 20" is true. Read as SMA(14) = 7.5 it would be false.
  const a = new CandleExchange({ mid: 4 });
  assert.equal((await tryLocalEval(strategy, rule({ field: "sma", op: "gte", value: 20, interval: "1h" }), a)).signal, "LONG");
  assert.deepEqual(a.asked, [150]);

  // SMA(200) needs more than the 100 candles that used to be fetched.
  const b = new CandleExchange({ mid: 4 });
  assert.equal((await tryLocalEval(strategy, rule({ field: "sma", op: "gte", value: 100, period: 200, interval: "1h" }), b)).signal, "LONG");
  assert.deepEqual(b.asked, [600]);

  // RSI alone still asks for 100.
  const c = new CandleExchange({ mid: 4 });
  await tryLocalEval(strategy, rule({ field: "rsi", op: "lte", value: 45, interval: "1h" }), c);
  assert.deepEqual(c.asked, [100]);
});

// ── Position snapshot sent to the site ───────────────────────────────────────

test("snapshot: reports the exchange position, not the stored signal", () => {
  const { buildPositionSnapshot } = engine;
  const strategies = [
    { id: "a", name: "Manual long", symbol: "NEAR-USD", exchange: "hyperliquid", leverage: 3 },
    { id: "b", name: "Stopped out", symbol: "BTC-USD", exchange: "hyperliquid", leverage: 2 },
    { id: "c", name: "Unread", symbol: "ETH-USD", exchange: "hyperliquid", leverage: 1 },
  ];
  const readings = new Map([
    ["a", { coin: "NEAR", szi: "12.5", entryPx: "4.2", leverage: { type: "cross", value: 5 } }],
    ["b", null],
  ]);
  const stored = new Map([
    ["a", { signal: "FLAT", price: 4.1, entry: null }],
    ["b", { signal: "LONG", price: 60000, entry: { price: 59000, leverage: 2 } }],
    ["c", { signal: "SHORT", price: 3000, entry: { price: 3100, leverage: 1 } }],
  ]);
  const others = [
    { exchange: "hyperliquid", pos: { coin: "NEAR", szi: "12.5", entryPx: "4.2" } },   // already a strategy's
    { exchange: "hyperliquid", pos: { coin: "SOL", szi: "-3", entryPx: "150", leverage: { value: 10 } } },
    { exchange: "hyperliquid", pos: { coin: "DOGE", szi: "0", entryPx: "0" } },
  ];
  const rows = buildPositionSnapshot(strategies, readings, others, stored);
  const by = Object.fromEntries(rows.map(r => [r.strategy_id, r]));

  // opened by hand: signal still FLAT, position is there
  assert.deepEqual([by.a.signal, by.a.position, by.a.position_size, by.a.entry_price, by.a.leverage], ["FLAT", "LONG", 12.5, 4.2, 5]);
  // closed on the exchange: signal still LONG, no position and no entry price
  assert.deepEqual([by.b.signal, by.b.position, by.b.entry_price, by.b.leverage], ["LONG", "FLAT", null, 2]);
  // could not be read: unknown, with the logged entry as before
  assert.deepEqual([by.c.signal, by.c.position, by.c.entry_price], ["SHORT", null, 3100]);
  // a position no strategy trades gets its own row; a strategy's market and a zero size do not
  assert.equal(rows.length, 4);
  const sol = by["position:hyperliquid:SOL"];
  assert.deepEqual([sol.asset, sol.signal, sol.position, sol.position_size, sol.entry_price, sol.leverage], ["SOL", "NONE", "SHORT", 3, 150, 10]);
});

test("sync: sends every strategy given, reads a shared market once, survives a failed read", async () => {
  const { syncPositions } = engine;
  const a = makeStrategy(db, {}), b = makeStrategy(db, {});
  let reads = 0;
  const ex = {
    address: "0xabc",
    async getPosition() { reads++; return { coin: "NEAR", szi: "2", entryPx: "5" }; },
    async getOpenPositions() { return [{ coin: "NEAR", szi: "2", entryPx: "5" }, { coin: "HYPE", szi: "1", entryPx: "30" }]; },
  };
  const broken = { id: "zz", name: "Broken", symbol: "XRP-USD", exchange: "kraken" };
  const exchangeFor = async s => { if (s.exchange === "kraken") throw new Error("no keys"); return ex; };
  const realFetch = globalThis.fetch, hadKey = process.env.AGENT_API_KEY;
  let sent = null;
  globalThis.fetch = async (url, init) => { sent = JSON.parse(init.body).positions; return { ok: true, json: async () => ({ synced: sent.length }) }; };
  process.env.AGENT_API_KEY = "a307_test";
  try {
    const n = await syncPositions({ strategies: [db.getStrategy(a.id), db.getStrategy(b.id), broken], exchangeFor });
    assert.equal(n, 4);
    assert.equal(reads, 1, "two strategies on one market: one read");
    assert.deepEqual(sent.map(r => r.position), ["LONG", "LONG", null, "LONG"]);
    assert.equal(sent[3].strategy_id, "position:hyperliquid:HYPE");
  } finally {
    globalThis.fetch = realFetch;
    if (hadKey === undefined) delete process.env.AGENT_API_KEY; else process.env.AGENT_API_KEY = hadKey;
  }
});

test("spot-only exchange: a SHORT signal opens nothing when flat, and only closes a holding", async () => {
  const flat = new FakeExchange();
  Object.defineProperty(flat, "spotOnly", { value: true });
  const s1 = makeStrategy(db);
  await run(s1, flat, "SHORT");
  assert.deepEqual(flat.calls.filter(c => c[0] === "market"), []);

  const long = new FakeExchange({ szi: 5, entryPx: 4 });
  Object.defineProperty(long, "spotOnly", { value: true });
  const s2 = makeStrategy(db);
  await run(s2, long, "SHORT");
  assert.equal(long.szi, 0);                                          // closed, and no short opened after it
});

// ── The server's signal is the position held: open only while the entry rule is true ──
// Since 2026-12-07 agentsignal.app answers LONG for the whole of a trade, with `rulesNow`
// saying whether each rule is true on the latest bar. Without this check a flat account
// would open in the middle of a trade, or again straight after its own stop.

const served = (signal, rulesNow, since = "2026-12-04 20:00") => async () => ({ signal, since, rulesNow, price: 4.0 });
// A gate this app does not work out, so the entry is asked of the server.
const GATED = { risk: { mode: "scalp", sma200_long_gate: true }, long_entry: NEAR_DEF.long_entry, long_exit: NEAR_DEF.long_exit };

test("entryRuleTrueNow reads the side's entry rule, and null when there is no reading", () => {
  const { entryRuleTrueNow } = engine;
  assert.equal(entryRuleTrueNow({ long_entry: true, short_entry: false }, "LONG"), true);
  assert.equal(entryRuleTrueNow({ long_entry: true, short_entry: false }, "SHORT"), false);
  assert.equal(entryRuleTrueNow({ entry: false, exit: true }, "LONG"), false);
  assert.equal(entryRuleTrueNow({ entry: false, exit: true }, "SHORT"), true, "with no short rules the exit rule opens the short");
  assert.equal(entryRuleTrueNow(undefined, "LONG"), null);
  assert.equal(entryRuleTrueNow({ long_entry: true }, "FLAT"), null);
});

test("scalper, nothing held, server LONG but entry rule not true now: no position opened", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0 });
  const r = await runLive(s, ex, GATED, served("LONG", { long_entry: false, long_exit: false }));
  assert.equal(r.ok, true);
  assert.match(r.action, /entry rule is not true now/);
  assert.equal(ex.count("market"), 0);
  assert.equal(ex.szi, 0);
  assert.equal(db.getLatestSignal(s.id).signal, "LONG", "the server's signal is still what is stored");
});

test("scalper, nothing held, server LONG and entry rule true now: opens", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0 });
  const r = await runLive(s, ex, GATED, served("LONG", { long_entry: true, long_exit: false }));
  assert.equal(r.ok, true);
  assert.ok(ex.szi > 0, r.action);
});

test("an answer with no rulesNow (older server) is acted on as before", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0 });
  await runLive(s, ex, GATED, async () => ({ signal: "LONG", price: 4.0 }));
  assert.ok(ex.szi > 0);
});

test("daily strategy: LONG held and entry rule false is a hold; FLAT closes", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0, szi: 5, entryPx: 3.9 });
  db.upsertSignal({ strategy_id: s.id, date: "2026-12-06", signal: "LONG", price: 3.9, notes: null });
  const held = await runLive(s, ex, PLAIN, served("LONG", { entry: false, exit: false }));
  assert.equal(held.ok, true);
  assert.equal(ex.szi, 5, "still held: the signal is the position, not the entry rule");
  const out = await runLive(s, ex, PLAIN, served("FLAT", { entry: false, exit: true }, null));
  assert.equal(out.ok, true);
  assert.equal(ex.szi, 0, "the exit rule fired: closed");
});

test("held long, server turns SHORT with the short entry not true now: closed, no short opened", async () => {
  const s = makeStrategy(db);
  const ex = new FakeExchange({ mid: 4.0, szi: 5, entryPx: 3.9 });
  db.upsertSignal({ strategy_id: s.id, date: "2026-12-06", signal: "LONG", price: 3.9, notes: null });
  const r = await runLive(s, ex, PLAIN, served("SHORT", { entry: false, exit: false }));
  assert.equal(r.ok, true);
  assert.equal(ex.szi, 0);
});
