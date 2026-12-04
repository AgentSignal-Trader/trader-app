import { test } from "node:test";
import assert from "node:assert/strict";
import { tradeVenue, triggerCloses } from "../trade-history.mjs";

test("a row goes to the exchange it names, not to Hyperliquid by default", () => {
  assert.equal(tradeVenue({ strategy_id: "manual", result_json: '{"exchange":"kraken"}' }), "kraken");
  assert.equal(tradeVenue({ strategy_id: "gone", exchange: "coinbase" }), "coinbase");
  assert.equal(tradeVenue({ strategy_id: "s1" }, { s1: "cryptocom" }), "cryptocom");
  assert.equal(tradeVenue({ strategy_id: "cosmos" }), "other");
  assert.equal(tradeVenue({ strategy_id: "gone" }), "hyperliquid");
});

test("a stop that filled in two parts is one close; ordinary fills are left out", () => {
  const orders = [{ order: { oid: 1, orderType: "Stop Market" } }, { order: { oid: 2, orderType: "Limit" } }];
  const fills = [
    { oid: 1, coin: "BTC", time: 5, sz: "0.001", px: "50000", closedPnl: "-1" },
    { oid: 1, coin: "BTC", time: 5, sz: "0.001", px: "50002", closedPnl: "-1.5" },
    { oid: 2, coin: "BTC", time: 6, sz: "1", px: "1", closedPnl: "0" },
  ];
  assert.deepEqual(triggerCloses(orders, fills), [{ oid: 1, coin: "BTC", time: 5, size: 0.002, pnl: -2.5, word: "STOP LOSS", price: 50001 }]);
});
