import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEngine, makeStrategy, FakeExchange } from "./helpers.mjs";

const { db } = await loadEngine();
const { reviewStrategy, buildFindings } = await import("../review.mjs");
const {
  applyVariation, undoApply, previewApply, watchVariation, stopWatching, contractStatus, CONTRACT,
} = await import("../review-apply.mjs");
const { renderReviewBody } = await import("../review-page.mjs");

const H = 3_600_000, DAY = 24 * H;
const BUY = { operator: "AND", conditions: [{ field: "rsi", op: "lte", value: 45, period: 14, interval: "4h", source: "trigger" }] };
const SELL = { operator: "AND", conditions: [
  { field: "rsi", op: "gte", value: 80, period: 14, interval: "4h", source: "trigger" },
  { field: "pct_above_entry", op: "gte", value: 10, source: "trigger", interval: "4h" },
] };
const SELL_OR = { ...SELL, operator: "OR" };
const EMPTY = { operator: "AND", conditions: [] };
const OWNER = { kind: "wallet", label: "wallet 0xa71f…75cb", yours: true };

const siteDef = (over = {}) => ({
  id: "x", name: "NEAR Mean Reversion", description: null, universe: { symbol: "NEAR" }, exchange: "hyperliquid", is_public: true,
  entry: EMPTY, exit: EMPTY, long_entry: JSON.stringify(BUY), long_exit: JSON.stringify(SELL),
  risk: JSON.stringify({ mode: "scalp", leverage: 5, sl_pct: 8 }), owner: OWNER, ...over,
});

/** A stand-in for agentsignal.app that remembers the strategy, updates and comparisons. */
function fakeSite() {
  const site = { def: siteDef(), puts: [], compares: [], results: {} };
  const deps = {
    owner: OWNER,
    fetchOwned: async () => site.def,
    putStrategy: async (id, body) => { site.puts.push(body); site.def = { ...site.def, ...body }; return body; },
    siteCheck: async (sent) => ({
      check: { from: "2024-11-27", to: "2026-11-27", interval: "4h", rules: [], outcomes: {}, warnings: [] },
      variations: { periods: [], caveats: [], current: { label: "Current rules", changes: [], trades: 63, strategy: sent },
        variations: [
          { label: "Sell on any one condition", changes: ["Sell when any one exit condition is met (OR instead of AND)"], trades: 80, beat_current_in: 3, small_sample: false, strategy: { ...sent, long_exit: SELL_OR } },
          { label: "No leverage", changes: ["No leverage (now 3x)"], trades: 63, beat_current_in: 0, small_sample: false, strategy: { ...sent, risk: { ...sent.risk, leverage: 1 } } },
        ] },
    }),
    siteCompare: async (entries, from) => {
      site.compares.push({ entries, from });
      const row = (id) => ({ id, trades: 0, win_rate: 0, price_total_pct: 0, price_drawdown_pct: 0, stops: 0, still_open: 0, leverage: 1, ...(site.results[id] ?? {}) });
      return { from, to: "2026-12-31", rows: entries.map(e => row(e.id)) };
    },
  };
  // The rules a review sees are whatever the site holds now.
  Object.defineProperty(deps, "def", { get: () => site.def, enumerable: true });
  return { site, deps };
}

async function setup() {
  const s = makeStrategy(db, { name: "NEAR Mean Reversion" });
  const exchange = new FakeExchange();
  exchange.getFills = async () => exchange.fills ?? [];
  const { site, deps } = fakeSite();
  const run = (now) => reviewStrategy(s.id, { deps: { ...deps, def: site.def, exchange, now } });
  return { strategy: s, exchange, site, deps, run };
}

test("a contract is open until enough trades or enough days", () => {
  const start = Date.UTC(2026, 10, 27);
  assert.deepEqual(CONTRACT, { trades: 10, days: 30 });
  const a = contractStatus(CONTRACT, { trades: 2, startedMs: start, now: start + 5 * DAY });
  assert.equal(a.open, true);
  assert.equal(a.days_so_far, 5);
  assert.equal(contractStatus(CONTRACT, { trades: 10, startedMs: start, now: start + 5 * DAY }).due, true);
  assert.equal(contractStatus(CONTRACT, { trades: 0, startedMs: start, now: start + 30 * DAY }).due, true);
});

test("after applying: the next review reports the trial, compares old and new rules fairly, and offers nothing else", async () => {
  const { strategy, exchange, site, deps, run } = await setup();
  const t0 = Date.now();
  const first = await run(t0);
  const applied = await applyVariation(first.id, 0, deps);
  assert.deepEqual(applied.contract, { trades: 10, days: 30 });

  // Five days later: one position closed for a gain under the new rules
  const opened = t0 + DAY, closed = t0 + 3 * DAY;
  exchange.fills = [
    { coin: "NEAR", time: opened, dir: "Open Long", sz: "10", px: "3", closedPnl: "0", fee: "0", startPosition: "0" },
    { coin: "NEAR", time: closed, dir: "Close Long", sz: "10", px: "3.3", closedPnl: "3", fee: "0", startPosition: "10" },
  ];
  site.results = { after: { trades: 1, price_total_pct: 10 }, before: { trades: 3, price_total_pct: -16 } };
  const second = await run(t0 + 5 * DAY);

  const ch = second.facts.change;
  assert.equal(ch.contract.open, true);
  assert.equal(ch.contract.trades_so_far, 1);
  assert.equal(ch.contract.days_so_far, 5);
  assert.deepEqual(ch.real, { closed: 1, won: 1, pnl_usd: 3 });
  assert.equal(ch.comparison.after.price_total_pct, 10);
  assert.equal(ch.comparison.before.price_total_pct, -16);

  // The comparison was the rules as they are now against the rules that were replaced
  const sent = site.compares.at(-1);
  const byId = Object.fromEntries(sent.entries.map(e => [e.id, e.strategy]));
  assert.equal(byId.after.long_exit.operator, "OR");
  assert.equal(byId.before.long_exit.operator, "AND");
  assert.equal(sent.from, applied.at.slice(0, 10));

  const f = second.findings.find(x => x.code === "change_on_trial");
  assert.match(f.message, /judged after 10 closed positions or 30 days/);
  assert.match(f.message, /so far 1 closed and 5 days/);
  assert.match(f.message, /the new rules made 1 trade for \+10%; the rules they replaced would have made 3 trades for -16%/);
  assert.match(f.message, /No other change is offered until then/);

  const page = renderReviewBody({ strategy, review: second, builderUrl: "x", isLatest: true });
  assert.ok(!page.includes('onclick="openApply('));               // no Apply while a change is on trial
  assert.ok(!page.includes('onclick="watchRow('));
  assert.match(page, /is on trial \(1 of 10 closed positions, 5 of 30 days\)/);
  await assert.rejects(() => applyVariation(second.id, 1, deps), /still on trial/);
  const blocked = await previewApply(second.id, 1, { ...deps, exchange });
  assert.equal(blocked.can_apply, false);

  // Once the 30 days are up the review judges it, and changes are offered again
  const third = await run(t0 + 31 * DAY);
  const judged = third.findings.find(x => x.code === "change_judged");
  assert.match(judged.message, /has had its trial/);
  assert.match(judged.message, /Over this stretch the new rules did better\. That is still very few trades to judge by\./);
  assert.match(renderReviewBody({ strategy, review: third, builderUrl: "x", isLatest: true }), /onclick="openApply\(/);
  assert.equal(exchange.calls.length, 0);
});

test("undoing a change ends its trial at once", async () => {
  const { strategy, deps, run } = await setup();
  const first = await run(Date.now());
  await applyVariation(first.id, 0, deps);
  await undoApply(first.id, deps);
  const next = await run(Date.now() + DAY);
  assert.equal(next.facts.change, null);
  assert.ok(!next.findings.some(f => f.code === "change_on_trial"));
  await applyVariation(next.id, 1, deps);                           // free to try something else
  assert.equal(db.getStrategy(strategy.id).leverage, 1);
});

test("watching: nothing changes, and later reviews compare it with the live rules on new prices", async () => {
  const { strategy, exchange, site, deps, run } = await setup();
  const t0 = Date.now();
  const first = await run(t0);
  const page0 = renderReviewBody({ strategy, review: first, builderUrl: "x", isLatest: true });
  assert.match(page0, /onclick="watchRow\(this, \d+, 0\)"/);

  const w = watchVariation(first.id, 0);
  assert.equal(w.label, "Sell on any one condition");
  assert.equal(site.puts.length, 0);                                // the site was not touched
  assert.equal(db.getStrategy(strategy.id).leverage, 3);            // nor this app's settings
  assert.throws(() => watchVariation(first.id, 1), /already watching/);

  site.results = { current: { trades: 4, price_total_pct: -12 }, watched: { trades: 6, price_total_pct: 9 } };
  const second = await run(t0 + 7 * DAY);
  const wt = second.facts.watch;
  assert.equal(wt.contract.open, true);
  assert.equal(wt.contract.trades_so_far, 6);
  const sent = Object.fromEntries(site.compares.at(-1).entries.map(e => [e.id, e.strategy]));
  assert.equal(sent.current.long_exit.operator, "AND");
  assert.equal(sent.watched.long_exit.operator, "OR");
  const f = second.findings.find(x => x.code === "watching");
  assert.match(f.message, /the watched change made 6 trades for \+9%; your current rules made 4 trades for -12%/);

  const page = renderReviewBody({ strategy, review: second, builderUrl: "x", isLatest: true });
  assert.match(page, /Watching, not applied/);
  assert.match(page, new RegExp(`openApply\\(${first.id}, 'watch'\\)`));
  assert.match(page, new RegExp(`stopWatch\\(this, ${first.id}\\)`));
  assert.ok(!page.includes('onclick="watchRow('));                 // one watch at a time

  // After the trial the review says which did better on prices neither had seen
  const third = await run(t0 + 31 * DAY);
  const judged = third.findings.find(x => x.code === "watch_judged");
  assert.match(judged.message, /On prices it had never seen, the watched change did better/);

  // Applying it from the watch uses the same checks and ends the watch
  const pre = await previewApply(first.id, "watch", { ...deps, exchange });
  assert.equal(pre.can_apply, true);
  assert.equal(pre.index, "watch");
  await applyVariation(first.id, "watch", deps);
  assert.equal(site.puts.at(-1).long_exit.operator, "OR");
  assert.equal(db.getReview(first.id).watching.ended_because, "applied");
  assert.equal(db.getActiveWatch(strategy.id), null);
});

test("stop watching; and a watch is void once the rules are changed some other way", async () => {
  const a = await setup();
  const r1 = await a.run(Date.now());
  watchVariation(r1.id, 0);
  assert.equal(stopWatching(r1.id).ended_because, "stopped");
  assert.throws(() => stopWatching(r1.id), /not watching/);
  assert.equal((await a.run(Date.now() + DAY)).facts.watch, null);

  const b = await setup();
  const r2 = await b.run(Date.now());
  watchVariation(r2.id, 0);
  b.site.def = { ...b.site.def, long_entry: JSON.stringify({ ...BUY, conditions: [{ ...BUY.conditions[0], value: 30 }] }) };   // edited on the site
  const later = await b.run(Date.now() + 2 * DAY);
  assert.equal(later.facts.watch.void, true);
  assert.ok(later.findings.some(f => f.code === "watch_void"));
  await assert.rejects(() => applyVariation(r2.id, "watch", b.deps), /have changed since you started watching/);
});

test("findings: a judged change that did worse is flagged", () => {
  const f = buildFindings({ window_days: 30, positions: [], mismatches: [], change: {
    applied_at: "2026-11-27 16:46:14", changes: ["x"], real: { closed: 12, won: 4, pnl_usd: -6.5 },
    contract: { trades: 10, days: 30, trades_so_far: 12, days_so_far: 20, due: true, open: false },
    comparison: { after: { trades: 12, price_total_pct: -8 }, before: { trades: 30, price_total_pct: 5 } },
  } });
  const j = f.find(x => x.code === "change_judged");
  assert.equal(j.level, "caution");
  assert.match(j.message, /the rules you replaced would have done better/);
  assert.match(j.message, /12 positions closed, 4 won, −\$6\.50/);
});

test("ten closed positions end a trial early, and another change can then be applied", async () => {
  const { exchange, deps, run } = await setup();
  const t0 = Date.now();
  const first = await run(t0);
  await applyVariation(first.id, 0, deps);
  exchange.fills = [];
  for (let i = 0; i < 10; i++) {
    const open = t0 + (i + 1) * 6 * H;
    exchange.fills.push({ coin: "NEAR", time: open, dir: "Open Long", sz: "1", px: "3", closedPnl: "0", fee: "0", startPosition: "0" });
    exchange.fills.push({ coin: "NEAR", time: open + H, dir: "Close Long", sz: "1", px: "3.1", closedPnl: "0.1", fee: "0", startPosition: "1" });
  }
  const second = await run(t0 + 4 * DAY);
  assert.equal(second.facts.change.contract.trades_so_far, 10);
  assert.equal(second.facts.change.contract.due, true);
  assert.ok(second.findings.some(f => f.code === "change_judged"));
  assert.ok(db.getReview(first.id).applied.judged_at);
  await applyVariation(second.id, 1, deps);                         // day 4 of 30, but the trial is over
});

test("the latest review carries the change in force with its Undo, and old-format reviews say so", async () => {
  const { strategy, deps, run } = await setup();
  const first = await run(Date.now());
  await applyVariation(first.id, 0, deps);
  const second = await run(Date.now() + DAY);
  const active = { review_id: first.id, at: db.getReview(first.id).applied.at, changes: db.getReview(first.id).applied.changes };

  const page = renderReviewBody({ strategy, review: second, builderUrl: "x", isLatest: true, activeChange: active });
  assert.match(page, /Change in force/);
  assert.match(page, new RegExp(`onclick="undoApply\\(this, ${first.id}\\)"`));
  assert.match(page, new RegExp(`review=${first.id}"`));
  // On the review it was applied from, the existing card is enough
  const origin = renderReviewBody({ strategy, review: db.getReview(first.id), builderUrl: "x", isLatest: false, activeChange: active });
  assert.ok(!origin.includes("Change in force"));
  assert.match(origin, /Applied from this review/);

  // Undone since the review was made: no card, and changes are offered again without a new review
  const after = renderReviewBody({ strategy, review: second, builderUrl: "x", isLatest: true, activeChange: null });
  assert.ok(!after.includes("Change in force"));
  assert.ok(!after.includes("is on trial ("));

  assert.equal(second.facts.format, 4);
  assert.match(renderReviewBody({ strategy, review: second, builderUrl: "x", outdated: true }), /made by an earlier version of the app/);
  assert.ok(!renderReviewBody({ strategy, review: second, builderUrl: "x" }).includes("earlier version of the app"));
});

test("this year's logged P&L can leave one exchange out", () => {
  const year = new Date().getFullYear();
  const hl = makeStrategy(db, { exchange: "hyperliquid" });
  const kr = makeStrategy(db, { exchange: "kraken" });
  const before = db.getYtdPnlExcept("hyperliquid");
  db.insertTrade({ strategy_id: hl.id, action: "CLOSED 1 NEAR", asset: "NEAR", size: 1, price: 3, leverage: 1, pnl: -5, result: {} });
  db.insertTrade({ strategy_id: kr.id, action: "CLOSED 1 BTC", asset: "BTC", size: 1, price: 3, leverage: 1, pnl: 7.5, result: {} });
  assert.equal(db.getYtdPnlExcept("hyperliquid") - before, 7.5);
  assert.ok(String(year).length === 4);
});
