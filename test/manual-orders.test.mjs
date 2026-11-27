import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEngine, makeStrategy, FakeExchange } from "./helpers.mjs";

const { db } = await loadEngine();
const {
  stopAdvice, readOrderResult, recordLimitOrder, checkPendingOrders, adoptRestingOrders, protectManualEntry,
} = await import("../manual-orders.mjs");

/** FakeExchange plus the two things order tracking reads. */
class Ex extends FakeExchange {
  constructor(opts) { super(opts); this.open = []; this.fills = []; }
  async getOpenOrders() { return this.open.slice(); }
  async getFills() { return this.fills.slice(); }
}
const tradesOf = id => db.getTradeHistory(id, 10).map(t => t.action);
const alertsOf = id => db.getOpenAlerts().filter(a => a.strategy_id === id);

test("stop advice: no stop at 10x, switched off", () => {
  const a = stopAdvice({ leverage: 10, sl_pct: null, active: 0 });
  assert.equal(a.has_stop, false);
  assert.equal(a.liquidation_pct, 9.8);
  assert.equal(a.suggested_stop_pct, 4.9);
  assert.match(a.warning, /no stop-loss\. At 10x a move of about 9\.8% against the position liquidates it/);
  assert.match(a.warning, /switched off, so the app will not check this position/);
});

test("stop advice: a stop beyond liquidation, a sound stop, and no leverage", () => {
  assert.match(stopAdvice({ leverage: 5, sl_pct: 30, active: 1 }).warning, /further away than liquidation \(about 19\.6% at 5x\)/);
  const ok = stopAdvice({ leverage: 3, sl_pct: 8, active: 1 });
  assert.equal(ok.warning, null);
  assert.equal(ok.suggested_stop_pct, 8);                           // the strategy's own stop is offered
  const spot = stopAdvice({ leverage: 1, sl_pct: null, active: 1 });
  assert.equal(spot.liquidation_pct, null);
  assert.equal(spot.suggested_stop_pct, 10);
  assert.match(spot.warning, /Nothing limits the loss/);
});

test("reading what the exchange said about an order", () => {
  assert.deepEqual(readOrderResult({ response: { data: { statuses: [{ resting: { oid: 618353695180 } }] } } }), { oid: "618353695180" });
  assert.deepEqual(readOrderResult({ response: { data: { statuses: [{ filled: { totalSz: "0.5", avgPx: "100.5", oid: 7 } }] } } }), { oid: "7", filled: { size: 0.5, price: 100.5 } });
  assert.deepEqual(readOrderResult({ response: { data: { statuses: [{ error: "Insufficient margin" }] } } }), { error: "Insufficient margin" });
  assert.deepEqual(readOrderResult(null), {});
});

test("a limit order is logged as placed, not entered, and becomes an entry only when it fills", async () => {
  const s = makeStrategy(db, { name: "BTC TRADER", symbol: "BTC-USD", leverage: 10 });
  const ex = new Ex({ mid: 59886 });
  const action = recordLimitOrder({ strategy: s, oid: "618353695180", side: "buy", size: 0.00084, limitPrice: 59000, leverage: 10, stopPct: 5 });
  assert.equal(action, "LIMIT ORDER PLACED: BUY 0.00084 BTC @ $59,000 (10x), 5% stop when it fills [manual]");
  assert.ok(!tradesOf(s.id).some(a => a.startsWith("ENTERED")));    // the log does not claim a position

  ex.open = [{ id: 618353695180, asset: "BTC", side: "buy", size: 0.00084, limitPrice: 59000 }];
  assert.deepEqual(await checkPendingOrders({ exchange: ex }), [{ oid: "618353695180", outcome: "resting" }]);
  assert.equal(tradesOf(s.id).length, 1);
  assert.equal(ex.calls.length, 0);

  // It fills
  ex.open = [];
  ex.fills = [{ oid: 618353695180, sz: "0.00084", px: "59000", coin: "BTC" }, { oid: 1, sz: "9", px: "1", coin: "NEAR" }];
  const out = await checkPendingOrders({ exchange: ex });
  assert.equal(out[0].outcome, "filled, stop placed");
  assert.match(tradesOf(s.id)[0], /^ENTERED LONG 0\.00084 BTC @ ~\$59,000 \(limit order filled, 10x\) \[manual\]$/);
  assert.deepEqual(ex.calls, [["stop", "sell", 0.00084, 59000 * 0.95]]);   // the stop that was asked for, 5% under the fill
  assert.equal(alertsOf(s.id).filter(a => a.code === "manual_no_stop").length, 0);
  assert.deepEqual(await checkPendingOrders({ exchange: ex }), []);         // nothing left to follow
});

test("a limit order that fills with no stop raises an alert instead of passing silently", async () => {
  const s = makeStrategy(db, { name: "BTC TRADER 2", symbol: "BTC-USD", leverage: 10 });
  db.setStrategyActive(s.id, false);
  const ex = new Ex({ mid: 59886 });
  recordLimitOrder({ strategy: db.getStrategy(s.id), oid: "42", side: "buy", size: 0.001, limitPrice: 59000, leverage: 10, stopPct: null });
  ex.fills = [{ oid: 42, sz: "0.0004", px: "59000" }, { oid: 42, sz: "0.0006", px: "58990" }];   // filled in two pieces
  const out = await checkPendingOrders({ exchange: ex });
  assert.equal(out[0].outcome, "filled, no stop");
  assert.equal(ex.count("stop"), 0);
  const alert = alertsOf(s.id).find(a => a.code === "manual_no_stop");
  assert.equal(alert.level, "critical");
  assert.match(alert.message, /long 0\.001 BTC opened at about \$58,994 with NO stop-loss/);
  assert.match(alert.message, /At 10x a move of about 9\.8% against it liquidates/);
  assert.match(alert.message, /switched off, so the app is not managing it/);
});

test("a cancelled limit order is logged as cancelled; a partly filled one is still followed", async () => {
  const s = makeStrategy(db, { name: "NEAR manual", symbol: "NEAR-USD" });
  const ex = new Ex({ mid: 3 });
  recordLimitOrder({ strategy: s, oid: "77", side: "sell", size: 10, limitPrice: 3.5, leverage: 3 });
  ex.open = [{ id: 77, asset: "NEAR", side: "sell", size: 6, limitPrice: 3.5 }];
  ex.fills = [{ oid: 77, sz: "4", px: "3.5" }];
  assert.equal((await checkPendingOrders({ exchange: ex }))[0].outcome, "partly filled");

  const t = makeStrategy(db, { name: "NEAR manual 2", symbol: "NEAR-USD" });
  recordLimitOrder({ strategy: t, oid: "78", side: "buy", size: 10, limitPrice: 2.5, leverage: 3 });
  ex.open = [{ id: 77, asset: "NEAR", side: "sell", size: 6, limitPrice: 3.5 }];      // 78 is gone, and it never filled
  const out = await checkPendingOrders({ exchange: ex });
  assert.equal(out.find(o => o.oid === "78").outcome, "cancelled");
  assert.match(tradesOf(t.id)[0], /^LIMIT ORDER CANCELLED: BUY 10 NEAR @ \$2\.5, nothing filled/);
  assert.ok(!tradesOf(t.id).some(a => a.startsWith("ENTERED")));
});

test("an order logged as entered before tracking existed is corrected and followed", async () => {
  const s = makeStrategy(db, { name: "BTC old", symbol: "BTC-USD", leverage: 10 });
  // Exactly what the app wrote on 2026-11-27 for an order that was only resting
  db.insertTrade({ strategy_id: s.id, action: "ENTERED LONG 0.00084 BTC (limit @ $59,000, 10x) [manual]", asset: "BTC", size: 0.00084, price: 59886, leverage: 10 });
  const ex = new Ex({ mid: 59886 });
  ex.open = [{ id: 999000111, asset: "BTC", side: "buy", size: 0.00084, limitPrice: 59000 }, { id: 5, asset: "ETH", side: "buy", size: 1, limitPrice: 1000 }];

  assert.equal(await adoptRestingOrders([s], { exchange: ex }), 1);
  assert.equal(tradesOf(s.id)[0], "LIMIT ORDER PLACED: BUY 0.00084 BTC @ $59,000 (10x) [manual]");
  assert.equal(db.getPendingOrderByOid("999000111").status, "resting");
  assert.equal(await adoptRestingOrders([s], { exchange: ex }), 0);          // once only

  // A market entry, or a limit order that has already filled, is left alone
  const m = makeStrategy(db, { name: "NEAR real", symbol: "NEAR-USD" });
  db.insertTrade({ strategy_id: m.id, action: "ENTERED LONG 6.8 NEAR (market @ ~$2.62, 3x) [manual]", asset: "NEAR", size: 6.8, price: 2.62, leverage: 3 });
  db.insertTrade({ strategy_id: m.id, action: "ENTERED LONG 5 NEAR (limit @ $2.5, 3x) [manual]", asset: "NEAR", size: 5, price: 2.6, leverage: 3 });
  ex.open = [];
  assert.equal(await adoptRestingOrders([m], { exchange: ex }), 0);
  assert.match(tradesOf(m.id)[0], /^ENTERED LONG 5 NEAR/);
});

test("opening at market by hand: the stop asked for is placed, or the gap is announced", async () => {
  const s = makeStrategy(db, { name: "manual market", symbol: "NEAR-USD", leverage: 3 });
  const ex = new Ex({ mid: 3 });
  assert.equal(await protectManualEntry({ strategy: s, exchange: ex, side: "sell", size: 10, price: 3, leverage: 3, stopPct: 6 }), "stop placed");
  assert.deepEqual(ex.calls, [["stop", "buy", 10, 3 * 1.06]]);      // a short's stop sits above the entry
  assert.equal(await protectManualEntry({ strategy: s, exchange: ex, side: "buy", size: 10, price: 3, leverage: 3, stopPct: null }), "no stop");
  assert.ok(alertsOf(s.id).some(a => a.code === "manual_no_stop"));
});

test("Kraken nonces are in microseconds and never repeat or go backwards", async () => {
  const { nextKrakenNonce } = await import("../exchanges/kraken.mjs");
  const t = 1795800000000;
  const a = BigInt(nextKrakenNonce(t));
  assert.equal(a, BigInt(t) * 1000n);                              // microseconds: accepted by keys other programs have used
  const b = BigInt(nextKrakenNonce(t));                            // two requests in the same millisecond
  const c = BigInt(nextKrakenNonce(t - 5000));                     // the clock stepped back
  assert.ok(b > a && c > b);
  assert.ok(BigInt(nextKrakenNonce(t + 1)) > c);
});

test("an order the app cannot see is not called cancelled, and a wrong 'cancelled' is put right", async () => {
  // 2026-11-27: the signer was switched to another account while a BTC order rested on the first.
  // The app looked at the new account, did not find the order, and logged it as cancelled.
  const { reopenWronglyCancelled } = await import("../manual-orders.mjs");
  const check = async (exchange, oid) => (await checkPendingOrders({ exchange })).find(r => r.oid === oid);   // other tests' orders are in the same database
  const s = makeStrategy(db, { symbol: "BTC-USD", leverage: 10 });
  recordLimitOrder({ strategy: s, oid: "9001", side: "buy", size: 0.00084, limitPrice: 59000, leverage: 10 });

  // Looking at another account: no such open order, no fills, and the exchange does not know the oid there
  const elsewhere = new Ex({ mid: 59700 });
  elsewhere.getOrderStatus = async () => "unknownOid";
  assert.match((await check(elsewhere, "9001")).outcome, /cannot be followed \(exchange says unknownOid\); left as resting/);
  assert.equal(db.getPendingOrderByOid("9001").status, "resting");
  assert.equal(tradesOf(s.id).some(a => a.startsWith("LIMIT ORDER CANCELLED")), false);
  const alert = alertsOf(s.id).find(a => a.code === "order_not_visible");
  assert.match(alert.message, /BUY 0\.00084 BTC @ \$59,000 cannot be followed\. It is not an order of the account the app is signing for now.*may still be open and may still fill/);

  // The exchange saying "open" while the list missed it (a lagging read) is not a cancel either
  elsewhere.getOrderStatus = async () => "open";
  assert.match((await check(elsewhere, "9001")).outcome, /exchange says open/);
  assert.equal(db.getPendingOrderByOid("9001").status, "resting");

  // Back on the right account: followed again, and the alert clears
  const right = new Ex({ mid: 59700 });
  right.open = [{ id: 9001, asset: "BTC", side: "buy", size: 0.00084, limitPrice: 59000 }];
  right.getOrderStatus = async () => "open";
  assert.deepEqual(await check(right, "9001"), { oid: "9001", outcome: "resting" });
  assert.equal(alertsOf(s.id).some(a => a.code === "order_not_visible"), false);

  // Only the exchange saying so makes it cancelled
  right.open = [];
  right.getOrderStatus = async () => "canceled";
  assert.equal((await check(right, "9001")).outcome, "cancelled");
  assert.equal(tradesOf(s.id)[0], "LIMIT ORDER CANCELLED: BUY 0.00084 BTC @ $59,000, nothing filled [manual]");

  // A record closed wrongly (as the old code did) is reopened when the order is seen open again
  const t = makeStrategy(db, { symbol: "BTC-USD", leverage: 10 });
  recordLimitOrder({ strategy: t, oid: "9002", side: "buy", size: 0.00084, limitPrice: 59000, leverage: 10 });
  const blind = new Ex({ mid: 59700 });                           // no getOrderStatus: behaves as the old code did
  assert.equal((await check(blind, "9002")).outcome, "cancelled");
  right.open = [{ id: 9002, asset: "BTC", side: "buy", size: 0.00084, limitPrice: 59000 }];
  assert.equal(await reopenWronglyCancelled([t], { exchange: right }), 1);
  assert.equal(db.getPendingOrderByOid("9002").status, "resting");
  assert.match(tradesOf(t.id)[0], /^LIMIT ORDER STILL OPEN: BUY 0\.00084 BTC @ \$59,000\. An entry here said it was cancelled; that was wrong/);
  assert.equal(await reopenWronglyCancelled([t], { exchange: right }), 0);          // once
  assert.deepEqual(await check(right, "9002"), { oid: "9002", outcome: "resting" });
});
