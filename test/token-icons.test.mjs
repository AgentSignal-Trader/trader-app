import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenIcon, tokenIconScript, _clearIconCache } from "../token-icons.mjs";

const none = async () => ({ tokens: [] });

test("a listed token is found by its contract, whatever it is called", async () => {
  _clearIconCache();
  const url = await tokenIcon({ chain: "base", symbol: "anything", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, { search: none });
  assert.match(url, /usdc\.svg$/);
});

test("another contract calling itself USDC gets no USDC logo", async () => {
  _clearIconCache();
  const search = async () => ({ tokens: [{ id: "base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", symbol: "USDC", logoURI: "https://x/usdc.png" }] });
  assert.equal(await tokenIcon({ chain: "base", symbol: "USDC", address: "0x" + "1".repeat(40) }, { search }), null);
});

test("ETH without a contract of its own, THORChain coins, and only https", async () => {
  _clearIconCache();
  assert.match(await tokenIcon({ chain: "base", symbol: "ETH", address: "0x" + "0".repeat(40) }, { search: none }), /eth\.svg$/);
  assert.match(await tokenIcon({ chain: "thorchain", symbol: "sTCY" }, { search: none }), /thor\.tcy\.png$/);
  const bad = async () => ({ tokens: [{ id: "osmosis:x", symbol: "BAD", logoURI: "javascript:alert(1)" }] });
  assert.equal(await tokenIcon({ chain: "cosmos", symbol: "BAD" }, { search: bad }), null);
});

test("the page script parses", () => { new Function(tokenIconScript()); });
