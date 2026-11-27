import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";
const { collectionValue } = await import("../uniswap-api.mjs");

const WETH = "0x4200000000000000000000000000000000000006";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const VVV  = "0xacfE6019Ed1A7Dc6f7B508C02d1b04ec88cC21bf";
const prices = { [WETH.toLowerCase()]: 1670, [VVV.toLowerCase()]: 2.5 };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

test("fees are valued whether or not anything was swapped", () => {
  // The collection of 2026-11-27: WETH + VVV, swap did nothing. It was recorded as $0.00.
  const held = collectionValue({ collected0: 0.017855, collected1: 0.424604, addr0: WETH, addr1: VVV, sym0: "WETH", sym1: "VVV", prices });
  near(held.valueUsd, 0.017855 * 1670 + 0.424604 * 2.5);
  assert.deepEqual(held.unpriced, []);

  // Swapped: the WETH counts as the USDC it fetched, not its quoted price
  const swapped = collectionValue({ collected0: 0.017855, collected1: 0.424604, addr0: WETH, addr1: VVV, sym0: "WETH", sym1: "VVV", prices, swappedAddr: WETH, usdcFromSwap: 29.5 });
  near(swapped.valueUsd, 29.5 + 0.424604 * 2.5);

  // USDC is a dollar without a price lookup
  near(collectionValue({ collected0: 0.01, collected1: 12.34, addr0: WETH, addr1: USDC, sym0: "WETH", sym1: "USDC", prices, swappedAddr: WETH, usdcFromSwap: 16.6 }).valueUsd, 28.94);
});

test("a token with no price is named, and an unknown total is not zero", () => {
  const part = collectionValue({ collected0: 0.01, collected1: 5, addr0: WETH, addr1: "0x" + "ab".repeat(20), sym0: "WETH", sym1: "ODD", prices });
  near(part.valueUsd, 16.7);
  assert.deepEqual(part.unpriced, ["ODD"]);
  const none = collectionValue({ collected0: 0, collected1: 5, addr0: WETH, addr1: "0x" + "ab".repeat(20), sym0: "WETH", sym1: "ODD", prices: {} });
  assert.equal(none.valueUsd, null);
  assert.deepEqual(none.unpriced, ["ODD"]);
});
