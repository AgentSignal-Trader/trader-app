import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";

const db = await import("../db.mjs");
const math = await import("../lp/math.mjs");
const { arm, disarm, checkLimits, fullFill, terms, FILLED, NEEDS_YOU, FAILING } = await import("../lp/autoclose.mjs");

const OWNER = "0x217c05b2a1a8ea1f1f4a9c3b6c2d7e8f90a1b2c3";
const WETH = { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 };
const VVV = { address: "0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf", symbol: "VVV", decimals: 18 };

// A range under the price: only VVV (token1) in it. VVV getting dearer moves the tick DOWN through it.
let n = 0;
function world({ role = "automated" } = {}) {
  const tokenId = String(++n);
  const w = { tick: 900, liquidity: 10n ** 21n, sent: [], now: 1_000_000 };
  const key = `lp:base:v3:${tokenId}`;
  Object.assign(w, { key, ref: { chain: "base", version: "v3", tokenId } });
  w.deps = {
    readPosition: async () => ({ chain: "base", chainName: "Base", version: "v3", tokenId, manager: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1", owner: OWNER, pair: "WETH/VVV",
      token0: WETH, token1: VVV, tickLower: 200, tickUpper: 800, tick: w.tick, sqrtPriceX96: math.sqrtRatioAtTick(w.tick), liquidity: w.liquidity }),
    signerFor: async () => ({ kind: "key", name: "LBP", key: "0x" + "11".repeat(32) }),
    book: [{ address: OWNER, role }],
    dryRun: async () => {}, usdPrices: async () => ({}), netChanges: async () => [0n, 0n], now: () => w.now,
    client: { getTransactionReceipt: async () => { throw new Error("unknown"); } },
    sendWithKey: async (_c, tx) => { w.sent.push(tx); w.liquidity = 0n; return { hash: "0xabc", confirmed: true, receipt: null }; },
  };
  w.check = (opts = {}) => checkLimits({ env: {}, ...opts }, w.deps).then(r => r.find(x => x.key === key)?.outcome);
  w.alerts = () => db.getOpenAlerts().filter(a => a.strategy_id === key).map(a => a.code);
  return w;
}
const clear = () => db.listLpLimits().forEach(r => db.deleteLpLimit(r.key));

test("left alone until the price is wholly through, then removed once and recorded", async () => {
  clear();
  const w = world();
  assert.equal((await arm(w.ref, {}, w.deps)).direction, "down");
  assert.equal(await w.check(), "waiting");
  w.tick = 500; assert.equal(await w.check(), "waiting");       // part way: earns, stays
  w.tick = 200; assert.equal(await w.check(), "waiting");       // on the edge, not past it
  w.tick = 199; assert.equal(await w.check(), "filled");
  assert.equal(w.sent.length, 1);
  assert.equal(db.getLpLimit(w.key), null);
  assert.deepEqual(w.alerts(), [FILLED]);
  assert.equal(db.getTradeHistory("uniswap", 5)[0].action, "LIMIT SOLD");     // VVV turned into WETH
});

test("the removal asks for the whole filled amount", () => {
  const p = { tickLower: 200, tickUpper: 800, liquidity: 10n ** 21n };
  const down = fullFill(p, "down"), up = fullFill(p, "up");
  const inside = math.amountsForLiquidity(math.sqrtRatioAtTick(201), 200, 800, p.liquidity);
  assert.ok(inside.amount0 < down.amount0Min);                 // a price back inside the range pays too little: refused
  assert.equal(down.amount1Min, 0n);
  assert.ok(math.amountsForLiquidity(math.sqrtRatioAtTick(799), 200, 800, p.liquidity).amount1 < up.amount1Min);
});

test("a wallet that may not sign alone, paused trading and dry-run send nothing", async () => {
  for (const [role, opts] of [["manual", {}], ["automated", { paused: true }], ["automated", { env: { TRADER_DRY_RUN: "1" } }]]) {
    clear();
    const w = world({ role });
    await arm(w.ref, {}, w.deps);
    w.tick = 100;
    assert.equal(await w.check(opts), "needs_you");
    assert.equal(w.sent.length, 0);
    assert.deepEqual(w.alerts(), [NEEDS_YOU]);
  }
});

test("sent and not seen: nothing more is sent until it lands or times out", async () => {
  clear();
  const w = world();
  await arm(w.ref, {}, w.deps);
  w.deps.sendWithKey = async () => { w.sent.push(1); return { hash: "0xdef", confirmed: false }; };
  w.tick = 100;
  assert.equal(await w.check(), "pending");
  assert.equal(await w.check(), "pending");
  assert.equal(w.sent.length, 1);
  await assert.rejects(() => disarm(w.ref, w.deps), /already been sent/);
  w.liquidity = 0n;
  assert.equal(await w.check(), "filled");
});

test("a price that comes back is not a failure; repeated real failures raise an alert", async () => {
  clear();
  const w = world();
  await arm(w.ref, {}, w.deps);
  w.tick = 100;
  w.deps.dryRun = async () => { w.tick = 500; throw new Error("Price slippage check"); };
  assert.equal(await w.check(), "waiting");
  assert.equal(db.getLpLimit(w.key).failures, 0);
  w.deps.dryRun = async () => { throw new Error("no gas"); };
  w.tick = 100;
  for (let i = 0; i < 3; i++) assert.equal(await w.check(), "failed");
  assert.deepEqual(w.alerts(), [FAILING]);
});

test("inside the range the owner must say which way; a position closed by hand is forgotten", async () => {
  clear();
  const w = world();
  w.tick = 500;
  await assert.rejects(() => arm(w.ref, {}, w.deps), /which way/);
  await arm(w.ref, { direction: "up" }, w.deps);
  w.liquidity = 0n;
  assert.equal(await w.check(), "gone");
  assert.equal(w.sent.length, 0);
});

test("sold and bought are named from the token that is not the money", () => {
  const p = { token0: WETH, token1: VVV, tickLower: 200, tickUpper: 800 };
  assert.deepEqual([terms(p, "down").side, terms(p, "down").base.symbol], ["SOLD", "VVV"]);
  assert.deepEqual([terms(p, "up").side, terms(p, "up").base.symbol], ["BOUGHT", "VVV"]);
});
