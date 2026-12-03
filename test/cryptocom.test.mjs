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

test("it can only read: no order, cancel, transfer or withdraw method exists", () => {
  const names = Object.getOwnPropertyNames(CryptoComExchange.prototype);
  assert.deepEqual(names.filter(n => /order|cancel|close|withdraw|transfer|leverage/i.test(n)), []);
});
