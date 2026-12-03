import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";

const { CryptoComExchange, paramString, sign } = await import("../exchanges/cryptocom.mjs");

test("params are written as one string: keys in order, nested values flattened", () => {
  assert.equal(paramString({}), "");
  assert.equal(paramString(undefined), "");
  assert.equal(paramString({ b: 2, a: "x" }), "axb2");
  assert.equal(paramString({ list: [{ z: 1, y: 2 }, "q"], a: null }), "anulllisty2z1q");
});

test("the signature is HMAC-SHA256 of method, id, key, params and nonce, in hex", () => {
  const body = { id: 7, method: "private/user-balance", params: {}, nonce: 1700000000000 };
  const want = crypto.createHmac("sha256", "secret").update("private/user-balance" + "7" + "key" + "" + "1700000000000").digest("hex");
  assert.equal(sign(body, "key", "secret"), want);
  assert.match(want, /^[0-9a-f]{64}$/);
});

const answer = (status, body) => ({ status, json: async () => body });
const SAMPLE = { id: 1, method: "private/user-balance", code: 0, result: { data: [{
  total_available_balance: "4721.05", total_cash_balance: "4721.05", instrument_name: "USD",
  position_balances: [
    { instrument_name: "CRO", quantity: "25000.5", market_value: "2100.04", reserved_qty: "100" },
    { instrument_name: "USD", quantity: "2621.01", market_value: "2621.01", reserved_qty: "0" },
    { instrument_name: "DUST", quantity: "0", market_value: "0" },
    { instrument_name: "NEWCOIN", quantity: "3" },
  ],
}] } };

test("balances: one signed POST, nothing but a read, rows largest first", async () => {
  const sent = [];
  const ex = new CryptoComExchange(" key ", "secret", { now: () => 1700000000000, fetch: async (url, init) => { sent.push({ url, init }); return answer(200, SAMPLE); } });
  const rows = await ex.listBalances();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://api.crypto.com/exchange/v1/private/user-balance");
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.api_key, "key");                                  // pasted with spaces: trimmed
  assert.equal(body.sig, sign(body, "key", "secret"));
  assert.equal(JSON.stringify(body).includes("secret"), false);       // the secret never leaves
  assert.deepEqual(rows.map(r => r.currency), ["USD", "CRO", "NEWCOIN"]);
  assert.deepEqual(rows[1], { currency: "CRO", amount: 25000.5, usd: 2100.04, reserved: 100, cash: false });
  assert.equal(rows[0].cash, true);
  assert.equal(rows[2].usd, null);                                    // no value given: unknown, never $0
});

test("a refusal is an error that says why, never an empty account", async () => {
  const ex = code => new CryptoComExchange("k", "s", { fetch: async () => answer(401, { code, message: "UNAUTHORIZED" }) });
  await assert.rejects(ex(40101).listBalances(), /API key or secret was not accepted.*code 40101/);
  await assert.rejects(ex(40103).listBalances(), /IP address is not on the key's allowed list/);
  await assert.rejects(ex(99999).listBalances(), /UNAUTHORIZED \(code 99999\)/);
  await assert.rejects(new CryptoComExchange("k", "s", { fetch: async () => ({ status: 502, json: async () => { throw new Error("html"); } }) }).listBalances(), /answered 502/);
  await assert.rejects(new CryptoComExchange("", "").listBalances(), /are required/);
});

test("it cannot move money out: no withdraw or transfer method exists", () => {
  const names = Object.getOwnPropertyNames(CryptoComExchange.prototype);
  assert.deepEqual(names.filter(n => /withdraw|transfer|deposit/i.test(n)), []);
});

// A stand-in exchange: answers by method name and keeps what was sent.
function fake({ balances = [], ask = "2.00", bid = "1.98", detail = { status: "FILLED", cumulative_quantity: "10", avg_price: "2.01" }, create = { order_id: "777" } } = {}) {
  const sent = [];
  const markets = [
    { symbol: "CRO_USD", inst_type: "CCY_PAIR", base_ccy: "CRO", quote_ccy: "USD", qty_tick_size: "1", price_tick_size: "0.00001", tradable: true },
    { symbol: "BTC_USD", inst_type: "CCY_PAIR", base_ccy: "BTC", quote_ccy: "USD", qty_tick_size: "0.00001", price_tick_size: "0.01", tradable: true },
    { symbol: "OLD_USD", inst_type: "CCY_PAIR", base_ccy: "OLD", quote_ccy: "USD", qty_tick_size: "1", tradable: false },
    { symbol: "CROUSD-PERP", inst_type: "PERPETUAL_SWAP", base_ccy: "CRO", quote_ccy: "USD", qty_tick_size: "1", tradable: true },
  ];
  const fetch = async (url, init) => {
    const method = url.split("/exchange/v1/")[1].split("?")[0], body = init?.body ? JSON.parse(init.body) : null;
    sent.push({ method, params: body?.params, body });
    const ok = result => answer(200, { code: 0, result });
    if (method === "public/get-instruments") return ok({ data: markets });
    if (method === "public/get-tickers") return ok({ data: [{ i: "CRO_USD", b: bid, k: ask }] });
    if (method === "public/get-candlestick") return ok({ data: [{ t: 2, c: "2" }, { t: 1, c: "1" }, { t: 3, c: "3" }] });
    if (method === "private/user-balance") return ok({ data: [{ position_balances: balances }] });
    if (method === "private/create-order") return typeof create === "function" ? create() : ok(create);
    if (method === "private/get-order-detail") return ok(typeof detail === "function" ? detail() : detail);
    throw new Error("unexpected " + method);
  };
  return { ex: new CryptoComExchange("k", "s", { fetch, sleep: async () => {} }), sent, orders: () => sent.filter(x => x.method === "private/create-order") };
}
const held = (currency, quantity, reserved_qty = "0") => ({ instrument_name: currency, quantity: String(quantity), market_value: String(quantity), reserved_qty });

test("a buy: only with the dollars for it, rounded down to the market's step, sent as spot, fill read back", async () => {
  const f = fake({ balances: [held("USD", 100)] });
  const r = await f.ex.placeMarketOrder("CRO-USD", "buy", 10.7);
  const o = f.orders();
  assert.equal(o.length, 1);
  assert.deepEqual({ ...o[0].params, client_oid: "x" }, { instrument_name: "CRO_USD", side: "BUY", type: "MARKET", quantity: "10", spot_margin: "SPOT", client_oid: "x" });
  assert.equal(o[0].body.sig, sign(o[0].body, "k", "s"));
  assert.deepEqual(r.response.data.statuses[0].filled, { totalSz: "10", avgPx: "2.01", oid: "777" });
});

test("a buy the account cannot pay for is refused before anything is sent: the app does not borrow", async () => {
  const f = fake({ balances: [held("USD", 15)] });
  await assert.rejects(f.ex.placeMarketOrder("CRO", "buy", 10), /Not enough dollars.*does not borrow.*Nothing was ordered/);
  assert.equal(f.orders().length, 0);
  const g = fake({ balances: [held("USD", 100, "90")] });            // held by open orders: not free
  await assert.rejects(g.ex.placeMarketOrder("CRO", "buy", 10), /Not enough dollars/);
  assert.equal(g.orders().length, 0);
});

test("a sell is never more than is held and free, and never a short", async () => {
  const f = fake({ balances: [held("CRO", 6.9)] });
  await f.ex.placeMarketOrder("CRO", "sell", 50);
  assert.equal(f.orders()[0].params.quantity, "6");
  assert.equal(f.orders()[0].params.side, "SELL");
  const none = fake({ balances: [held("USD", 100)] });
  await assert.rejects(none.ex.placeMarketOrder("CRO", "sell", 5), /Nothing to sell.*does not sell short/);
  assert.equal(none.orders().length, 0);
});

test("leverage above 1x is refused, 1x is fine; limit orders are not built", async () => {
  const { ex } = fake();
  await ex.setLeverage("CRO", 1);
  await assert.rejects(ex.setLeverage("CRO", 3), /spot only.*1x.*Nothing was ordered/);
  await assert.rejects(ex.placeLimitOrder("CRO", "buy", 1, 1), /not built yet/);
  assert.equal(ex.spotOnly, true);
});

test("a rejected order is reported as not filled; one that cannot be read back is not called failed", async () => {
  const rej = fake({ balances: [held("USD", 100)], detail: { status: "REJECTED", cumulative_quantity: "0", reason: "43005" } });
  assert.match((await rej.ex.placeMarketOrder("CRO", "buy", 10)).response.data.statuses[0].error, /rejected \(43005\)/);
  const blind = fake({ balances: [held("USD", 100)], detail: () => { throw new Error("down"); } });
  const r = await blind.ex.placeMarketOrder("CRO", "buy", 10);
  assert.equal(r.unconfirmed, true);
  assert.equal(r.response, undefined);                                // the engine then records it as placed, as it does for other exchanges
  assert.equal(blind.orders().length, 1);                             // and it was sent once
});

test("position, close, price, candles, markets", async () => {
  const f = fake({ balances: [held("CRO", 6.9, "2"), held("BTC", "0.000001")] });
  assert.deepEqual(await f.ex.getPosition("CRO-USD"), { szi: "6.9", entryPx: "0" });
  assert.equal(await f.ex.getPosition("BTC"), null);                  // under one step: dust, flat
  assert.equal(await f.ex.getMidPrice("CRO"), 1.99);
  assert.deepEqual((await f.ex.getCandles("CRO", "1h", 2)).map(c => c.t), [2, 3]);
  await assert.rejects(f.ex.getCandles("CRO", "8h", 2), /no 8h candles/);
  await assert.rejects(f.ex.getMidPrice("NOPE"), /no NOPE\/USD spot market/);
  await assert.rejects(f.ex.getMidPrice("OLD"), /not open for trading/);
  await f.ex.closePosition("CRO");
  assert.equal(f.orders()[0].params.quantity, "4");                   // 6.9 held, 2 in open orders, step 1
  assert.equal(await fake().ex.closePosition("CRO"), null);
});
