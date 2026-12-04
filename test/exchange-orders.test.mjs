import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";

const { placeLimitOrder, limitOrderInfo, freeBalances, readPlaced, throughPct, MAX_THROUGH_PCT } = await import("../exchange-orders.mjs");

/** A stand-in exchange: BTC at 50,000, with what is free given by the test. */
function world({ exchange = "kraken", base = 1, usd = 10_000, hold = 0, answer = null } = {}) {
  const placed = [], rows = [];
  const client = {
    getMidPrice: async () => 50_000,
    balances: async () => ({ XXBT: { balance: String(base + hold), hold_trade: String(hold) }, ZUSD: { balance: String(usd), hold_trade: "0" } }),
    listAccounts: async () => [{ currency: "BTC", available_balance: { value: String(base) } }, { currency: "USD", available_balance: { value: String(usd / 2) } }, { currency: "USDC", available_balance: { value: String(usd / 2) } }],
    placeLimitOrder: async (...args) => { placed.push(args); return answer ?? (exchange === "kraken" ? { txid: ["OABC-123"] } : { success: true, success_response: { order_id: "cb-1" } }); },
  };
  return { deps: { client, env: {}, db: { insertTrade: r => rows.push(r) } }, placed, rows, exchange };
}
const order = (w, over = {}) => placeLimitOrder({ exchange: w.exchange, asset: "BTC", side: "sell", amount: 0.5, price: 55_000, confirm: "PLACE", ...over }, w.deps);

test("a resting sale is placed as asked, recorded, and never without the owner's confirmation", async () => {
  const w = world();
  await assert.rejects(order(w, { confirm: undefined }), /Not confirmed/);
  assert.equal(w.placed.length, 0);
  const r = await order(w);
  assert.deepEqual(w.placed, [["BTC", "sell", 0.5, 55_000]]);
  assert.deepEqual({ id: r.id, immediate: r.immediate }, { id: "OABC-123", immediate: false });
  assert.equal(r.words, "LIMIT ORDER PLACED: SELL 0.5 BTC @ $55,000.00 on Kraken [manual]");
  assert.equal(w.rows.length, 1);
  assert.equal(w.rows[0].strategy_id, "manual");
  assert.equal(w.rows[0].result.orderId, "OABC-123");
});

test("nothing is borrowed: a sale above what is free, or a purchase above the free dollars, is refused before the exchange is asked", async () => {
  const w = world({ base: 0.4 });
  await assert.rejects(order(w), /Only 0\.4 BTC is free/);
  const held = world({ base: 0.2, hold: 0.8 });                       // 1 BTC in the account, 0.8 of it in another open order
  await assert.rejects(order(held), /Only 0\.2 BTC is free on Kraken \(the rest may be in other open orders\)/);
  const poor = world({ usd: 1000 });
  await assert.rejects(order(poor, { side: "buy", amount: 0.1, price: 49_000 }), /needs \$4,900\.00 and \$1,000\.00 \(USD\) is free/);
  assert.equal(w.placed.length + held.placed.length + poor.placed.length, 0);
  const ok = world({ usd: 5000 });
  await order(ok, { side: "buy", amount: 0.1, price: 49_000 });
  assert.deepEqual(ok.placed, [["BTC", "buy", 0.1, 49_000]]);
});

test("a price far through the market is refused; one just through it is placed and said to fill at once", async () => {
  assert.equal(MAX_THROUGH_PCT, 5);
  assert.equal(throughPct("buy", 52_500, 50_000), 5.000000000000004);
  const w = world();
  await assert.rejects(order(w, { price: 40_000 }), /20\.0% below the market .* Nothing was placed/);                 // selling a fifth under the market
  await assert.rejects(order(w, { side: "buy", amount: 0.01, price: 500_000 }), /above the market/);                  // a zero too many
  assert.equal(w.placed.length, 0);
  const r = await order(w, { price: 49_500 });                                                                       // 1% under: allowed, fills now
  assert.equal(r.immediate, true);
  assert.equal(w.placed.length, 1);
});

test("bad asks are refused: another exchange, a dollar as the asset, no amount, dry-run", async () => {
  const w = world();
  await assert.rejects(order(w, { exchange: "binance" }), /Kraken and Coinbase/);
  await assert.rejects(order(w, { asset: "USDC" }), /dollar side/);
  await assert.rejects(order(w, { asset: "BTC; DROP" }), /ticker/);
  await assert.rejects(order(w, { amount: 0 }), /amount above zero/);
  await assert.rejects(order(w, { price: -1 }), /price above zero/);
  await assert.rejects(order(w, { side: "short" }), /buy or a sell/);
  await assert.rejects(placeLimitOrder({ exchange: "kraken", asset: "BTC", side: "sell", amount: 0.5, price: 55_000, confirm: "PLACE" }, { ...w.deps, env: { TRADER_DRY_RUN: "1" } }), /dry-run/);
  assert.equal(w.placed.length, 0);
  assert.equal(w.rows.length, 0);
});

test("an order the exchange refuses is reported as refused and leaves no history row", async () => {
  const cb = world({ exchange: "coinbase", answer: { success: false, error_response: { message: "Insufficient balance in source account" } } });
  await assert.rejects(order(cb), /Coinbase refused the order: Insufficient balance in source account Nothing was placed/);
  assert.equal(cb.rows.length, 0);
  const kr = world();
  kr.deps.client.placeLimitOrder = async () => { throw new Error("Kraken API: EOrder:Invalid price"); };
  await assert.rejects(order(kr), /Kraken refused the order: EOrder:Invalid price/);
  assert.equal(kr.rows.length, 0);
  assert.deepEqual(readPlaced("kraken", {}), { error: "Kraken did not return an order id." });
  assert.deepEqual(readPlaced("coinbase", { success: true, success_response: { order_id: "x" } }), { id: "x" });
});

test("what is free: Kraken less what open orders hold, Coinbase USD and USDC together; the dialog's figures read only", async () => {
  const kr = world({ base: 0.2, hold: 0.8, usd: 300 });
  assert.deepEqual(await freeBalances("kraken", "BTC", kr.deps.client), { base: 0.2, quote: 300, quote_words: "USD" });
  kr.deps.client.balances = async () => ({ XXBT: "1.5", ZUSD: "20" });                       // a key that may not read the extended balance
  assert.deepEqual(await freeBalances("kraken", "BTC", kr.deps.client), { base: 1.5, quote: 20, quote_words: "USD" });
  const cb = world({ exchange: "coinbase", base: 2, usd: 1000 });
  assert.deepEqual(await freeBalances("coinbase", "BTC", cb.deps.client), { base: 2, quote: 1000, quote_words: "USD + USDC" });
  const info = await limitOrderInfo({ exchange: "Coinbase", asset: "btc" }, cb.deps);
  assert.deepEqual([info.asset, info.mid, info.base_free, info.quote_free], ["BTC", 50_000, 2, 1000]);
  assert.equal(cb.placed.length, 0);
});
