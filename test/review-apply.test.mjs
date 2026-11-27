import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEngine, makeStrategy, FakeExchange } from "./helpers.mjs";

const { db } = await loadEngine();
const { reviewStrategy, patchOf, sameData } = await import("../review.mjs");
const { previewApply, applyVariation, undoApply, applyPatch, patchIsEmpty } = await import("../review-apply.mjs");
const { renderReviewBody } = await import("../review-page.mjs");

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 1);
const BUY = { operator: "AND", conditions: [{ field: "rsi", op: "lte", value: 45, period: 14, interval: "4h", source: "trigger" }] };
const SELL = { operator: "AND", conditions: [
  { field: "rsi", op: "gte", value: 80, period: 14, interval: "4h", source: "trigger" },
  { field: "pct_above_entry", op: "gte", value: 10, source: "trigger", interval: "4h" },
] };
const SELL_OR = { ...SELL, operator: "OR" };
const EMPTY = { operator: "AND", conditions: [] };

/** The strategy as the site stores it (rule sets as JSON text, like the real API). */
function siteDef(over = {}) {
  return {
    id: "x", name: "NEAR Mean Reversion", description: "desc", universe: { symbol: "NEAR" }, exchange: "hyperliquid", is_public: true,
    entry: EMPTY, exit: EMPTY,
    long_entry: JSON.stringify(BUY), long_exit: JSON.stringify(SELL),
    risk: JSON.stringify({ mode: "scalp", leverage: 5, sl_pct: 8, tp_pct: 15, trail_pct: 2, funding_short_gate: 0.00001 }),
    owner: { kind: "wallet", label: "wallet 0xa71f…75cb", yours: true },
    ...over,
  };
}

/** Flat warm-up, a fall, then a recovery of about 19% from candle 80. */
function candles() {
  const out = [];
  let price = 4;
  for (let i = 0; i < 120; i++) {
    if (i >= 60 && i < 80) price *= 0.985;
    else if (i >= 80 && i < 95) price *= 1.012;
    const c = +price.toFixed(4);
    out.push({ t: T0 + i * 4 * H, h: +(c * 1.01).toFixed(4), l: +(c * 0.99).toFixed(4), c });
  }
  return out;
}
class Ex extends FakeExchange {
  constructor(opts, cs) { super(opts); this._cs = cs; }
  async getFills() { return []; }
  async getCandles() { return this._cs.map(k => ({ t: k.t, h: String(k.h), l: String(k.l), c: String(k.c) })); }
}

/** A saved review whose variation test offered two changes. */
async function reviewed(strategyOver = {}) {
  const cs = candles();
  const s = makeStrategy(db, { name: "NEAR Mean Reversion", tp_pct: 25, trail_pct: 5, ...strategyOver });
  db.setStrategySlPct(s.id, 12);
  const strategy = db.getStrategy(s.id);
  const exchange = new Ex({ mid: cs.at(-1).c, szi: 6.8, entryPx: cs[80].c }, cs);
  const siteCheck = async (sent) => ({
    check: { from: "2024-11-27", to: "2026-11-27", interval: "4h", rules: [], outcomes: {}, warnings: [] },
    variations: {
      periods: [], caveats: [],
      current: { label: "Current rules", changes: [], trades: 63, beat_current_in: null, strategy: sent },
      variations: [
        { label: "Sell on any one condition", changes: ["Sell when any one exit condition is met (OR instead of AND)"], trades: 80, beat_current_in: 3, small_sample: false,
          strategy: { ...sent, long_exit: SELL_OR } },
        { label: "No leverage, wider stop", changes: ["No leverage and stop-loss 30% (now 3x, 12%)"], trades: 12, beat_current_in: 2, small_sample: true,
          strategy: { ...sent, risk: { ...sent.risk, leverage: 1, sl_pct: 30 } } },
        { label: "Same as current", changes: ["nothing"], trades: 63, beat_current_in: 0, small_sample: false, strategy: sent },
      ],
    },
  });
  const review = await reviewStrategy(strategy.id, { windowDays: 10, deps: { exchange, def: siteDef(), owner: siteDef().owner, siteCheck, now: cs.at(-1).t + 4 * H } });
  return { review, strategy, exchange };
}

/** Stand-ins for the site: what it holds now, and every update sent to it. */
function fakeSite(def = siteDef()) {
  const site = { def, puts: [] };
  site.deps = {
    fetchOwned: async () => site.def,
    putStrategy: async (id, body) => {
      site.puts.push(body);
      site.def = { ...site.def, ...body, long_entry: body.long_entry, long_exit: body.long_exit, risk: body.risk };
      return body;
    },
  };
  return site;
}

test("a patch is the rule sets and single risk settings that differ, whatever the key order", () => {
  const base = { long_entry: BUY, long_exit: SELL, risk: { leverage: 3, sl_pct: 12, mode: "scalp" } };
  assert.ok(patchIsEmpty(patchOf(base, { long_exit: { conditions: SELL.conditions, operator: "AND" }, long_entry: BUY, risk: { mode: "scalp", sl_pct: 12, leverage: 3 } })));
  const p = patchOf(base, { ...base, long_exit: SELL_OR, risk: { ...base.risk, leverage: 1, tp_pct: null } });
  assert.deepEqual(Object.keys(p.rules), ["long_exit"]);
  assert.deepEqual(p.risk, { leverage: 1 });                       // tp_pct null on both sides is no change
  assert.ok(sameData({ a: 1, b: [{ x: 1, y: 2 }] }, { b: [{ y: 2, x: 1 }], a: 1 }));
  const applied = applyPatch({ long_exit: SELL, risk: { leverage: 5, sl_pct: 8 } }, p);
  assert.equal(applied.long_exit.operator, "OR");
  assert.deepEqual(applied.risk, { leverage: 1, sl_pct: 8 });
});

test("a review records what each variation would change, and who owns the strategy", async () => {
  const { review } = await reviewed();
  const rows = review.facts.site.variations.rows;
  assert.deepEqual(Object.keys(rows[0].patch.rules), ["long_exit"]);
  assert.deepEqual(rows[0].patch.risk, {});
  assert.deepEqual(rows[1].patch, { rules: {}, risk: { leverage: 1, sl_pct: 30 } });
  assert.ok(patchIsEmpty(rows[2].patch));
  assert.equal(rows[0].strategy, undefined);
  assert.equal(review.facts.owner.label, "wallet 0xa71f…75cb");
});

test("preview: says what changes where, and that the open position would be closed", async () => {
  const { review, strategy, exchange } = await reviewed();
  const site = fakeSite();
  const p = await previewApply(review.id, 0, { ...site.deps, exchange });
  assert.equal(p.can_apply, true);
  assert.deepEqual(p.site, [{ what: "Sell rule" }]);
  assert.deepEqual(p.app, []);
  assert.equal(p.position.open, true);
  assert.equal(p.position.rule_true_now, true);                    // the position is up about 19%, past the +10% target
  assert.match(p.effects[0].text, /the app will close that position at its next check/);
  assert.equal(p.effects[0].level, "problem");

  const q = await previewApply(review.id, 1, { ...site.deps, exchange });
  assert.deepEqual(q.site, [{ what: "Leverage", from: 5, to: 1 }, { what: "Stop-loss %", from: 8, to: 30 }]);
  assert.deepEqual(q.app, [{ what: "Leverage", from: 3, to: 1 }, { what: "Stop-loss %", from: 12, to: 30 }]);
  assert.ok(q.effects.some(e => /keeps the stop order already on the exchange/.test(e.text)));
  assert.ok(q.effects.some(e => /12 simulated trades, which is weak evidence/.test(e.text)));

  await assert.rejects(() => previewApply(review.id, 2, site.deps), /changes nothing/);
  await assert.rejects(() => previewApply(review.id, 9, site.deps), /not part of this review/);
  assert.equal(site.puts.length, 0);                                // a preview changes nothing
  assert.equal(exchange.calls.length, 0);
  assert.equal(db.getStrategy(strategy.id).leverage, 3);
});

test("apply a rule change: the site gets the whole strategy back with one rule set replaced", async () => {
  const { review, strategy, exchange } = await reviewed();
  const site = fakeSite();
  const applied = await applyVariation(review.id, 0, { ...site.deps, exchange });

  assert.equal(site.puts.length, 1);
  const body = site.puts[0];
  assert.equal(body.long_exit.operator, "OR");
  assert.deepEqual(body.long_entry, BUY);                           // untouched rule set sent back as it was
  assert.equal(body.name, "NEAR Mean Reversion");
  assert.equal(body.is_public, true);                               // a PUT without it would make the strategy private
  assert.equal(body.description, "desc");
  assert.deepEqual(body.risk, { mode: "scalp", leverage: 5, sl_pct: 8, tp_pct: 15, trail_pct: 2, funding_short_gate: 0.00001 });
  assert.deepEqual(body.entry, EMPTY);

  assert.equal(db.getStrategy(strategy.id).leverage, 3);            // a rule change leaves the app's settings alone
  assert.equal(db.getReview(review.id).applied.label, "Sell on any one condition");
  assert.equal(applied.before.site.rules.long_exit.operator, "AND");
  assert.equal(exchange.calls.length, 0);                           // applying never touches an order

  await assert.rejects(() => applyVariation(review.id, 1, site.deps), /still on trial \(0 of 30 days\)/);   // one change at a time
});

test("apply a settings change: the site and this app both get it; undo puts both back", async () => {
  const { review, strategy } = await reviewed();
  const site = fakeSite();
  await applyVariation(review.id, 1, site.deps);
  assert.equal(site.puts[0].risk.leverage, 1);
  assert.equal(site.puts[0].risk.sl_pct, 30);
  assert.equal(site.puts[0].risk.tp_pct, 15);                       // not part of the change
  assert.equal(site.puts[0].long_exit.operator, "AND");
  let row = db.getStrategy(strategy.id);
  assert.equal(row.leverage, 1);
  assert.equal(row.sl_pct, 30);
  assert.equal(row.tp_pct, 25);                                     // untouched app settings survive
  assert.equal(row.position_size_usd, 20);
  assert.equal(row.active, 1);

  const page = renderReviewBody({ strategy: row, review: db.getReview(review.id), builderUrl: "x" });
  assert.match(page, /Applied from this review/);
  assert.match(page, /Undo this change/);
  assert.ok(!page.includes('onclick="openApply('));                // nothing else can be applied on top

  const undone = await undoApply(review.id, site.deps);
  assert.ok(undone.undone_at);
  assert.equal(site.puts[1].risk.leverage, 5);
  assert.equal(site.puts[1].risk.sl_pct, 8);
  row = db.getStrategy(strategy.id);
  assert.equal(row.leverage, 3);
  assert.equal(row.sl_pct, 12);
  await assert.rejects(() => undoApply(review.id, site.deps), /nothing to undo/);
});

test("refused: not the owner, rules changed since the review, a newer review, rules changed before undo", async () => {
  const a = await reviewed();
  const notMine = fakeSite(siteDef({ owner: { kind: "email", label: "jo•••@gmail.com", yours: false } }));
  await assert.rejects(() => applyVariation(a.review.id, 0, notMine.deps), /belongs to jo•••@gmail\.com/);
  const blocked = await previewApply(a.review.id, 0, { ...notMine.deps, exchange: a.exchange });
  assert.equal(blocked.can_apply, false);
  assert.match(blocked.blocked, /not the account this app is connected to/);

  const moved = fakeSite(siteDef({ long_entry: JSON.stringify({ ...BUY, conditions: [{ ...BUY.conditions[0], value: 30 }] }) }));
  await assert.rejects(() => applyVariation(a.review.id, 0, moved.deps), /have changed since this review/);
  assert.equal(notMine.puts.length + moved.puts.length, 0);

  db.insertReview({ strategy_id: a.strategy.id, window_days: 30, facts: {}, findings: [], snapshot: null });
  await assert.rejects(() => applyVariation(a.review.id, 0, fakeSite().deps), /newer review exists/);

  const b = await reviewed();
  const site = fakeSite();
  await applyVariation(b.review.id, 0, site.deps);
  site.def = { ...site.def, long_exit: { ...SELL_OR, conditions: [SELL.conditions[0]] } };      // edited on the site afterwards
  await assert.rejects(() => undoApply(b.review.id, site.deps), /changed again after this was applied/);
  assert.equal(site.puts.length, 1);
});

test("a site refusal leaves this app's settings alone", async () => {
  const { review, strategy } = await reviewed();
  const site = fakeSite();
  site.deps.putStrategy = async () => { throw new Error("Forbidden — you do not own this strategy"); };
  await assert.rejects(() => applyVariation(review.id, 1, site.deps), /Forbidden/);
  assert.equal(db.getStrategy(strategy.id).leverage, 3);
  assert.equal(db.getReview(review.id).applied, null);
});

test("the page offers Apply only to the owner, on the latest review", async () => {
  const { review, strategy } = await reviewed();
  const mine = renderReviewBody({ strategy, review, builderUrl: "x", isLatest: true });
  assert.match(mine, /openApply\(\d+, 0\)/);
  assert.match(mine, /openApply\(\d+, 1\)/);
  assert.ok(!mine.includes(`onclick="openApply(${review.id}, 2)`)); // a variation that changes nothing has no button
  assert.match(mine, /the account this app is connected to/);
  assert.match(mine, /wallet 0xa71f…75cb/);

  const old = renderReviewBody({ strategy, review, builderUrl: "x", isLatest: false });
  assert.ok(!old.includes(`onclick="openApply(${review.id}`));
  const other = renderReviewBody({ strategy, review: { ...review, facts: { ...review.facts, owner: { kind: "email", label: "jo•••@gmail.com", yours: false } } }, builderUrl: "x" });
  assert.ok(!other.includes(`onclick="openApply(${review.id}`));
  assert.match(other, /not the account this app is connected to/);
});

test("the verdict from the site leads the table; the named row is pinned and keeps its own Apply index", async () => {
  const { review, strategy } = await reviewed();
  const v = review.facts.site.variations;
  // What a newer site sends: figures with leverage taken out, and a verdict naming one row
  const neutral = (x, id, extra) => ({ ...x, id, leverage: 3, price_total_pct: -10, price_drawdown_pct: 50, price_period_pct: [-5, -8, 3], held_up: false, weak: true, ...extra });
  const facts = { ...review.facts, site: { ...review.facts.site, variations: {
    ...v,
    current: neutral(v.current, "current", { price_total_pct: -50.7, price_drawdown_pct: 192.3 }),
    rows: [
      neutral(v.rows[0], "exit_or"),
      neutral(v.rows[1], "combined", { leverage: 1, price_total_pct: 49, price_drawdown_pct: 30.1, price_period_pct: [36.7, -1.5, 13.8], held_up: true, weak: false }),
      neutral(v.rows[2], "same"),
    ],
    verdict: { kind: "one_held_up", best_id: "combined", text: "One option came out ahead of your current rules.", leverage_note: "Your rules use 3x leverage. This table has leverage taken out." },
  } } };
  const page = renderReviewBody({ strategy, review: { ...review, facts }, builderUrl: "x" });
  assert.match(page, /One option came out ahead of your current rules\./);
  assert.match(page, /This table has leverage taken out/);
  assert.match(page, /Held up best/);
  assert.match(page, /\+49%/);                                       // leverage-neutral figure shown
  assert.match(page, /leverage 1x \(was 3x\)/);
  assert.match(page, /lost in 2 or more periods/);
  // Pinned first, but its button still points at its real place in the saved review (row 1)
  const order = [...page.matchAll(/onclick="openApply\(\d+, (\d+)\)"/g)].map(m => Number(m[1]));
  assert.deepEqual(order, [1, 0]);

  const lost = renderReviewBody({ strategy, builderUrl: "x", review: { ...review, facts: { ...facts, site: { ...facts.site, variations: { ...facts.site.variations,
    verdict: { kind: "all_lost", best_id: null, text: "These rules lost money, and so did every variation tested.", leverage_note: null } } } } } });
  assert.match(lost, /To pause it, go to/);
  assert.ok(!lost.includes("Held up best"));

  // A review saved before the site sent a verdict still renders
  const old = renderReviewBody({ strategy, review, builderUrl: "x" });
  assert.match(old, /No leverage and stop-loss 30%/);
  assert.ok(!old.includes("Held up best"));
});

test("findings use the site's verdict when there is one", async () => {
  const { buildFindings } = await import("../review.mjs");
  const base = { window_days: 30, positions: [], mismatches: [] };
  const site = verdict => ({ from: "2024-11-27", to: "2026-11-27", warnings: [], variations: { rows: [{ id: "combined", changes: ["Buy only when RSI ≤ 25", "No leverage"], beat_current_in: 2 }], verdict } });
  const one = buildFindings({ ...base, site: site({ kind: "one_held_up", best_id: "combined", text: "One option came out ahead." }) });
  const f = one.find(x => x.code === "verdict_one_held_up");
  assert.match(f.message, /24 months of past prices \(simulated\): One option came out ahead\./);
  assert.deepEqual(f.details, ["Buy only when RSI ≤ 25", "No leverage"]);
  assert.ok(!one.some(x => x.code === "no_clear_improvement"));
  const lost = buildFindings({ ...base, site: site({ kind: "all_lost", best_id: null, text: "All lost." }) });
  assert.equal(lost.find(x => x.code === "verdict_all_lost").level, "problem");
});
