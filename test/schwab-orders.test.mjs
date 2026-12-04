import { test } from "node:test";
import assert from "node:assert/strict";
import { previewOrder, placeOrder, parseOption } from "../schwab-orders.mjs";

const OPT = "AAPL  261218C00200000";
function fake(positions = []) {
  const sent = [];
  return { sent, client: {
    getAccountNumbers: async () => [{ hashValue: "h" }],
    getAccount: async () => ({ securitiesAccount: { accountNumber: "12345678", positions } }),
    getQuote: async s => (parseOption(s) ? { bidPrice: 4.9, askPrice: 5.1 } : { bidPrice: 199, askPrice: 201 }),
    placeOrder: async (_h, order) => { sent.push(order); },
  }, env: {}, db: { insertTrade: () => {} } };
}
const pos = (symbol, longQuantity, shortQuantity = 0) => ({ instrument: { symbol }, longQuantity, shortQuantity });

test("the four option orders, with closing capped at what is held", async () => {
  const d = fake([pos(OPT, 2)]);
  const base = { symbol: OPT, quantity: 2, price: 5 };
  for (const action of ["BUY_TO_OPEN", "SELL_TO_OPEN", "SELL_TO_CLOSE"]) await placeOrder({ ...base, action, confirm: "PLACE" }, d);
  assert.deepEqual(d.sent.map(o => [o.orderType, o.orderLegCollection[0].instruction]), [["LIMIT", "BUY_TO_OPEN"], ["LIMIT", "SELL_TO_OPEN"], ["LIMIT", "SELL_TO_CLOSE"]]);
  await assert.rejects(previewOrder({ ...base, action: "BUY_TO_CLOSE" }, d), /You hold 0/);
  await previewOrder({ ...base, action: "BUY_TO_CLOSE" }, fake([pos(OPT, 0, 2)]));
  assert.match((await previewOrder({ ...base, action: "SELL_TO_OPEN" }, d)).warnings[0], /NOT covered/);
});

test("refusals send nothing", async () => {
  const d = fake([pos("AAPL", 10)]);
  const sell = { symbol: "AAPL", action: "SELL", quantity: 10, type: "MARKET", confirm: "PLACE" };
  await assert.rejects(placeOrder({ ...sell, quantity: 11 }, d), /You hold 10/);
  await assert.rejects(placeOrder({ ...sell, quantity: 1.5 }, d), /whole number/);
  await assert.rejects(placeOrder({ ...sell, type: "LIMIT", price: 100 }, d), /far below/);
  await assert.rejects(placeOrder({ ...sell, confirm: undefined }, d), /Not confirmed/);
  await assert.rejects(placeOrder(sell, { ...d, env: { TRADER_DRY_RUN: "1" } }), /Dry-run/);
  assert.equal(d.sent.length, 0);
  await placeOrder(sell, d);
  assert.equal(d.sent[0].orderLegCollection[0].instrument.assetType, "EQUITY");
});
