import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey } from "viem/accounts";
import { loadEngine, makeStrategy, FakeExchange } from "./helpers.mjs";

const { db, engine } = await loadEngine();
const { decide, applyStep, freshState, tranches, runAccumulateOnce, stepWords } = await import("../accumulate.mjs");
const { UniswapExchange, KNOWN_TOKENS } = await import("../exchanges/uniswap.mjs");

const day = i => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
const PLAN = { asset: "ETH", costPct: 0.003, sell: null, cycle: null, buy: { budgetUsd: 1000, periodDays: 28, cadenceDays: 7, baseBuyUsd: 100, dip: { buyUsd: 200, dropPct: 0.1, lookbackDays: 14, cooldownDays: 3 }, gate: null } };
/** What the site would answer on day `i`. A rule the plan does not have is null. */
const reading = (i, over = {}) => ({ asset: "ETH", date: day(i), price: 2000, start: null, exit: null, buyGate: null, sellGate: null, dip: { on: false, high: 2100, atOrBelow: 1890 }, plan: PLAN, ...over });
/** Carry every step out on paper, as the runner does when each one succeeds. */
const walk = (plan, state, r, held = 0) => { const steps = decide(plan, state, r, held); return { steps, state: steps.reduce((s, st) => applyStep(plan, s, st, r), { ...freshState(), ...state }) }; };
const kinds = steps => steps.map(s => s.kind);

// ── What is due ──────────────────────────────────────────────────────────────
test("a plan with no rules starts on its first run, buys once per scheduled date, and holds after its period", () => {
  assert.deepEqual(tranches(1000, 28, 7, 100), { count: 4, scheduled: 400, reserve: 600 });
  let { steps, state } = walk(PLAN, freshState(), reading(0));
  assert.deepEqual(kinds(steps), ["start", "buy"]);
  assert.equal(state.status, "running"); assert.equal(state.cycle_start, day(0)); assert.equal(state.reserve, 600); assert.equal(state.spent, 100); assert.equal(state.buy_next, 1);
  assert.deepEqual(decide(PLAN, state, reading(0)), [], "a second run on the same day buys nothing more");
  assert.deepEqual(decide(PLAN, state, reading(6)), []);
  ({ steps, state } = walk(PLAN, state, reading(7)));
  assert.deepEqual(kinds(steps), ["buy"]); assert.equal(state.buy_next, 2);
  ({ state } = walk(PLAN, state, reading(14))); ({ state } = walk(PLAN, state, reading(21)));
  assert.equal(state.spent, 400); assert.equal(state.buy_next, 4);
  assert.deepEqual(decide(PLAN, state, reading(28)), [], "the schedule is finished: held");
  assert.deepEqual(decide(PLAN, state, reading(300, { dip: { on: true } })), [], "and a dip after the buy period buys nothing");
});

test("the lid was closed: one scheduled part is bought on waking, and the dates missed go to the reserve", () => {
  let { state } = walk(PLAN, freshState(), reading(0));
  const { steps, state: after } = walk(PLAN, state, reading(20));           // dates 7 and 14 were due and missed
  assert.deepEqual(steps, [{ kind: "buy", usd: 100, missed: 1, due: 3 }]);
  assert.equal(after.buy_next, 3); assert.equal(after.reserve, 700); assert.equal(after.spent, 200);
  assert.match(stepWords(steps[0]), /buy \$100\.00 \(scheduled; 1 missed date go/);
});

test("a dip buys from the reserve once a day at most, waits out the cooldown, and never spends past the reserve", () => {
  let { state } = walk(PLAN, freshState(), reading(0));
  const dip = { dip: { on: true, high: 2100, atOrBelow: 1890 }, price: 1800 };
  let w = walk(PLAN, state, reading(1, dip));
  assert.deepEqual(w.steps, [{ kind: "dip_buy", usd: 200 }]); assert.equal(w.state.reserve, 400); assert.equal(w.state.last_dip, day(1));
  assert.deepEqual(decide(PLAN, w.state, reading(1, dip)), []);
  assert.deepEqual(decide(PLAN, w.state, reading(3, dip)), [], "inside the three-day cooldown");
  w = walk(PLAN, w.state, reading(4, dip)); w = walk(PLAN, w.state, reading(8, dip));
  assert.equal(w.state.reserve, 0); assert.equal(w.state.spent, 800);          // 100 + 3 dips + the day-7 scheduled buy
  assert.deepEqual(kinds(decide(PLAN, w.state, reading(11, dip))), [], "the reserve is empty");
});

test("a closed gate skips the scheduled buy and its money joins the reserve", () => {
  const gated = { ...PLAN, buy: { ...PLAN.buy, gate: { operator: "AND", conditions: [{ source: "compass", field: "score", op: "lte", value: 0 }] } } };
  const { steps, state } = walk(gated, freshState(), reading(0, { buyGate: false }));
  assert.deepEqual(kinds(steps), ["start", "skip_buy"]); assert.equal(steps[1].why, "the gate is closed");
  assert.equal(state.reserve, 700); assert.equal(state.spent, 0); assert.equal(state.buy_next, 1);
  assert.deepEqual(kinds(decide(gated, state, reading(7, { buyGate: true }))), ["buy"]);
});

test("the scores start a run and end it: wait for the start, sell everything on the exit, never both on one day", () => {
  const idle = freshState();
  assert.deepEqual(decide(PLAN, idle, reading(0, { start: false, exit: false })), [], "waiting for the start rule");
  assert.deepEqual(decide(PLAN, idle, reading(0, { start: true, exit: true })), [], "both true: nothing starts");
  let { state } = walk(PLAN, idle, reading(3, { start: true, exit: false }));
  assert.equal(state.cycle_start, day(3)); assert.equal(state.runs, 1);
  const out = walk(PLAN, state, reading(9, { start: false, exit: true }), 100);
  assert.deepEqual(out.steps, [{ kind: "exit" }]); assert.equal(out.state.status, "idle"); assert.equal(out.state.last_exit, day(9));
  // No start rule: it begins again once the exit rule is no longer true, but not on the day it got out.
  assert.deepEqual(decide(PLAN, out.state, reading(9, { start: null, exit: false })), []);
  assert.deepEqual(decide(PLAN, out.state, reading(10, { start: null, exit: true })), []);
  const again = walk(PLAN, out.state, reading(11, { start: null, exit: false }));
  assert.deepEqual(kinds(again.steps), ["start", "buy"]); assert.equal(again.state.runs, 2); assert.equal(again.state.spent, 100, "a new run starts with the whole budget");
});

test("the sell plan: scheduled sales, a rip judged against the last sale, nothing under the floor or with nothing held", () => {
  const plan = { ...PLAN, buy: { ...PLAN.buy, dip: null }, sell: { startAfterDays: 30, totalSellUsd: 400, periodDays: 30, cadenceDays: 10, baseSellUsd: 50, rip: { sellUsd: 100, risePct: 0.1, cooldownDays: 2 }, floorPrice: 1900, gate: null } };
  let { state } = walk(plan, freshState(), reading(0));
  let w = walk(plan, state, reading(30), 400);
  assert.deepEqual(kinds(w.steps), ["sell_ref", "sell"]); assert.equal(w.state.last_sell_price, 2000); assert.equal(w.state.sell_reserve, 250);
  w = walk(plan, w.state, reading(33, { price: 2250 }), 350);
  assert.deepEqual(w.steps, [{ kind: "rip_sell", usd: 100 }]); assert.equal(w.state.last_sell_price, 2250); assert.equal(w.state.sell_reserve, 150);
  assert.deepEqual(decide(plan, w.state, reading(33, { price: 2600 }), 250), [], "one rip a day");
  const floor = walk(plan, w.state, reading(40, { price: 1800 }), 250);
  assert.deepEqual(kinds(floor.steps), ["skip_sell"]); assert.equal(floor.steps[0].why, "the price is under the floor"); assert.equal(floor.state.sell_reserve, 200);
  const empty = walk(plan, floor.state, reading(50), 0);
  assert.equal(empty.steps[0].why, "nothing is left to sell"); assert.equal(empty.state.sell_reserve, 200);
  // A scheduled sale and a rip on one day: the rip is measured from the sale before today.
  const both = decide(plan, w.state, reading(40, { price: 2500 }), 250);
  assert.deepEqual(kinds(both), ["sell", "rip_sell"]);
});

// ── Carrying it out ──────────────────────────────────────────────────────────
/** A venue that thinks in dollars, filling at the reading's price. `calls` records what was asked of it. */
class DollarVenue {
  constructor({ price = 2000, held = 0, entry = 0, fail = null } = {}) { Object.assign(this, { price, held, entry, fail, calls: [] }); }
  get name() { return "Uniswap (test)"; }
  get spotOnly() { return true; }
  fill(tokens, usd) { return { response: { data: { statuses: [{ filled: { totalSz: String(tokens), avgPx: String(this.price) } }] } }, usd }; }
  async getPosition() { return this.held > 0 ? { szi: String(this.held), entryPx: String(this.entry) } : null; }
  async buyUsd(_a, usd) { this.calls.push(["buy", usd]); if (this.fail) throw new Error(this.fail); const t = usd / this.price; this.entry = (this.entry * this.held + usd) / (this.held + t); this.held += t; return this.fill(t, usd); }
  async sellUsd(_a, usd) { this.calls.push(["sell", usd]); if (!this.held) return null; const t = Math.min(this.held, usd / this.price); this.held -= t; return this.fill(t, t * this.price); }
  async closePosition() { this.calls.push(["close"]); const t = this.held; this.held = 0; return this.fill(t, t * this.price); }
}
const plan$ = (over = {}) => makeStrategy(db, { symbol: "ETH-USD", leverage: 1, exchange: "uniswap", ...over });

test("a run carries the steps out, saves the record after each, and writes each trade to the history", async () => {
  const s = plan$(), x = new DollarVenue();
  let r = await runAccumulateOnce(s, { exchange: x, reading: reading(0, { dip: { on: true }, price: 2000 }) });
  assert.equal(r.ok, true); assert.equal(r.signal, "ACCUMULATING");
  assert.match(r.action, /start a run, then buy \$100\.00 \(scheduled\), then buy \$200\.00 on the dip/);
  assert.deepEqual(x.calls, [["buy", 100], ["buy", 200]]);
  const st = db.getAccumulateState(s.id);
  assert.equal(st.spent, 300); assert.equal(st.reserve, 400); assert.equal(st.buy_next, 1); assert.equal(st.last_dip, day(0));
  const rows = db.getTradeHistory(s.id).map(t => t.action).reverse();
  assert.match(rows[0], /^ACCUMULATE BUY \$100\.00 → 0\.05 ETH @ ~\$2,000$/); assert.match(rows[1], /^ACCUMULATE DIP BUY \$200\.00 → 0\.1 ETH/);
  r = await runAccumulateOnce(s, { exchange: x, reading: reading(0) });
  assert.equal(r.action, "Nothing due today"); assert.equal(x.calls.length, 2);
  // Past the buy period it holds; the exit sells everything and reports the result against what was paid.
  assert.equal((await runAccumulateOnce(s, { exchange: x, reading: reading(40) })).signal, "HOLDING");
  x.price = 2400;
  r = await runAccumulateOnce(s, { exchange: x, reading: reading(41, { price: 2400, exit: true, start: false }) });
  assert.equal(r.signal, "IDLE"); assert.match(r.action, /exit: sell everything/); assert.equal(x.held, 0);
  const exit = db.getTradeHistory(s.id)[0];
  assert.match(exit.action, /^ACCUMULATE EXIT: CLOSED 0\.15\d* ETH @ ~\$2,400$/); assert.equal(exit.pnl, 60);
  assert.equal((await runAccumulateOnce(s, { exchange: x, reading: reading(42, { exit: false, start: false }) })).action, "Waiting for the start rule");
});

test("a step that fails stops the run: the record keeps what happened and the same part is due again next time", async () => {
  const s = plan$(), x = new DollarVenue({ fail: "Nothing was bought: the market price for WETH is 30 minutes old" });
  const r = await runAccumulateOnce(s, { exchange: x, reading: reading(0) });
  assert.equal(r.ok, false); assert.match(r.error, /market price for WETH is 30 minutes old/); assert.match(r.action, /Done before the error: start a run/);
  const st = db.getAccumulateState(s.id);
  assert.equal(st.status, "running"); assert.equal(st.buy_next, 0); assert.equal(st.spent, 0);
  x.fail = null;
  assert.match((await runAccumulateOnce(s, { exchange: x, reading: reading(0) })).action, /^buy \$100\.00 \(scheduled\)$/);
  assert.equal(db.getAccumulateState(s.id).spent, 100);
});

test("a dry run says what it would do and changes nothing", async () => {
  const s = plan$(), x = new DollarVenue();
  process.env.TRADER_DRY_RUN = "1";
  try {
    const r = await runAccumulateOnce(s, { exchange: x, reading: reading(0) });
    assert.equal(r.action, "[DRY RUN] Would: start a run, then buy $100.00 (scheduled)");
    assert.equal(x.calls.length, 0); assert.equal(db.getAccumulateState(s.id), null); assert.equal(db.getTradeHistory(s.id).length, 0);
  } finally { delete process.env.TRADER_DRY_RUN; }
});

test("refusals: no reading, an answer that is not a plan, and a venue that cannot buy in dollars", async () => {
  const s = plan$();
  assert.match((await runAccumulateOnce(s, { exchange: new DollarVenue(), reading: { date: day(0), price: 2000 } })).error, /could not be read/);
  const r = await runAccumulateOnce(s, { exchange: new FakeExchange(), reading: reading(0) });
  assert.equal(r.ok, false); assert.match(r.error, /runs on Uniswap for now/);
});

// ── Through the engine ───────────────────────────────────────────────────────
test("the engine sends a plan to its own runner and never to executeTrade, also when its rules could not be loaded", async () => {
  const s = plan$(), x = new DollarVenue();
  const def = { risk: { mode: "accumulate", accumulate: PLAN } };
  const r = await engine.runStrategyOnce(s, { def, exchange: x, reading: reading(0) });
  assert.equal(r.ok, true); assert.match(r.action, /start a run, then buy \$100\.00/);
  assert.equal(db.getStrategy(s.id).risk_mode, "accumulate");
  // The rules cannot be loaded on the next run: the remembered kind keeps it a plan.
  const again = await engine.runStrategyOnce(db.getStrategy(s.id), { def: null, exchange: x, reading: reading(7) });
  assert.match(again.action, /^buy \$100\.00 \(scheduled\)$/);
  assert.deepEqual(x.calls, [["buy", 100], ["buy", 100]]);
  assert.equal(db.getTradeHistory(s.id).every(t => t.action.startsWith("ACCUMULATE")), true);
});

test("the Uniswap venue buys and sells in dollars for a plan, through the same ledger and limits", async () => {
  const swaps = [];
  const deps = { now: () => Date.parse("2026-12-03T12:00:00Z"), inWallet: 10n ** 30n,
    client: { readContract: async () => deps.inWallet, getTransaction: async () => ({}) },
    poolPriceUsd: async () => 2000, marketPrice: async () => ({ price: 2000, ageS: 30, fresh: true }),
    runSwap: async (_c, a) => { swaps.push(a); const hash = "0x" + String(swaps.length).padStart(64, "c");
      return a.side === "buy" ? { hash, confirmed: true, spent: a.amountIn, received: a.amountIn * 10n ** 12n / 2000n } : { hash, confirmed: true, spent: a.amountIn, received: a.amountIn * 2000n / 10n ** 12n }; } };
  const x = new UniswapExchange({ strategyId: "acc-venue", chain: "base", token: { ...KNOWN_TOKENS.base.ETH }, key: generatePrivateKey(), db, deps });
  const bought = await x.buyUsd("ETH", 50);
  assert.equal(swaps[0].amountIn, 50_000_000n); assert.deepEqual(engine.parseFill(bought), { filled: true, size: 0.025, price: 2000 }); assert.equal(bought.usd, 50);
  const sold = await x.sellUsd("ETH", 20);
  assert.equal(swaps[1].side, "sell"); assert.equal(swaps[1].amountIn, 10n ** 16n); assert.equal(sold.usd, 20);
  await x.sellUsd("ETH", 500);                                                                          // more than is held: all of it, no more
  assert.equal(swaps[2].amountIn, 15n * 10n ** 15n);
  assert.equal(await x.sellUsd("ETH", 20), null, "nothing held: nothing sold");
  await assert.rejects(x.buyUsd("ETH", 0.5), /under the \$1 minimum/);
  await assert.rejects(x.buyUsd("ETH", 500), /daily limit of \$100/);
});
