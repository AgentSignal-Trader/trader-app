import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";
const { buildPlan, stepFor, whoActs, renderCashPlan, THIN_FLAG_USD } = await import("../cash-plan.mjs");

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} vs ${b}`);
const src = (over, items) => ({ id: "s", venue: "On chain", name: "W", kind: "wallet", signs: "key", role: "manual", items, ...over });

test("who has to act follows how a wallet signs and what the owner allowed", () => {
  assert.equal(whoActs({ signs: "key", role: "manual" }), "click");
  assert.equal(whoActs({ signs: "key", role: "automated" }), "app");
  assert.equal(whoActs({ signs: "phone", role: "manual" }), "phone");
  assert.equal(whoActs({ signs: "password", role: "manual" }), "password");
  assert.equal(whoActs({ signs: "password", role: "automated" }), "app");       // the older vault with its password stored
  assert.equal(whoActs({ signs: "api", role: "automated" }), "app");
  assert.equal(whoActs({ signs: "agent", role: "automated" }), "app");
  assert.equal(whoActs({ signs: "none", role: "watch" }), "elsewhere");
});

test("each holding gets the step that turns it into cash, and an honest word on whether the app can do it", () => {
  const w = src({}, []);
  assert.deepEqual([stepFor(w, { asset: "USDC", value_usd: 5, type: "cash" }).done, stepFor(w, { asset: "USDC", value_usd: 5, type: "cash" }).cost_usd], [true, 0]);

  const eth = stepFor(w, { asset: "ETH", value_usd: 1000, type: "native" });
  assert.deepEqual([eth.action, eth.built, eth.flags], ["Swap ETH to USDC", false, []]);
  near(eth.cost_usd, 3);
  assert.match(eth.note, /Keep a little back to pay network fees/);

  const thin = stepFor(w, { asset: "sIMD", value_usd: THIN_FLAG_USD, type: "spot" });
  assert.match(thin.flags[0], /Thinly traded: selling this much may move the price, and that is not estimated/);
  assert.deepEqual(stepFor(w, { asset: "sIMD", value_usd: THIN_FLAG_USD - 1, type: "spot" }).flags, []);
  assert.deepEqual(stepFor(w, { asset: "WBTC", value_usd: 90000, type: "spot" }).flags, []);          // a deep market

  const lp = stepFor(w, { asset: "WETH/VVV", value_usd: 7000, type: "lp", thin: true });
  assert.equal(lp.action, "Remove the liquidity, then swap both tokens to USDC");
  assert.match(lp.flags[0], /One side is thinly traded/);
  assert.match(stepFor(w, { asset: "IMD", value_usd: 10, type: "staked" }).flags[0], /waiting period/);
  assert.match(stepFor(w, { asset: "ODD", value_usd: null, type: "spot" }).flags[0], /No price/);

  // A watched wallet: the step is named, and it is said plainly that it cannot be done here
  const watched = stepFor(src({ signs: "none", role: "watch" }), { asset: "ETH", value_usd: 100, type: "native" });
  assert.equal(watched.who, "elsewhere");
  assert.match(watched.flags[0], /Watched only: the app holds no key/);

  const hl = { venue: "Hyperliquid", kind: "hyperliquid", signs: "agent", role: "automated" };
  const perp = stepFor(hl, { asset: "NEAR", value_usd: 20, type: "perp", detail: "long 6.8 NEAR" });
  assert.deepEqual([perp.action, perp.built, perp.who], ["Close the long 6.8 NEAR at market", true, "app"]);
  near(perp.cost_usd, 0.009);
  assert.equal(stepFor(hl, { asset: "BTC", value_usd: 0, type: "order", detail: "buy 0.00084 BTC @ 59000" }).built, true);

  const kr = { venue: "Kraken", kind: "exchange", signs: "api", role: "automated" };
  const akt = stepFor(kr, { asset: "AKT", value_usd: 3000, type: "spot" });
  assert.deepEqual([akt.action, akt.built, akt.who], ["Sell AKT for dollars at market", false, "app"]);
  near(akt.cost_usd, 12);
  assert.match(stepFor(kr, { asset: "ETH", value_usd: 100, type: "staked" }).flags[0], /unstaking can take days/);

  const sw = stepFor({ venue: "Schwab", kind: "brokerage", signs: "api", role: "automated" }, { asset: "VTI", value_usd: 50000, type: "stock" });
  assert.deepEqual([sw.action, sw.cost_usd, sw.flags], ["Sell VTI at market", 0, []]);
  assert.match(sw.note, /Only while the stock market is open/);
});

test("the plan adds up, biggest place first, and counts what can and cannot be done", () => {
  const plan = buildPlan([
    src({ id: "a", name: "Small" }, [{ asset: "USDC", value_usd: 100, type: "cash" }, { asset: "ETH", value_usd: 900, type: "native" }]),
    { id: "k", venue: "Kraken", name: "Kraken", kind: "exchange", signs: "api", role: "automated", hidden: 3, items: [{ asset: "AKT", value_usd: 3000, type: "spot" }, { asset: "USD", value_usd: 400, type: "cash" }] },
    { id: "h", venue: "Hyperliquid", name: "Trading", kind: "hyperliquid", signs: "agent", role: "automated", items: [{ asset: "NEAR", value_usd: 20, type: "perp", detail: "long 6.8 NEAR" }] },
    src({ id: "v", name: "Vault", signs: "phone" }, [{ asset: "ODD", value_usd: null, type: "spot" }, { asset: "sIMD", value_usd: 2000, type: "spot" }]),
    { id: "x", venue: "Coinbase", name: "Coinbase", kind: "exchange", signs: "api", role: "automated", error: "401 Unauthorized", items: [] },
  ]);
  assert.deepEqual(plan.groups.map(g => g.id), ["k", "v", "a", "h", "x"]);
  const t = plan.totals;
  near(t.total, 6420); near(t.cash, 500); near(t.to_convert, 5920);
  near(t.cost, 3000 * 0.004 + 900 * 0.003 + 20 * 0.00045 + 2000 * 0.003);
  near(t.proceeds, t.total - t.cost);
  assert.equal(t.steps, 5);
  assert.deepEqual([t.built.steps, t.built.value, t.not_built.steps], [1, 20, 4]);
  assert.deepEqual([t.by_who.app.steps, t.by_who.click.steps, t.by_who.phone.steps, t.by_who.elsewhere.steps], [2, 1, 2, 0]);
  assert.equal(t.unpriced, 1);
  assert.equal(t.flagged.steps, 2);                                   // no price, and a thin token
  assert.deepEqual(plan.errors, ["Coinbase: 401 Unauthorized"]);
  assert.deepEqual(plan.groups[0].rows.map(r => r.asset), ["AKT", "USD"]);          // largest first within a place

  const html = renderCashPlan(plan);
  assert.match(html, /A plan only\. Nothing on this page sells or moves anything/);
  assert.match(html, /Not everything could be read/);
  assert.match(html, /Coinbase: 401 Unauthorized/);
  assert.match(html, /3 small or unpriced holdings left out/);
  assert.match(html, /Can do today/);
  assert.match(html, /Not built/);
  assert.doesNotMatch(html, /<button/);                               // nothing to press: it is a plan
  assert.match(renderCashPlan(buildPlan([src({ name: "<b>x</b>" }, [])])), /&lt;b&gt;x&lt;\/b&gt;/);
});
