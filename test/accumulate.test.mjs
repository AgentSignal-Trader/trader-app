import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey } from "viem/accounts";
import { loadEngine, makeStrategy, FakeExchange } from "./helpers.mjs";

const { db, engine } = await loadEngine();
const { decide, applyStep, freshState, seenHoldings, tranches, partCount, runAccumulateOnce, stepWords } = await import("../accumulate.mjs");
const { UniswapExchange, KNOWN_TOKENS } = await import("../exchanges/uniswap.mjs");

const T0 = Date.UTC(2026, 0, 1), DAY = 86_400_000;
const PLAN = { asset: "ETH", costPct: 0.003, sell: null, cycle: null, buy: { budgetUsd: 1000, periodDays: 28, cadenceDays: 7, baseBuyUsd: 100, dip: { buyUsd: 200, dropPct: 0.1, lookbackDays: 14, cooldownDays: 3 }, gate: null } };
/** What the site would answer `d` days in (a part of a day works). A rule the plan does not have is null. */
const reading = (d, over = {}) => { const t = new Date(T0 + d * DAY).toISOString(); return { asset: "ETH", date: t.slice(0, 10), time: t, price: 2000, start: null, exit: null, buyGate: null, sellGate: null, dip: { on: false, high: 2100, atOrBelow: 1890 }, plan: PLAN, ...over }; };
const day = d => reading(d).date;
/** Carry every step out on paper, as the runner does when each one succeeds. */
const walk = (plan, state, r, held) => {
  let s = seenHoldings({ ...freshState(), ...state }, held, r.price), tokens = held?.tokens ?? 0, cost = tokens * (held?.entry ?? 0);
  const steps = decide(plan, state, r, held);
  for (const st of steps) {
    let done = st;
    if (st.kind === "buy" || st.kind === "dip_buy") { tokens += st.usd / r.price; cost += st.usd; }
    if (st.kind === "sell" || st.kind === "rip_sell") { const t = st.share >= 1 ? tokens : tokens * st.share, paid = st.share >= 1 ? cost : cost * st.share; tokens -= t; cost -= paid; done = { ...st, usd: t * r.price, paid, all: tokens * r.price < 0.01 }; }
    s = applyStep(plan, s, st, r, done);
  }
  return { steps, state: s, held: { tokens, entry: tokens > 0 ? cost / tokens : 0 } };
};
const kinds = steps => steps.map(s => s.kind);

// ── What is due: buying ──────────────────────────────────────────────────────
test("a plan with no rules starts on its first run, buys once per scheduled time, and holds after its period", () => {
  assert.deepEqual(tranches(1000, 28, 7, 100), { count: 4, scheduled: 400, reserve: 600 });
  let { steps, state } = walk(PLAN, freshState(), reading(0));
  assert.deepEqual(kinds(steps), ["start", "buy"]);
  assert.equal(state.status, "running"); assert.equal(state.cycle_start, day(0)); assert.equal(state.reserve, 600); assert.equal(state.spent, 100); assert.equal(state.buy_next, 1);
  assert.deepEqual(decide(PLAN, state, reading(0.01)), [], "a second run minutes later buys nothing more");
  assert.deepEqual(decide(PLAN, state, reading(6.9)), []);
  ({ steps, state } = walk(PLAN, state, reading(7)));
  assert.deepEqual(kinds(steps), ["buy"]); assert.equal(state.buy_next, 2);
  ({ state } = walk(PLAN, state, reading(14))); ({ state } = walk(PLAN, state, reading(21)));
  assert.equal(state.spent, 400); assert.equal(state.buy_next, 4);
  assert.deepEqual(decide(PLAN, state, reading(28)), [], "the schedule is finished: held");
  assert.deepEqual(decide(PLAN, state, reading(300, { dip: { on: true } })), [], "and a dip after the buy period buys nothing");
});

test("parts of a day: buy for 3 days every 0.2 days is fifteen buys, 4.8 hours apart", () => {
  const plan = { ...PLAN, buy: { budgetUsd: 1500, periodDays: 3, cadenceDays: 0.2, baseBuyUsd: 100, dip: null, gate: null } };
  assert.equal(partCount(3, 0.2), 15, "not 16: 3 / 0.2 is a hair over 15 in floating point");
  let state = freshState(), bought = [];
  for (let hour = 0; hour <= 80; hour++) {                       // the app runs every hour for a little over three days
    const w = walk(plan, state, reading(hour / 24));
    if (w.steps.some(s => s.kind === "buy")) bought.push(hour);
    state = w.state;
  }
  assert.deepEqual(bought, [0, 5, 10, 15, 20, 24, 29, 34, 39, 44, 48, 53, 58, 63, 68]);
  assert.equal(state.spent, 1500); assert.equal(state.buy_next, 15);
});

test("the lid was closed: one scheduled part is bought on waking, the ones missed go to the reserve, and nothing is bought late", () => {
  let { state } = walk(PLAN, freshState(), reading(0));
  const { steps, state: after } = walk(PLAN, state, reading(20));           // days 7 and 14 were due and missed
  assert.deepEqual(steps, [{ kind: "buy", usd: 100, missed: 1, due: 3 }]);
  assert.equal(after.buy_next, 3); assert.equal(after.reserve, 700); assert.equal(after.spent, 200);
  assert.match(stepWords(steps[0]), /buy \$100\.00 \(scheduled; 1 missed goes to the reserve\)/);
  assert.deepEqual(decide(PLAN, state, reading(40)), [], "the buy period ended while it slept");
});

test("a dip buys from the reserve, waits out the plan's wait (an hour at the least), and never spends past the reserve", () => {
  let { state } = walk(PLAN, freshState(), reading(0));
  const dip = { dip: { on: true, high: 2100, atOrBelow: 1890 }, price: 1800 };
  let w = walk(PLAN, state, reading(1, dip));
  assert.deepEqual(w.steps, [{ kind: "dip_buy", usd: 200 }]); assert.equal(w.state.reserve, 400);
  assert.deepEqual(decide(PLAN, w.state, reading(1.01, dip)), []);
  assert.deepEqual(decide(PLAN, w.state, reading(3.9, dip)), [], "inside the three-day wait");
  w = walk(PLAN, w.state, reading(4, dip)); w = walk(PLAN, w.state, reading(8, dip));
  assert.equal(w.state.reserve, 0); assert.equal(w.state.spent, 800);          // 100 + 3 dips + the day-7 scheduled buy
  assert.deepEqual(decide(PLAN, w.state, reading(11.5, dip)), [], "the reserve is empty");
  // A wait of zero still means once an hour: the app runs every few minutes and prices are hourly.
  const eager = { ...PLAN, buy: { ...PLAN.buy, dip: { ...PLAN.buy.dip, buyUsd: 100, cooldownDays: 0 } } };
  let e = walk(eager, state, reading(1, dip));
  assert.deepEqual(decide(eager, e.state, reading(1 + 0.5 / 24, dip)), []);
  assert.deepEqual(kinds(decide(eager, e.state, reading(1 + 1 / 24, dip))), ["dip_buy"]);
});

test("a closed gate skips the scheduled buy and its money joins the reserve", () => {
  const { steps, state } = walk(PLAN, freshState(), reading(0, { buyGate: false }));
  assert.deepEqual(kinds(steps), ["start", "skip_buy"]); assert.equal(steps[1].why, "the gate is closed");
  assert.equal(state.reserve, 700); assert.equal(state.spent, 0); assert.equal(state.buy_next, 1);
  assert.deepEqual(kinds(decide(PLAN, state, reading(7, { buyGate: true }))), ["buy"]);
});

test("the scores start a run and end it: wait for the start, sell everything on the exit, never both on one day", () => {
  const idle = freshState();
  assert.deepEqual(decide(PLAN, idle, reading(0, { start: false, exit: false })), [], "waiting for the start rule");
  assert.deepEqual(decide(PLAN, idle, reading(0, { start: true, exit: true })), [], "both true: nothing starts");
  let { state } = walk(PLAN, idle, reading(3, { start: true, exit: false }));
  assert.equal(state.cycle_start, day(3)); assert.equal(state.runs, 1);
  const out = walk(PLAN, state, reading(9, { start: false, exit: true }), { tokens: 0.05, entry: 2000 });
  assert.deepEqual(out.steps, [{ kind: "exit" }]); assert.equal(out.state.status, "idle"); assert.equal(out.state.last_exit, day(9));
  // No start rule: it begins again once the exit rule is no longer true, but not on the day it got out.
  assert.deepEqual(decide(PLAN, out.state, reading(9.5, { start: null, exit: false })), []);
  assert.deepEqual(decide(PLAN, out.state, reading(10, { start: null, exit: true })), []);
  const again = walk(PLAN, out.state, reading(11, { start: null, exit: false }));
  assert.deepEqual(kinds(again.steps), ["start", "buy"]); assert.equal(again.state.runs, 2); assert.equal(again.state.spent, 100, "a new run starts with the whole budget");
});

// ── What is due: selling ─────────────────────────────────────────────────────
const RIP = { reuse: "none", rip: { risePct: 0.2, sellPct: 1, cooldownDays: 1 }, schedule: null, floorPrice: null, gate: null };
const dipOnly = sell => ({ ...PLAN, sell, buy: { ...PLAN.buy, baseBuyUsd: 0, budgetUsd: 600 } });

test("a rip needs no date: bought on a dip today, 25% up tomorrow, sold; and it is a share of what is held, never dollars", () => {
  const plan = dipOnly(RIP);
  let w = walk(plan, freshState(), reading(0, { price: 1600, dip: { on: true } }));
  assert.deepEqual(kinds(w.steps), ["start", "dip_buy"]);
  assert.deepEqual(decide(plan, w.state, reading(1, { price: 1900 }), w.held), [], "19% above what was paid is not a rip");
  const up = walk(plan, w.state, reading(1, { price: 2000 }), w.held);
  assert.deepEqual(up.steps, [{ kind: "rip_sell", share: 1 }]);
  assert.equal(up.held.tokens, 0); assert.equal(up.state.last_rip_price, null); assert.equal(up.state.set_aside, 250);
  assert.equal(stepWords(up.steps[0]), "sell 100% of what is held on the rip");
  // A floor stops it.
  assert.deepEqual(decide({ ...plan, sell: { ...RIP, floorPrice: 2100 } }, w.state, reading(1, { price: 2000 }), w.held), []);
});

test("half on each rip: the next one is measured from that sale, after the wait; once out, the measure starts again from the next buys", () => {
  const plan = dipOnly({ ...RIP, rip: { risePct: 0.2, sellPct: 0.5, cooldownDays: 1 } });
  let w = walk(plan, freshState(), reading(0, { price: 1000, dip: { on: true } }));
  w = walk(plan, w.state, reading(1, { price: 1200 }), w.held);
  assert.deepEqual(w.steps, [{ kind: "rip_sell", share: 0.5 }]); assert.equal(w.state.last_rip_price, 1200); assert.equal(w.held.tokens, 0.1);
  assert.deepEqual(decide(plan, w.state, reading(1.5, { price: 1500 }), w.held), [], "inside the one-day wait");
  assert.deepEqual(decide(plan, w.state, reading(3, { price: 1430 }), w.held), [], "1430 is under 1200 × 1.2");
  w = walk(plan, w.state, reading(3, { price: 1440 }), w.held);
  assert.deepEqual(kinds(w.steps), ["rip_sell"]);
  // The owner moved the rest away: nothing held, so the old sale price no longer matters.
  const fresh = walk(plan, w.state, reading(10, { price: 900, dip: { on: true } }), { tokens: 0, entry: 0 });
  assert.deepEqual(kinds(fresh.steps), ["dip_buy"]);
  assert.deepEqual(kinds(decide(plan, fresh.state, reading(12, { price: 1080 }), fresh.held)), ["rip_sell"], "exactly 20% above the new buy at 900 counts");
});

test("what a sale brings in: kept aside, principal back in, or all of it compounded", () => {
  const round = reuse => {
    const plan = dipOnly({ ...RIP, reuse });
    let w = walk(plan, freshState(), reading(0, { price: 1000, dip: { on: true } }));      // $200 in, $400 left in the reserve
    w = walk(plan, w.state, reading(1, { price: 1250 }), w.held);                            // sold for $250
    return w.state;
  };
  assert.equal(round("none").reserve, 400); assert.equal(round("none").set_aside, 250);
  assert.equal(round("principal").reserve, 600); assert.equal(round("principal").set_aside, 50);
  assert.equal(round("all").reserve, 650); assert.equal(round("all").set_aside, 0);
});

test("the schedule sells everything in equal parts; a part turned down is made up later, and parts missed while asleep are sold on waking", () => {
  const plan = { ...PLAN, buy: { ...PLAN.buy, dip: null }, sell: { reuse: "none", rip: null, schedule: { startAfterDays: 30, periodDays: 20, cadenceDays: 5 }, floorPrice: 1900, gate: null } };
  let { state } = walk(plan, freshState(), reading(0));
  const held = { tokens: 0.4, entry: 2000 };
  assert.deepEqual(decide(plan, state, reading(29.9), held), []);
  let w = walk(plan, state, reading(30), held);
  assert.deepEqual(w.steps, [{ kind: "sell", share: 0.25, due: 1 }]);
  const floor = walk(plan, w.state, reading(35, { price: 1800 }), w.held);
  assert.equal(floor.steps[0].why, "the price is under the floor"); assert.equal(floor.state.sell_next, 2);
  w = walk(plan, floor.state, reading(40), floor.held);
  assert.deepEqual(w.steps, [{ kind: "sell", share: 0.5, due: 3 }], "two parts left: half of what is held");
  w = walk(plan, w.state, reading(45), w.held);
  assert.equal(w.steps[0].share, 1); assert.equal(w.held.tokens, 0);
  // Asleep from day 30 to day 41: parts 1, 2 and 3 of 4 are sold together.
  assert.deepEqual(decide(plan, state, reading(41), held), [{ kind: "sell", share: 0.75, due: 3 }]);
  assert.equal(decide(plan, state, reading(41, { sellGate: false }), held)[0].why, "the gate is closed");
  assert.equal(decide(plan, state, reading(41), { tokens: 0, entry: 0 })[0].why, "nothing is left to sell");
});

// ── Carrying it out ──────────────────────────────────────────────────────────
/** A venue that thinks in dollars and shares, filling at its price. `calls` records what was asked of it. */
class PlanVenue {
  constructor({ price = 2000, held = 0, entry = 0, fail = null } = {}) { Object.assign(this, { price, held, entry, fail, calls: [] }); }
  get name() { return "Uniswap (test)"; }
  get spotOnly() { return true; }
  fill(tokens, usd) { return { response: { data: { statuses: [{ filled: { totalSz: String(tokens), avgPx: String(this.price) } }] } }, usd }; }
  async getPosition() { return this.held > 0 ? { szi: String(this.held), entryPx: String(this.entry) } : null; }
  async buyUsd(_a, usd) { this.calls.push(["buy", usd]); if (this.fail) throw new Error(this.fail); const t = usd / this.price; this.entry = (this.entry * this.held + usd) / (this.held + t); this.held += t; return this.fill(t, usd); }
  async sellShare(_a, share) { this.calls.push(["sell", share]); if (!this.held) return null; const t = share >= 1 ? this.held : this.held * share; this.held -= t; return this.fill(t, t * this.price); }
  async closePosition() { this.calls.push(["close"]); const t = this.held; this.held = 0; return this.fill(t, t * this.price); }
}
const plan$ = (over = {}) => makeStrategy(db, { symbol: "ETH-USD", leverage: 1, exchange: "uniswap", ...over });

test("a run carries the steps out, saves the record after each, and writes each trade to the history", async () => {
  const s = plan$(), x = new PlanVenue();
  let r = await runAccumulateOnce(s, { exchange: x, reading: reading(0, { dip: { on: true }, price: 2000 }) });
  assert.equal(r.ok, true); assert.equal(r.signal, "ACCUMULATING");
  assert.match(r.action, /start a run, then buy \$100\.00 \(scheduled\), then buy \$200\.00 on the dip/);
  assert.deepEqual(x.calls, [["buy", 100], ["buy", 200]]);
  const st = db.getAccumulateState(s.id);
  assert.equal(st.spent, 300); assert.equal(st.reserve, 400); assert.equal(st.buy_next, 1);
  const rows = db.getTradeHistory(s.id).map(t => t.action).reverse();
  assert.match(rows[0], /^ACCUMULATE BUY \$100\.00 → 0\.05 ETH @ ~\$2,000$/); assert.match(rows[1], /^ACCUMULATE DIP BUY \$200\.00 → 0\.1 ETH/);
  r = await runAccumulateOnce(s, { exchange: x, reading: reading(0.01) });
  assert.equal(r.action, "Nothing due now"); assert.equal(x.calls.length, 2);
  // Past the buy period it holds; the exit sells everything and reports the result against what was paid.
  assert.equal((await runAccumulateOnce(s, { exchange: x, reading: reading(40) })).signal, "HOLDING");
  x.price = 2400;
  r = await runAccumulateOnce(s, { exchange: x, reading: reading(41, { price: 2400, exit: true, start: false }) });
  assert.equal(r.signal, "IDLE"); assert.match(r.action, /exit: sell everything/); assert.equal(x.held, 0);
  const exit = db.getTradeHistory(s.id)[0];
  assert.match(exit.action, /^ACCUMULATE EXIT: CLOSED 0\.15\d* ETH @ ~\$2,400$/); assert.equal(exit.pnl, 60);
  assert.equal((await runAccumulateOnce(s, { exchange: x, reading: reading(42, { exit: false, start: false }) })).action, "Waiting for the start rule");
});

test("a rip is sold through the venue by share, the principal goes back to the reserve, and the gain is in the history", async () => {
  const plan = dipOnly({ ...RIP, reuse: "principal" });
  const s = plan$(), x = new PlanVenue({ price: 1000 });
  await runAccumulateOnce(s, { exchange: x, reading: reading(0, { plan, price: 1000, dip: { on: true } }) });
  assert.equal(db.getAccumulateState(s.id).reserve, 400);
  x.price = 1250;
  const r = await runAccumulateOnce(s, { exchange: x, reading: reading(1, { plan, price: 1250 }) });
  assert.equal(r.action, "sell 100% of what is held on the rip");
  assert.deepEqual(x.calls.at(-1), ["sell", 1]); assert.equal(x.held, 0);
  const st = db.getAccumulateState(s.id);
  assert.equal(st.reserve, 600); assert.equal(st.set_aside, 50); assert.equal(st.last_rip_price, null);
  const row = db.getTradeHistory(s.id)[0];
  assert.match(row.action, /^ACCUMULATE RIP SELL 0\.2 ETH @ ~\$1,250 \(\$250\.00\)$/); assert.equal(row.pnl, 50);
});

test("a step that fails stops the run: the record keeps what happened and the same part is due again next time", async () => {
  const s = plan$(), x = new PlanVenue({ fail: "Nothing was bought: the market price for WETH is 30 minutes old" });
  const r = await runAccumulateOnce(s, { exchange: x, reading: reading(0) });
  assert.equal(r.ok, false); assert.match(r.error, /market price for WETH is 30 minutes old/); assert.match(r.action, /Done before the error: start a run/);
  const st = db.getAccumulateState(s.id);
  assert.equal(st.status, "running"); assert.equal(st.buy_next, 0); assert.equal(st.spent, 0);
  x.fail = null;
  assert.match((await runAccumulateOnce(s, { exchange: x, reading: reading(0.01) })).action, /^buy \$100\.00 \(scheduled\)$/);
  assert.equal(db.getAccumulateState(s.id).spent, 100);
});

test("a dry run says what it would do and changes nothing", async () => {
  const s = plan$(), x = new PlanVenue();
  process.env.TRADER_DRY_RUN = "1";
  try {
    const r = await runAccumulateOnce(s, { exchange: x, reading: reading(0) });
    assert.equal(r.action, "[DRY RUN] Would: start a run, then buy $100.00 (scheduled)");
    assert.equal(x.calls.length, 0); assert.equal(db.getAccumulateState(s.id), null); assert.equal(db.getTradeHistory(s.id).length, 0);
  } finally { delete process.env.TRADER_DRY_RUN; }
});

test("refusals: an answer that is not a plan, an older sell plan in dollars, and a venue that cannot sell by share", async () => {
  const s = plan$();
  assert.match((await runAccumulateOnce(s, { exchange: new PlanVenue(), reading: { date: day(0), price: 2000 } })).error, /could not be read/);
  const old = { ...PLAN, sell: { startAfterDays: 30, totalSellUsd: 400, periodDays: 30, cadenceDays: 10, baseSellUsd: 50, rip: null } };
  assert.match((await runAccumulateOnce(s, { exchange: new PlanVenue(), reading: reading(0, { plan: old }) })).error, /older sell plan \(dollar amounts\).*save it again/);
  const r = await runAccumulateOnce(s, { exchange: new FakeExchange(), reading: reading(0) });
  assert.equal(r.ok, false); assert.match(r.error, /runs on Uniswap for now/);
});

test("what is bought comes from the plan, not from this app's own row: a row left at BTC-USD still buys the plan's ETH, and is corrected", async () => {
  const s = plan$({ symbol: "BTC-USD", token_address: "0x" + "12".repeat(20) });
  const asked = [];
  const x = new PlanVenue();
  x.buyUsd = async (asset, usd) => { asked.push(asset); return x.fill(usd / 2000, usd); };
  const r = await runAccumulateOnce(s, { exchange: x, reading: reading(0) });
  assert.equal(r.ok, true); assert.deepEqual(asked, ["ETH"]);
  assert.equal(db.getStrategy(s.id).symbol, "ETH-USD");
  // The owner's own wording for the right asset is left as he wrote it.
  for (const written of ["ETH", "eth-usdc", "ETH/USD"]) {
    const own = plan$({ symbol: written });
    await runAccumulateOnce(own, { exchange: new PlanVenue(), reading: reading(0) });
    assert.equal(db.getStrategy(own.id).symbol.toUpperCase(), written.toUpperCase());
  }
  assert.match(db.getTradeHistory(s.id)[0].action, /→ 0\.05 ETH @/);
  // Removing the strategy clears the plan's record, so adding it again starts a new run.
  assert.equal(db.getAccumulateState(s.id).status, "running");
  db.deleteStrategy(s.id);
  assert.equal(db.getAccumulateState(s.id), null);
  // A record left behind by an older copy of the app (it removed the strategy and kept the record) does not resume either.
  db.setAccumulateState("left-behind", { status: "running", buy_next: 3 });
  db.upsertStrategy({ id: "left-behind", name: "Added again", symbol: "ETH", exchange: "uniswap" });
  assert.equal(db.getAccumulateState("left-behind"), null);
  db.setAccumulateState("left-behind", { status: "running", buy_next: 1 });
  db.upsertStrategy({ id: "left-behind", name: "Edited", symbol: "ETH", exchange: "uniswap" });
  assert.equal(db.getAccumulateState("left-behind").buy_next, 1, "editing a strategy keeps its run");
});

// ── Through the engine ───────────────────────────────────────────────────────
test("the engine sends a plan to its own runner and never to executeTrade, also when its rules could not be loaded", async () => {
  const s = plan$(), x = new PlanVenue();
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

test("the Uniswap venue buys in dollars and sells by share for a plan, through the same ledger and limits", async () => {
  const swaps = [];
  const deps = { now: () => Date.parse("2026-12-03T12:00:00Z"), inWallet: 10n ** 30n,
    client: { readContract: async () => deps.inWallet, getTransaction: async () => ({}) },
    poolPriceUsd: async () => 2000, marketPrice: async () => ({ price: 2000, ageS: 30, fresh: true }),
    runSwap: async (_c, a) => { swaps.push(a); const hash = "0x" + String(swaps.length).padStart(64, "c");
      return a.side === "buy" ? { hash, confirmed: true, spent: a.amountIn, received: a.amountIn * 10n ** 12n / 2000n } : { hash, confirmed: true, spent: a.amountIn, received: a.amountIn * 2000n / 10n ** 12n }; } };
  const x = new UniswapExchange({ strategyId: "acc-venue", chain: "base", token: { ...KNOWN_TOKENS.base.ETH }, key: generatePrivateKey(), db, deps, dailyLimitUsd: 100 });
  const bought = await x.buyUsd("ETH", 50);
  assert.equal(swaps[0].amountIn, 50_000_000n); assert.deepEqual(engine.parseFill(bought), { filled: true, size: 0.025, price: 2000 }); assert.equal(bought.usd, 50);
  const quarter = await x.sellShare("ETH", 0.25);
  assert.equal(swaps[1].side, "sell"); assert.equal(swaps[1].amountIn, 625n * 10n ** 13n); assert.equal(quarter.usd, 12.5);
  await x.sellShare("ETH", 1);                                                                          // all of it, to the last unit
  assert.equal(swaps[2].amountIn, 1875n * 10n ** 13n);
  assert.equal(await x.getPosition(), null);
  assert.equal(await x.sellShare("ETH", 1), null, "nothing held: nothing sold");
  await x.buyUsd("ETH", 40);
  const some = await x.sellUsd("ETH", 20);
  assert.equal(swaps.at(-1).amountIn, 10n ** 16n); assert.equal(some.usd, 20);
  await assert.rejects(x.buyUsd("ETH", 0.5), /under the \$1 minimum/);
  await assert.rejects(x.buyUsd("ETH", 500), /daily limit of \$100/);
});
