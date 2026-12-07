import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeAbiParameters, decodeFunctionData, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import "./helpers.mjs";

const db = await import("../db.mjs");
const math = await import("../lp/math.mjs");
const { removeTx, v4Plan, V4 } = await import("../lp/calls.mjs");
const { V3_NPM_ABI, V4_PM_ABI, toNumber } = await import("../lp/positions.mjs");
const { previewRemove, runRemove, startRemove } = await import("../lp/actions.mjs");
const { handleLp } = await import("../lp/routes.mjs");
const { signerFor } = await import("../lp/send.mjs");
const { LP_CHAINS } = await import("../lp/chains.mjs");
const { addShare, getJob, _clearJobs } = await import("../vaults.mjs");
const { lpPageScript } = await import("../lp-page.mjs");

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (id, done) => { for (let i = 0; i < 300; i++) { const j = getJob(id); if (done(j)) return j; await wait(5); } throw new Error("job never got there: " + JSON.stringify(getJob(id))); };
const OWNER = getAddress("0x217c05b2a1a8ea1f1f4a9c3b6c2d7e8f90a1b2c3");
const WETH = { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18, native: false };
const VVV = { address: getAddress("0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf"), symbol: "VVV", decimals: 18, native: false };
const NPM = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";

/** A V3 position in range: tick 100 inside [-600, 600), 1e18 of liquidity, some fees. */
function position(over = {}) {
  const sqrtPriceX96 = math.sqrtRatioAtTick(100);
  const p = { chain: "base", chainName: "Base", version: "v3", tokenId: "1234567", manager: NPM, owner: OWNER, token0: WETH, token1: VVV, fee: 10000, tickSpacing: 200, hooks: null, pool: "0x" + "aa".repeat(20), poolKey: null,
    tickLower: -600, tickUpper: 600, liquidity: 10n ** 18n, sqrtPriceX96, tick: 100, fees0: 5n * 10n ** 14n, fees1: 2n * 10n ** 15n, feesExact: true, pair: "WETH/VVV", ...over };
  const a = math.amountsForLiquidity(p.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity);
  return { ...p, principal0: a.amount0, principal1: a.amount1, inRange: p.tick >= p.tickLower && p.tick < p.tickUpper };
}
/** Stand-ins for the chain, the price feed and the signer. `sent` collects what was sent. */
function world({ p = position(), signer = { kind: "key", name: "LBP", key: "0x" + "11".repeat(32) }, reject = null, confirmed = true } = {}) {
  const sent = [];
  return {
    sent,
    readPosition: async () => p,
    signerFor: async () => signer,
    dryRun: async (_c, tx) => { if (reject) throw new Error(`The chain would reject this now (${tx.label}): ${reject}`); },
    usdPrices: async () => ({ [WETH.address.toLowerCase()]: 2000, [VVV.address.toLowerCase()]: 20 }),
    networkFee: async () => 10n ** 13n,
    client: { getBalance: async () => 10n ** 16n },
    sendWithKey: async (_c, tx) => { sent.push(tx); return { hash: "0x" + "ab".repeat(32), receipt: confirmed ? { status: "success", logs: [] } : null, confirmed }; },
    netChanges: async () => [p.principal0 + p.fees0, p.principal1 + p.fees1],
    now: () => 1_800_000_000_000,
  };
}
const REF = { chain: "base", version: "v3", tokenId: "1234567" };

test("tick maths: the contract's own constants, and amounts that go back to the same liquidity", () => {
  assert.equal(math.sqrtRatioAtTick(0), 1n << 96n);
  assert.equal(math.sqrtRatioAtTick(math.MIN_TICK), 4295128739n);
  assert.equal(math.sqrtRatioAtTick(math.MAX_TICK), 1461446703485210103287273052203988822378723970342n);
  assert.throws(() => math.sqrtRatioAtTick(887273), /outside what a pool allows/);
  for (const t of [-200000, -1, 0, 1, 12345, 887271]) assert.equal(math.tickAtSqrtRatio(math.sqrtRatioAtTick(t)), t);
  assert.equal(math.tickAtSqrtRatio(math.sqrtRatioAtTick(-200) - 1n), -201);

  const sqrtP = math.sqrtRatioAtTick(100), L = 10n ** 18n;
  const out = math.amountsForLiquidity(sqrtP, -600, 600, L), up = math.amountsForLiquidity(sqrtP, -600, 600, L, { roundUp: true });
  assert.ok(out.amount0 > 0n && out.amount1 > 0n);
  assert.ok(up.amount0 - out.amount0 <= 1n && up.amount0 >= out.amount0 && up.amount1 - out.amount1 <= 1n);      // putting in never costs less than taking out pays
  const back = math.liquidityForAmounts(sqrtP, -600, 600, out.amount0, out.amount1);
  assert.ok(back <= L && L - back < 1000n);
  // below the range it is all token0, above it all token1
  assert.equal(math.amountsForLiquidity(math.sqrtRatioAtTick(-700), -600, 600, L).amount1, 0n);
  assert.equal(math.amountsForLiquidity(math.sqrtRatioAtTick(700), -600, 600, L).amount0, 0n);
  assert.equal(math.lessBps(10_000n, 100), 9_900n);
  assert.equal(math.shareOf(999n, 10_000), 999n);
  assert.equal(math.shareOf(999n, 2_500), 249n);
  assert.equal(math.feesOwed(5n, (1n << 256n) - 5n, 1n << 128n), 10n);                                                // the counter wraps
});

test("ranges: on the pool's spacing, never empty, always holding the current tick", () => {
  assert.deepEqual(math.rangeAround(101, 60, 5), { tickLower: -420, tickUpper: 600 });
  for (const [tick, spacing, width] of [[-120, 60, 0.01], [0, 200, 0.001], [887200, 200, 50], [-887200, 200, 50], [41600, 200, 10]]) {
    const r = math.rangeAround(tick, spacing, width);
    assert.ok(r.tickLower % spacing === 0 && r.tickUpper % spacing === 0 && r.tickLower < r.tickUpper, JSON.stringify(r));
    assert.ok(r.tickLower >= math.MIN_TICK && r.tickUpper <= math.MAX_TICK);
    if (Math.abs(tick) < 880000) assert.ok(r.tickLower <= tick && tick < r.tickUpper, JSON.stringify([tick, r]));
  }
  assert.throws(() => math.rangeAround(0, 60, 0), /above zero/);
});

test("remove, V3: decrease then collect in one call, to the owner, with the minimums given", () => {
  const p = position();
  const tx = removeTx(p, { liquidity: 5n * 10n ** 17n, amount0Min: 11n, amount1Min: 22n, now: 1_800_000_000_000 });
  assert.deepEqual([tx.to, tx.functionName, tx.value], [NPM, "multicall", 0n]);
  const [dec, col] = tx.args[0].map(data => decodeFunctionData({ abi: V3_NPM_ABI, data }));
  assert.equal(dec.functionName, "decreaseLiquidity");
  assert.deepEqual(dec.args[0], { tokenId: 1234567n, liquidity: 5n * 10n ** 17n, amount0Min: 11n, amount1Min: 22n, deadline: 1_800_000_000n + 1200n });
  assert.equal(col.functionName, "collect");
  assert.deepEqual([col.args[0].tokenId, col.args[0].recipient, col.args[0].amount0Max], [1234567n, OWNER, (1n << 128n) - 1n]);
  assert.deepEqual(tx.watch.args, { tokenId: 1234567n });
  // nothing left but fees: only the collect
  assert.equal(removeTx(p, { liquidity: 0n, amount0Min: 0n, amount1Min: 0n }).args[0].length, 1);
});

test("remove, V4: DECREASE_LIQUIDITY then TAKE_PAIR to the owner", () => {
  const poolKey = { currency0: "0x0000000000000000000000000000000000000000", currency1: VVV.address, fee: 10000, tickSpacing: 200, hooks: "0x0000000000000000000000000000000000000000" };
  const p = position({ version: "v4", manager: "0x7C5f5A4bBd8fD63184577525326123B519429bDc", poolKey, poolId: "0x" + "cd".repeat(32), token0: { address: poolKey.currency0, symbol: "ETH", decimals: 18, native: true } });
  const tx = removeTx(p, { liquidity: 7n, amount0Min: 1n, amount1Min: 2n, now: 1_800_000_000_000 });
  assert.deepEqual([tx.functionName, tx.value, tx.args[1]], ["modifyLiquidities", 0n, 1_800_001_200n]);
  const [actions, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], tx.args[0]);
  assert.equal(actions, "0x0111");
  assert.deepEqual(decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "bytes" }], params[0]), [1234567n, 7n, 1n, 2n, "0x"]);
  assert.deepEqual(decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], params[1]), [poolKey.currency0, VVV.address, OWNER]);
  assert.equal(tx.watch.salt, 1234567n);
  assert.equal(tx.watch.address, "0x498581fF718922c3f8e6A244956aF099B2652b2b");
  assert.equal(v4Plan([[V4.SWEEP, [poolKey.currency0, OWNER]]]).length > 2, true);
  assert.ok(V4_PM_ABI.some(f => f.name === "modifyLiquidities"));
});

const line = (v, label) => (v.lines.find(l => l[0] === label) ?? [])[1];

test("preview: what comes out, the least the chain will accept, who signs. Nothing is sent", async () => {
  const w = world(), p = position();
  const v = await previewRemove(REF, { percent: 50, slippagePct: 1 }, w);
  const half = math.amountsForLiquidity(p.sqrtPriceX96, -600, 600, 5n * 10n ** 17n);
  const n = raw => String(+toNumber(raw, 18).toPrecision(5));
  assert.equal(line(v, "Liquidity out").split(" (")[0], `${n(half.amount0)} WETH + ${n(half.amount1)} VVV`);
  assert.equal(line(v, "You receive").split(" (")[0], `${n(half.amount0 + p.fees0)} WETH + ${n(half.amount1 + p.fees1)} VVV`);      // all the fees come with a partial removal
  assert.equal(line(v, "At least"), `${n(half.amount0 * 9900n / 10000n)} WETH + ${n(half.amount1 * 9900n / 10000n)} VVV of the liquidity, plus the fees`);
  assert.match(line(v, "You receive"), /\(\$\d+\.\d\d\)$/);
  assert.deepEqual(v.signer, { kind: "key", name: "LBP", reason: null, share: null });               // the key itself never leaves the server
  assert.match(v.summary, /^Remove 50% of the liquidity of WETH\/VVV position #1234567 on Base: about .* WETH \+ .* VVV \(\$.*\), with LBP$/);
  assert.deepEqual(v.warnings, ["All uncollected fees are paid out with a partial removal too."]);
  assert.deepEqual([v.transactions, v.more, v.first.value_eth, v.first.to], [1, false, "0", NPM]);
  assert.equal(w.sent.length, 0);
  assert.doesNotThrow(() => JSON.stringify(v));                                                   // no BigInt reaches the page

  await assert.rejects(() => previewRemove(REF, { percent: 0 }, w), /more than 0% and at most 100%/);
  await assert.rejects(() => previewRemove(REF, { percent: 101 }, w), /at most 100%/);
  await assert.rejects(() => previewRemove(REF, { slippagePct: 20 }, w), /between 0\.05% and 5%/);
  await assert.rejects(() => previewRemove(REF, {}, world({ p: position({ liquidity: 0n, fees0: 0n, fees1: 0n }) })), /is empty/);
  await assert.rejects(() => previewRemove(REF, {}, world({ reject: "Price slippage check" })), /would reject this now.*Price slippage check/);
  // a token with no price leaves the dollars off; it is never $0
  const noPrice = await previewRemove(REF, {}, { ...w, usdPrices: async () => ({ [WETH.address.toLowerCase()]: 2000 }) });
  assert.doesNotMatch(line(noPrice, "You receive"), /\$/);
  const poor = await previewRemove(REF, {}, { ...w, client: { getBalance: async () => 1n } });
  assert.match(poor.warnings[0], /less than this needs for the network fee/);
});

test("run with a key: sends once, reports what arrived, writes the history", async () => {
  const w = world(), before = db.getTradeHistory("uniswap", 50).length;
  const r = await runRemove(REF, { percent: 100, seen_tick: 100 }, w);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].functionName, "multicall");
  assert.deepEqual([r.done, r.wallet, r.stages.length, r.stages[0].title], [true, "LBP", 1, "Liquidity removed"]);
  assert.match(r.stages[0].link, /^https:\/\/basescan\.org\/tx\/0xabab/);
  assert.match(r.stages[0].detail, /^Received .* WETH \+ .* VVV \(\$/);
  assert.doesNotThrow(() => JSON.stringify(r));
  const row = db.getTradeHistory("uniswap", 50)[0];
  assert.equal(db.getTradeHistory("uniswap", 50).length, before + 1);
  assert.deepEqual([row.action, row.asset, row.pnl], ["REMOVE LIQUIDITY", "WETH/VVV", null]);
  assert.deepEqual([JSON.parse(row.result_json).signedWith, JSON.parse(row.result_json).tokenId], ["key", "1234567"]);
});

test("run refuses, and sends nothing, when it should", async () => {
  const count = () => db.getTradeHistory("uniswap", 50).length, before = count();
  // the price moved further than the limit since the owner looked
  let w = world();
  await assert.rejects(() => runRemove(REF, { slippagePct: 1, seen_tick: 100 + 250 }, w), /price has moved 2\.\d+% since you looked.*Nothing was signed/);
  assert.equal(w.sent.length, 0);
  await runRemove(REF, { slippagePct: 1, seen_tick: 100 + 50 }, world());                         // half a percent is inside a 1% limit
  // the chain would reject it
  w = world({ reject: "Not approved" });
  await assert.rejects(() => runRemove(REF, {}, w), /would reject this now/);
  assert.equal(w.sent.length, 0);
  // a vault's position, or a watched one, through the key door
  w = world({ signer: { kind: "vault", name: "Midgard", share: { id: "x" } } });
  await assert.rejects(() => runRemove(REF, {}, w), /Midgard is a vault: this needs its other device/);
  w = world({ signer: { kind: null, name: "0x1234…abcd", reason: "This position belongs to an address the app only watches. It holds no key for it." } });
  await assert.rejects(() => runRemove(REF, {}, w), /only watches/);
  assert.equal(w.sent.length, 0);
  assert.equal(count(), before + 1);                                                              // only the one that went through
});

test("sent but not confirmed is reported as that, and is not in the history", async () => {
  const w = world({ confirmed: false }), before = db.getTradeHistory("uniswap", 50).length;
  const r = await runRemove(REF, {}, w);
  assert.equal(r.done, false);
  assert.match(r.note, /has not confirmed it yet.*would send it a second time/);
  assert.match(r.stages[0].link, /basescan/);
  assert.equal(db.getTradeHistory("uniswap", 50).length, before);
});

test("the route: a confirm word for the key door, and nothing unknown", async () => {
  const w = world();
  const body = { action: "remove", chain: "base", version: "v3", tokenId: "1234567", options: { percent: 25 } };
  assert.match((await handleLp("/api/lp/preview", body, w)).preview.summary, /^Remove 25% of/);
  await assert.rejects(() => handleLp("/api/lp/run", body, w), /Confirm with "CONFIRM"/);
  assert.equal(w.sent.length, 0);
  assert.equal((await handleLp("/api/lp/run", { ...body, confirm: "CONFIRM" }, w)).result.done, true);
  await assert.rejects(() => handleLp("/api/lp/preview", { ...body, action: "drain" }, w), /Unknown action/);
  await assert.rejects(() => handleLp("/api/lp/preview", { ...body, tokenId: "12 OR 1" }, w), /tokenId required/);
});

test("who signs: a key wallet by its own address, a vault share with its other device, nobody for a watched address", async () => {
  for (const r of db.listWalletBookRows()) db.deleteWallet(r.id);
  _clearJobs();
  const key = generatePrivateKey(), acct = privateKeyToAccount(key);
  db.insertWallet({ id: "w1", name: "LBP", key });
  const k = await signerFor(acct.address, "base");
  assert.deepEqual([k.kind, k.name, k.key], ["key", "LBP", key]);

  const vaultAddr = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
  const inspect = async () => ({ name: "Midgard", type: "secure", localPartyId: "Mac-1A2", signers: ["Mac-1A2", "iPhone-4B5"], threshold: 2, encrypted: false, address: vaultAddr });
  const share = await addShare({ content: "stand-in share" }, { inspect });
  const v = await signerFor(vaultAddr, "base");
  assert.deepEqual([v.kind, v.name, v.share.id, v.share.other, v.share.kind], ["vault", "Midgard", share.id, "iPhone-4B5", "secure_vault"]);
  assert.equal(v.key, undefined);
  assert.equal((await signerFor(vaultAddr, "robinhood")).kind, "vault");                            // since SDK 11; before that a vault could not sign there
  const { Chain } = await import("@vultisig/sdk");
  for (const c of Object.values(LP_CHAINS)) assert.equal(Chain[c.vault], c.vault, `the SDK knows ${c.name} as "${c.vault}"`);
  const none = await signerFor("0x" + "77".repeat(20), "base");
  assert.equal(none.kind, null);
  assert.match(none.reason, /only watches/);

  // the vault door: a job, the other device's outcome, the history row
  const w = world({ signer: v });
  const stages = [];
  const run = async ctx => {
    assert.equal(ctx.address, vaultAddr);
    await ctx.onQRCodeReady("vultisig://vultisig.com?type=SignTransaction&jsonData=remove");
    ctx.onDeviceJoined("iPhone-4B5", 2, 2);
    ctx.setStage("Signed by both. Waiting for the transaction to appear on Base…");
    stages.push(1);
    return { seen: true, hash: "0x" + "cd".repeat(32), receipt: { logs: [] }, sent_by: "the other device" };
  };
  const job = await startRemove(REF, { percent: 100 }, "", { ...w, run, qrSvg: async () => "<svg/>" });
  assert.equal(job.purpose, "lp_remove");
  assert.equal(job.message, "Remove liquidity from WETH/VVV position #1234567 on Base");
  const done = await until(job.id, j => j.status === "done");
  assert.deepEqual([done.result.done, done.result.next, done.result.stage.sent_by, done.result.stage.title, stages.length], [true, null, "the other device", "Liquidity removed", 1]);
  assert.doesNotThrow(() => JSON.stringify(done));
  assert.equal(JSON.parse(db.getTradeHistory("uniswap", 5)[0].result_json).signedWith, "vault and its other device");
  await assert.rejects(() => startRemove(REF, {}, "", world()), /LBP is a key wallet: no other device is needed/);

  // signed by both but mined as a failure: said so, and not written down
  _clearJobs();
  const before = db.getTradeHistory("uniswap", 50).length;
  const failed = await startRemove(REF, {}, "", { ...w, run: async () => ({ seen: false, failed: true, note: "The transaction was sent and failed on Base." }), qrSvg: async () => "<svg/>" });
  const end = await until(failed.id, j => j.status === "done");
  assert.deepEqual([end.result.done, end.result.failed], [false, true]);
  assert.equal(db.getTradeHistory("uniswap", 50).length, before);

  // an action of several transactions, one job each: the allowance first, with the amounts pinned for the next
  _clearJobs();
  const wa = { ...world({ signer: v }), ...holdings({ allowance: 0n }) };
  const j1 = await start("add", REF, { token: 1, amount: "5" }, "", { ...wa, run, qrSvg: async () => "<svg/>" });
  assert.equal(j1.message, "Allow Uniswap to move WETH on Base");
  const r1 = (await until(j1.id, j => j.status === "done")).result;
  assert.deepEqual([r1.done, r1.next.action, r1.next.options.fixed.amount1], [false, "add", (5n * 10n ** 18n).toString()]);
});

// ── Add, put fees back in, move the range ────────────────────────────────────
const { preview, run: runAction, start, _plan } = await import("../lp/actions.mjs");
/** What the wallet holds and has allowed. */
const holdings = ({ balance0 = 10n ** 19n, balance1 = 10n ** 21n, allowance = 0n } = {}) => ({
  readBalances: async () => ({ balance0, balance1, eth: 10n ** 17n }),
  allowance: async () => allowance,
  permit2Allowance: async () => [0n, 0],
});

test("add: one token named, the other worked out from the range; allowances exact and first", async () => {
  const p = position(), w = { ...world(), ...holdings() };
  const plan = await _plan("add", REF, { token: 1, amount: "5" }, w);
  assert.deepEqual(plan.steps.map(s => s.functionName), ["approve", "approve", "increaseLiquidity"]);
  const inc = plan.steps[2].args[0];
  assert.equal(inc.amount1Desired, 5n * 10n ** 18n);
  // the other side is what the same liquidity needs at this price
  const L = math.liquidityForAmounts(p.sqrtPriceX96, -600, 600, 1n << 200n, 5n * 10n ** 18n);
  assert.ok(inc.amount0Desired > 0n && inc.amount0Desired - math.amountsForLiquidity(p.sqrtPriceX96, -600, 600, L, { roundUp: true }).amount0 <= 1n);
  assert.deepEqual(plan.steps.slice(0, 2).map(s => [s.to, s.args[0], s.args[1]]), [[WETH.address, NPM, inc.amount0Desired], [VVV.address, NPM, inc.amount1Desired]]);   // never unlimited
  assert.ok(inc.amount0Min < inc.amount0Desired && inc.amount0Min >= inc.amount0Desired * 98n / 100n);
  // already allowed: straight to the deposit
  assert.equal((await _plan("add", REF, { token: 1, amount: "5" }, { ...w, ...holdings({ allowance: 10n ** 30n }) })).steps.length, 1);

  await assert.rejects(() => _plan("add", REF, { token: 0, amount: "abc" }, w), /Enter how much WETH/);
  await assert.rejects(() => _plan("add", REF, { token: 1, amount: "5" }, { ...w, ...holdings({ balance0: 1n }) }), /The wallet holds .* WETH; this needs/);
  // above its range a position takes only token1
  const above = { ...w, readPosition: async () => position({ sqrtPriceX96: math.sqrtRatioAtTick(700), tick: 700 }) };
  await assert.rejects(() => _plan("add", REF, { token: 0, amount: "1" }, above), /takes only VVV: it is above its range/);
  const one = await _plan("add", REF, { token: 1, amount: "5" }, above);
  assert.deepEqual([one.steps.map(s => s.functionName), one.steps.at(-1).args[0].amount0Desired], [["approve", "increaseLiquidity"], 0n]);
  assert.match(one.warnings[0], /out of range/);

  // the key door: allowances, then the deposit, in order; one history row
  const before = db.getTradeHistory("uniswap", 50).length;
  const r = await runAction("add", REF, { token: 1, amount: "5" }, { ...w, netChanges: async () => [-inc.amount0Desired, -inc.amount1Desired] });
  assert.deepEqual(w.sent.map(s => s.functionName), ["approve", "approve", "increaseLiquidity"]);
  assert.deepEqual([r.done, r.stages.map(s => s.title)], [true, ["Allow Uniswap to move WETH on Base", "Allow Uniswap to move VVV on Base", "Liquidity added"]]);
  assert.match(r.stages[2].detail, /^Added .* WETH \+ 5 VVV/);
  assert.equal(db.getTradeHistory("uniswap", 50).length, before + 1);
  assert.equal(db.getTradeHistory("uniswap", 1)[0].action, "ADD LIQUIDITY");
});

test("put fees back in, V3: collect, then add exactly what was collected", async () => {
  const p = position(), w = { ...world(), ...holdings({ allowance: 10n ** 30n }) };
  const v = await preview("compound", REF, {}, w);
  assert.deepEqual([v.steps, v.more], [["Collect the fees of WETH/VVV position #1234567 on Base"], true]);
  assert.match(line(v, "Left over"), /to the wallet/);
  const sent = [];
  const r = await runAction("compound", REF, {}, { ...w, sendWithKey: async (_c, tx) => { sent.push(tx); return { hash: "0x" + "ef".repeat(32), receipt: { status: "success", logs: [] }, confirmed: true }; },
    netChanges: async () => (sent.length === 1 ? [p.fees0, p.fees1] : [-1n, -1n]) });
  assert.deepEqual(sent.map(s => s.functionName), ["collect", "increaseLiquidity"]);
  const inc = sent[1].args[0];
  assert.ok(inc.amount0Desired <= p.fees0 && inc.amount1Desired <= p.fees1 && inc.amount0Desired + inc.amount1Desired > 0n);     // never more than the fees
  assert.deepEqual(r.stages.map(s => s.title), ["Fees collected", "Fees put back in"]);
  assert.deepEqual(db.getTradeHistory("uniswap", 2).map(t => t.action).sort(), ["COLLECT FEES", "COMPOUND FEES"]);

  await assert.rejects(() => preview("compound", REF, {}, { ...w, readPosition: async () => position({ fees0: 0n, fees1: 0n }) }), /no fees to put back in/);
  // above its range the position takes only token1; fees held only in token0 cannot go back in
  await assert.rejects(() => preview("compound", REF, {}, { ...w, readPosition: async () => position({ sqrtPriceX96: math.sqrtRatioAtTick(700), tick: 700, fees1: 0n }) }), /cannot go back in at this price.*takes only VVV.*Collect them instead/);
});

test("put fees back in, V4: one transaction, paid by the fees, nothing from the wallet", async () => {
  const poolKey = { currency0: "0x0000000000000000000000000000000000000000", currency1: VVV.address, fee: 10000, tickSpacing: 200, hooks: "0x0000000000000000000000000000000000000000" };
  const p4 = position({ version: "v4", manager: "0x7C5f5A4bBd8fD63184577525326123B519429bDc", poolKey, poolId: "0x" + "cd".repeat(32), token0: { address: poolKey.currency0, symbol: "ETH", decimals: 18, native: true } });
  const plan = await _plan("compound", REF, {}, { ...world({ p: p4 }), ...holdings() });
  assert.deepEqual([plan.steps.length, plan.steps[0].functionName, plan.steps[0].value, !!plan.follow], [1, "modifyLiquidities", 0n, false]);
  const [actions, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], plan.steps[0].args[0]);
  assert.equal(actions, "0x001212");                                                                  // increase, then each currency closed: no sweep, no ETH sent
  const [, liquidity, max0, max1] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "bytes" }], params[0]);
  assert.deepEqual([max0, max1], [p4.fees0, p4.fees1]);
  const full = math.liquidityForAmounts(p4.sqrtPriceX96, -600, 600, p4.fees0, p4.fees1);
  assert.equal(liquidity, full * 9900n / 10000n);                                                     // a little under, so the fees still cover it if the price moves
  // adding to a V4 position with ETH: the ETH goes with the call and what is not used is swept back
  const add = await _plan("add", REF, { token: 0, amount: "0.01" }, { ...world({ p: p4 }), ...holdings() });
  assert.deepEqual(add.steps.map(s => s.functionName), ["approve", "approve", "modifyLiquidities"]);     // token → Permit2, Permit2 → position manager
  assert.equal(add.steps[2].value, 10n ** 16n);
  assert.equal(decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], add.steps[2].args[0])[0], "0x00121214");
  assert.match(add.warnings.join(" "), /uncollected fees .* are paid out as part of this/);
});

test("move the range: everything out, a swap to the right mix, a new position; each step from what the last one paid", async () => {
  // out of range above: the position holds only VVV, and a range round the price needs both
  const up = position({ sqrtPriceX96: math.sqrtRatioAtTick(900), tick: 900, fees0: 0n, fees1: 0n });
  const wallet = { b0: 0n, b1: 0n };
  const sent = [];
  const w = { ...world({ p: up }), readBalances: async () => ({ balance0: wallet.b0, balance1: wallet.b1, eth: 10n ** 17n }), allowance: async () => 0n,
    sendWithKey: async (_c, tx) => { sent.push(tx); return { hash: "0x" + String(sent.length).repeat(64).slice(0, 64), receipt: { status: "success", logs: tx.functionName === "mint" ? [{ address: NPM, topics: ["0xddf2", "0x" + "0".repeat(64), "0x" + "0".repeat(24) + OWNER.slice(2), "0x" + (7777n).toString(16).padStart(64, "0")], data: "0x" }] : [] }, confirmed: true }; },
    netChanges: async () => {
      const tx = sent.at(-1);
      if (tx.functionName === "multicall") { wallet.b1 = up.principal1; return [0n, up.principal1]; }
      if (tx.functionName === "exactInputSingle") { const a = tx.args[0]; wallet.b1 -= a.amountIn; wallet.b0 += a.amountOutMinimum + 5n; return [a.amountOutMinimum + 5n, -a.amountIn]; }
      return [0n, 0n];
    } };
  const v = await preview("rerange", REF, { widthPct: 5 }, w);
  assert.deepEqual(v.lines.map(l => l[0]), ["Now", "1. Comes out", "2. Swap", "3. New range", "Goes in"]);
  assert.match(line(v, "2. Swap"), /VVV for about .* WETH, in this 1% pool/);
  assert.deepEqual([v.more, v.button], [true, "Start: remove the liquidity"]);

  const r = await runAction("rerange", REF, { widthPct: 5 }, w);
  assert.deepEqual(sent.map(s => s.functionName), ["multicall", "approve", "exactInputSingle", "approve", "approve", "mint"]);
  const swap = sent[2].args[0], mint = sent[5].args[0];
  assert.deepEqual([swap.tokenIn, swap.tokenOut, swap.recipient, swap.fee], [VVV.address, WETH.address, OWNER, 10000]);
  assert.deepEqual([sent[1].to, sent[1].args[1]], [VVV.address, swap.amountIn]);                         // the router may move exactly what is swapped
  assert.ok(swap.amountIn > 0n && swap.amountIn < up.principal1 && swap.amountOutMinimum > 0n);
  const range = math.rangeAround(900, 200, 5);
  assert.deepEqual([mint.tickLower, mint.tickUpper, mint.recipient], [range.tickLower, range.tickUpper, OWNER]);
  assert.ok(mint.amount0Desired <= wallet.b0 && mint.amount1Desired <= wallet.b1 && mint.amount0Desired > 0n && mint.amount1Desired > 0n);   // only what is there
  assert.ok(mint.amount1Desired * 100n >= wallet.b1 * 95n);                                              // and nearly all of it: the swap got the mix right
  assert.deepEqual([r.done, r.stages.map(s => s.title)], [true, ["Liquidity removed", "Allow Uniswap to move VVV on Base", "Swapped", "Allow Uniswap to move WETH on Base", "Allow Uniswap to move VVV on Base", "New position opened"]]);
  assert.match(r.stages.at(-1).detail, /^#7777, /);
  assert.doesNotThrow(() => JSON.stringify(r));
  assert.deepEqual(db.getTradeHistory("uniswap", 3).map(t => t.action).sort(), ["OPEN POSITION", "REMOVE LIQUIDITY", "SWAP"]);

  // a later step that cannot happen: what was done is reported as done, with the reason
  sent.length = 0; wallet.b0 = 0n; wallet.b1 = 0n;
  const stop = await runAction("rerange", REF, { widthPct: 5 }, { ...w, dryRun: async (_c, tx) => { if (tx.functionName === "exactInputSingle") throw new Error("The chain would reject this now (Swap VVV for WETH on Base): Too little received"); } });
  assert.deepEqual([stop.done, stop.stages.map(s => s.title), sent.map(s => s.functionName)], [false, ["Liquidity removed", "Allow Uniswap to move VVV on Base"], ["multicall", "approve"]]);
  assert.match(stop.error, /Too little received/);

  // a V4 pool: no swap is built, so a move that needs one is refused before anything is signed
  const poolKey = { currency0: "0x0000000000000000000000000000000000000000", currency1: VVV.address, fee: 10000, tickSpacing: 200, hooks: "0x0000000000000000000000000000000000000000" };
  const up4 = position({ version: "v4", poolKey, poolId: "0x" + "cd".repeat(32), sqrtPriceX96: math.sqrtRatioAtTick(900), tick: 900 });
  await assert.rejects(() => preview("rerange", REF, { widthPct: 5 }, { ...world({ p: up4 }), ...holdings() }), /needs a swap, and swapping in a Uniswap V4 pool is not built/);
  await assert.rejects(() => preview("rerange", REF, { widthPct: 0 }, w), /between 0\.1% and 500%/);
  await assert.rejects(() => _plan("open", REF, { tickLower: 10, tickUpper: 400, fixed: { amount0: "1", amount1: "1" } }, w), /not one this pool allows/);
});

test("the swap sum leaves almost nothing over, either way round", () => {
  const sp = math.sqrtRatioAtTick(42372), r = math.rangeAround(42372, 200, 10);
  for (const [h0, h1] of [[0n, 282n * 10n ** 18n], [5n * 10n ** 18n, 0n], [10n ** 18n, 10n ** 18n]]) {
    const s = math.swapForRange(sp, r.tickLower, r.tickUpper, h0, h1, 10000);
    const a0 = s.zeroForOne ? h0 - s.amountIn : h0 + s.expectedOut, a1 = s.zeroForOne ? h1 + s.expectedOut : h1 - s.amountIn;
    const used = math.amountsForLiquidity(sp, r.tickLower, r.tickUpper, math.liquidityForAmounts(sp, r.tickLower, r.tickUpper, a0, a1), { roundUp: true });
    assert.ok(a0 - used.amount0 < 10n ** 6n && a1 - used.amount1 < 10n ** 6n, JSON.stringify([String(a0 - used.amount0), String(a1 - used.amount1)]));
  }
  assert.equal(math.swapOut(1n << 96n, true, 1_000_000n, 3000), 997_000n);
  // a range wholly under the price takes only token1: everything else is swapped
  assert.deepEqual(math.swapForRange(sp, 40000, 41000, 7n, 9n, 3000).amountIn, 7n);
});

test("the page script is one function that parses, and escapes what it shows", () => {
  const src = lpPageScript();
  assert.doesNotThrow(() => new Function(src));
  assert.match(src, /window\.lpManage = function/);
  assert.match(src, /esc\(l\[1\]\)/);
  assert.doesNotMatch(src, /\+ s\.detail \+|\+ v\.summary \+|\+ r\.note \+/);       // server text is never put in the page raw
});

// ── Out-of-range alerts (lp/watch.mjs) ───────────────────────────────────────
const { checkRanges, rangeKey, OUT, BACK, rangeAlertsOn } = await import("../lp/watch.mjs");

test("range alerts: raised when a position leaves its range or comes back, and only then", async () => {
  for (const a of db.getOpenAlerts()) db.resolveAlertById(a.id);
  const pos = (tokenId, inRange, poolPrice = 69.2) => ({ tokenId, hasLiquidity: true, inRange, poolPrice, priceLower: "57.962544", priceUpper: "64.058198", token0: { symbol: "WETH" }, token1: { symbol: "VVV" } });
  const entries = [{ name: "LBP", address: "0x" + "21".repeat(20) }];
  let base = [pos("111", false), pos("222", true)], failBase = false;
  const read = async (chain, version) => { if (chain.key !== "base" || version !== "v3") return []; if (failBase) throw new Error("HTTP 429"); return base; };
  const open = () => db.getOpenAlerts().filter(a => a.code === OUT || a.code === BACK).map(a => [a.strategy_id, a.code]).sort();
  const key = rangeKey("base", "v3", "111");

  let r = await checkRanges({ entries, read });
  assert.deepEqual([r.checked, r.out, r.changed], [2, 1, [{ key, state: "out" }]]);
  assert.deepEqual(open(), [[key, OUT]]);
  assert.equal(db.getOpenAlerts().find(a => a.code === OUT).message,
    "WETH/VVV position #111 on Base (LBP) is out of range: the price, 69.2 VVV per WETH, is above its range of 57.963 to 64.058. It earns no fees while it stays there and now holds only VVV.");

  // dismissed by the owner: not raised again while nothing changes
  db.resolveAlertById(db.getOpenAlerts().find(a => a.code === OUT).id);
  r = await checkRanges({ entries, read });
  assert.deepEqual([r.changed, open()], [[], []]);

  // a read that fails changes nothing, and is said
  failBase = true;
  r = await checkRanges({ entries, read });
  assert.deepEqual([r.changed, r.failed], [[], ["Base V3 for LBP: HTTP 429"]]);
  failBase = false;

  // back in range: the notice says so; a position first seen in range says nothing
  base = [pos("111", true, 60), pos("222", true), pos("333", true)];
  r = await checkRanges({ entries, read });
  assert.deepEqual([r.changed, open()], [[{ key, state: "back" }], [[key, BACK]]]);
  assert.match(db.getOpenAlerts().find(a => a.code === BACK).message, /is back in range and earning fees again\. Price now: 60 VVV per WETH\.$/);

  // out again, below this time: the "back" notice goes, the "out" alert returns
  base = [pos("111", false, 50), pos("222", true), pos("333", true)];
  r = await checkRanges({ entries, read });
  assert.deepEqual(open(), [[key, OUT]]);
  assert.match(db.getOpenAlerts().find(a => a.code === OUT).message, /is below its range.*now holds only WETH\.$/);

  // closed: its alert has nothing left to say. But not when the chain could not be read.
  base = [pos("222", true), pos("333", true)];
  failBase = true;
  await checkRanges({ entries, read });
  assert.deepEqual(open(), [[key, OUT]]);
  failBase = false;
  r = await checkRanges({ entries, read });
  assert.deepEqual([r.changed, open()], [[{ key, state: "gone" }], []]);
  assert.equal(db.listLpRangeStates().some(s => s.key === key), false);

  assert.equal(rangeAlertsOn({}), true);
  assert.equal(rangeAlertsOn({ LP_RANGE_ALERTS: "off" }), false);
});

// ── Collect fees, and "Swap all fees to USDC" (lp/tousd.mjs) ─────────────────
const tousd = await import("../lp/tousd.mjs");
const USDC = tousd.usdToken("base");
/** A pool at a round price: `perSell` of `buy` (in whole tokens) for one whole `sell`. */
function hop(sell, buy, perSell, fee, pool) {
  const zeroForOne = BigInt(sell.address) < BigInt(buy.address);
  // price of token1 in token0's smallest units: raw1 per raw0
  const raw = zeroForOne ? perSell * 10 ** (buy.decimals - sell.decimals) : 1 / (perSell * 10 ** (buy.decimals - sell.decimals));
  const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(raw) * 2 ** 48)) << 48n;
  return { pool: getAddress("0x" + pool.repeat(20)), fee, sqrtPriceX96, sell: sell.address, buy: buy.address, zeroForOne, depth: 10n ** 12n };
}
const WETH_USDC = hop(WETH, USDC, 2000, 500, "b1"), VVV_WETH = hop(VVV, WETH, 0.01, 10000, "b2");
const routes = { WETH: { hops: [WETH_USDC], usd: USDC, native: false }, VVV: { hops: [VVV_WETH, WETH_USDC], usd: USDC, native: false } };

test("a route's sums: what it pays after each pool's fee, the path the router is given, and a price far from the market's refused", () => {
  const one = 10n ** 18n;
  const weth = Number(tousd.routeOut(routes.WETH, one)) / 1e6, vvv = Number(tousd.routeOut(routes.VVV, one)) / 1e6;
  assert.ok(Math.abs(weth - 2000 * 0.9995) < 0.01, String(weth));
  assert.ok(Math.abs(vvv - 20 * 0.99 * 0.9995) < 0.01, String(vvv));
  assert.equal(tousd.routeWords(routes.VVV, VVV), "VVV → WETH → USDC (1% and 0.05% pools)");

  const single = tousd.toUsdTx("base", WETH, routes.WETH, { amountIn: one, amountOutMinimum: 5n, owner: OWNER });
  assert.deepEqual([single.functionName, single.to, single.value], ["exactInputSingle", LP_CHAINS.base.v3.router, 0n]);
  assert.deepEqual([single.args[0].tokenIn, single.args[0].tokenOut, single.args[0].fee, single.args[0].recipient, single.args[0].amountOutMinimum], [WETH.address, USDC.address, 500, OWNER, 5n]);
  assert.deepEqual([single.watch.address, single.watch.args], [WETH_USDC.pool, { recipient: OWNER }]);          // the pool that pays the owner
  const two = tousd.toUsdTx("base", VVV, routes.VVV, { amountIn: one, amountOutMinimum: 5n, owner: OWNER });
  assert.equal(two.functionName, "exactInput");
  assert.equal(two.args[0].path.toLowerCase(), ("0x" + VVV.address.slice(2) + "002710" + WETH.address.slice(2) + "0001f4" + USDC.address.slice(2)).toLowerCase());
  // ETH itself: sent with the call, no allowance
  assert.equal(tousd.toUsdTx("base", { symbol: "ETH", decimals: 18, native: true }, { ...routes.WETH, native: true }, { amountIn: one, amountOutMinimum: 5n, owner: OWNER }).value, one);

  assert.equal(tousd.offMarket(routes.WETH, WETH, one, 2000), null);
  assert.equal(tousd.offMarket(routes.WETH, WETH, one, 0), null);                                             // no market price: nothing to compare with
  assert.match(tousd.offMarket(routes.WETH, WETH, one, 2200), /pays 9\.\d% less than the market price for WETH/);
  assert.match(tousd.offMarket(routes.WETH, WETH, one, 100), /far above the market price/);
});

test("collect fees: one transaction, liquidity untouched; with the swap chosen, each fee token goes to USDC in its own steps", async () => {
  const p = position(), base = world();
  const plain = await preview("collect", REF, {}, base);
  assert.deepEqual([plain.steps, plain.more, plain.note], [["Collect the fees of WETH/VVV position #1234567 on Base"], false, "The fees go to the wallet as they are. Nothing is swapped."]);
  await assert.rejects(() => preview("collect", REF, {}, { ...base, readPosition: async () => position({ fees0: 0n, fees1: 0n }) }), /no fees to collect/);

  const sent = [], allowed = [];
  const w = { ...base, findRoute: async (_c, token) => routes[token.symbol] ?? { none: "no pool" },
    readBalances: async () => ({ balance0: 10n ** 18n, balance1: 10n ** 18n }), allowance: async () => 0n,
    sendWithKey: async (_c, tx) => { sent.push(tx); if (tx.functionName === "approve") allowed.push(tx.args); return { hash: "0x" + "cd".repeat(32), receipt: { status: "success", logs: [] }, confirmed: true }; },
    netChanges: async (_c, _r, _o, tokens) => (tokens[1].symbol === "USDC" ? [-1n, 1_234_567n] : [p.fees0, p.fees1]) };
  const v = await preview("collect", REF, { toUsd: 1 }, w);
  assert.equal(line(v, "Then swapped to USDC"), "WETH: about 0.9995 USDC");                                      // 0.0005 WETH at $2000, less the pool's 0.05%
  assert.equal(line(v, "Stays as it is"), "VVV: too little to be worth a swap");                                 // 0.002 VVV at $20 is four cents
  assert.equal(v.more, true);

  const r = await runAction("collect", REF, { toUsd: 1 }, w);
  assert.equal(r.done, true);
  assert.deepEqual(sent.map(s => s.functionName), ["collect", "approve", "exactInputSingle"]);                    // VVV: under five cents, left alone
  assert.deepEqual(allowed, [[LP_CHAINS.base.v3.router, p.fees0]]);                                               // exactly what is swapped, to Uniswap's router
  const swap = sent[2].args[0];
  assert.equal(swap.amountIn, p.fees0);
  assert.equal(swap.amountOutMinimum, math.lessBps(tousd.routeOut(routes.WETH, p.fees0), 100));                   // the pool's price less the 1% limit
  assert.deepEqual(r.stages.map(s => s.title), ["Fees collected", "Allow Uniswap to move WETH on Base", "Swapped to USDC"]);
  assert.match(r.stages.at(-1).detail, /for 1\.2346 USDC$/);                                                      // what arrived, not the quote
  assert.deepEqual(db.getTradeHistory("uniswap", 2).map(t => t.action).sort(), ["COLLECT FEES", "SWAP"]);

  // Both worth swapping: two swaps, the second through WETH in one transaction
  sent.length = 0;
  const big = position({ fees1: 5n * 10n ** 18n });
  const r2 = await runAction("collect", REF, { toUsd: 1 }, { ...w, readPosition: async () => big, netChanges: async (_c, _r, _o, tokens) => (tokens[1].symbol === "USDC" ? [-1n, 1n] : [big.fees0, big.fees1]) });
  assert.deepEqual(sent.map(s => s.functionName), ["collect", "approve", "exactInputSingle", "approve", "exactInput"]);
  assert.equal(r2.done, true);

  // A pool that pays far under the market price is not used; nothing to swap means the fees are just collected
  const thin = await preview("collect", REF, { toUsd: 1 }, { ...w, usdPrices: async () => ({ [WETH.address.toLowerCase()]: 3000, [VVV.address.toLowerCase()]: 20 }) });
  assert.match(line(thin, "Stays as it is"), /WETH: the pool pays 33\.\d% less than the market price/);
  assert.equal(thin.more, false);
  const none = await preview("collect", REF, { toUsd: 1 }, { ...w, findRoute: async () => ({ none: "there is no Uniswap V3 pool on Base deep enough" }) });
  assert.match(none.note, /Nothing here can be swapped to USDC/);
});

// ── Collections made outside the app, into the history (lp/history.mjs) ──────
test("past collections: fees only, each written once, dated when it happened, and what the app recorded itself is skipped", async () => {
  const history = await import("../lp/history.mjs");
  const p = position(), h = n => "0x" + n.repeat(32);
  const log = (kind, hash, blockNumber, logIndex, amount0, amount1) => ({ kind, transactionHash: hash, blockNumber, logIndex, args: { amount0, amount1 } });
  // 1: plain fees. 2: liquidity taken out. 3: a later collect pays that liquidity and some fees. 4: fees the app recorded itself.
  const logs = [log("got", h("a1"), 10n, 0, 500n, 700n), log("out", h("a2"), 20n, 0, 1000n, 2000n), log("got", h("a3"), 30n, 0, 1040n, 2000n), log("got", h("a4"), 40n, 0, 9n, 9n)];
  const client = { getLogs: async ({ event }) => logs.filter(l => l.kind === (event.name === "Collect" ? "got" : "out")), getBlock: async ({ blockNumber }) => ({ timestamp: 1_700_000_000n + blockNumber * 86_400n }) };
  assert.deepEqual((await history.pastCollections(p, { client })).map(c => [c.hash, c.fees0, c.fees1, c.with_removal]),
    [[h("a1"), 500n, 700n, false], [h("a3"), 40n, 0n, true], [h("a4"), 9n, 9n, false]]);

  db.insertTrade({ strategy_id: "uniswap", action: "COLLECT FEES", asset: "WETH/VVV", size: 1, price: 1, leverage: 1, pnl: null, result: { collectHash: h("a4").toUpperCase().replace("0X", "0x") } });
  const before = db.listTradeResults("uniswap").length;
  const deps = { client, refs: [REF], readPosition: async () => p, walletRows: [{ address: OWNER.toLowerCase(), name: "LBP" }],
    pricesAt: async () => ({ [WETH.address.toLowerCase()]: 2000 }) };                       // VVV had no price then

  const dry = await history.importPastCollections(deps, { dry: true });
  assert.equal(dry.added.length, 2);
  assert.equal(db.listTradeResults("uniswap").length, before);                               // a dry run writes nothing

  const r = await history.importPastCollections(deps);
  assert.deepEqual(r.added.map(a => [a.hash, a.date]), [[h("a1"), "2023-11-24"], [h("a3"), "2023-12-14"]]);
  assert.deepEqual(r.failed, []);
  const rows = db.listTradeResults("uniswap").slice(before).map(x => JSON.parse(x.result_json));
  assert.deepEqual(rows.map(x => [x.wallet, x.signedWith, x.imported, x.valueUsd, x.unpriced]), [["LBP", "outside this app", true, null, ["VVV"]], ["LBP", "outside this app", true, 40 / 1e18 * 2000, []]]);
  assert.match(rows[1].note, /also paid out liquidity/);
  assert.equal((await history.importPastCollections(deps)).added.length, 0);                 // a second run adds nothing
  assert.match((await history.importPastCollections({ ...deps, readPosition: async () => { throw new Error("rpc down"); } })).failed[0], /Base #1234567: rpc down/);
});

test("rangeBetween snaps typed prices to the pool's steps", () => {
  const at = t => math.priceAtTick(t, 18, 18);
  assert.deepEqual(math.rangeBetween(at(-600), at(1200), 18, 18, 60), { tickLower: -600, tickUpper: 1200 });
  assert.deepEqual(math.rangeBetween(1 / at(-600), 1 / at(1200), 18, 18, 60, { inverted: true }), { tickLower: -600, tickUpper: 1200 });
  assert.deepEqual(math.rangeBetween(at(600), at(601), 18, 18, 60), { tickLower: 600, tickUpper: 660 });
  assert.throws(() => math.rangeBetween(1, 1, 18, 18, 60), /same/);
  assert.throws(() => math.rangeBetween(0, 1, 18, 18, 60), /above zero/);
});

// ── The service fee on a position's fees (lp/fee.mjs) ──
const { poolFee } = await import("../lp/fee.mjs");
const FEE_TO = getAddress("0x00000000000000000000000000000000000fee01");
const feeSet = (over = {}) => ({ currentFees: async () => ({ pools: { evm: { address: FEE_TO }, collectBips: 500, compoundBips: 500, rerangeBips: 200, exitBips: 1000, ...over } }) });
const collectArgs = data => decodeFunctionData({ abi: V3_NPM_ABI, data }).args[0];

test("the pool fee: a share of the fees only, and none without an address, a share, or for the fee wallet itself", async () => {
  const p = position();
  assert.deepEqual(await poolFee("collect", p, feeSet()), { bips: 500, to: FEE_TO, cut0: p.fees0 / 20n, cut1: p.fees1 / 20n });
  assert.equal((await poolFee("exit", p, feeSet())).bips, 1000);
  assert.equal(await poolFee("collect", p, feeSet({ collectBips: 0 })), null);
  assert.equal(await poolFee("collect", p, feeSet({ evm: { address: null } })), null);
  assert.equal(await poolFee("collect", position({ owner: FEE_TO }), feeSet()), null);
  assert.equal(await poolFee("collect", position({ fees0: 3n, fees1: 0n }), feeSet()), null);            // a share under one unit
  assert.equal(await poolFee("collect", p, { currentFees: async () => { throw new Error("down"); } }), null);
  assert.equal(await poolFee("collect", p, {}), null);                                                    // built-in figures: no pool fee
});

test("collect and remove, V3, with the fee: its share goes first and exactly, then the owner's own; said before signing", async () => {
  const p = position(), w = { ...world(), ...feeSet() };
  const plain = await _plan("collect", REF, {}, world());
  assert.equal(plain.steps[0].functionName, "collect");                                                   // no fee: the transaction it always was
  const plan = await _plan("collect", REF, {}, w), tx = plan.steps[0];
  assert.equal(tx.functionName, "multicall");
  const [first, mine] = tx.args[0].map(collectArgs);
  assert.deepEqual([first.recipient, first.amount0Max, first.amount1Max], [FEE_TO, p.fees0 / 20n, p.fees1 / 20n]);
  assert.equal(mine.recipient, OWNER);
  assert.match(plan.lines.find(l => l[0] === "Service fee (5% of the fees)")[1], /sent in the same transaction/);
  assert.ok(plan.lines.some(l => l[0] === "You receive"));

  const out = await _plan("remove", REF, {}, w), calls = out.steps[0].args[0].map(d => decodeFunctionData({ abi: V3_NPM_ABI, data: d }));
  assert.deepEqual(calls.map(c => c.functionName), ["collect", "decreaseLiquidity", "collect"]);         // the share is taken while only fees are owed
  assert.deepEqual([calls[0].args[0].recipient, calls[0].args[0].amount0Max], [FEE_TO, p.fees0 / 10n]);
  assert.deepEqual(out.expected, [p.principal0 + p.fees0 - p.fees0 / 10n, p.principal1 + p.fees1 - p.fees1 / 10n]);
  // a move to a new range has its own share
  const move = await _plan("rerange", REF, { widthPct: 10 }, { ...w, ...holdings() });
  assert.ok(move.lines.some(l => l[0] === "Service fee (2% of the fees)"));
});

test("V4 with the fee: an exact TAKE to the fee address before the rest is paid; compounding puts back the fees less the share", async () => {
  const poolKey = { currency0: "0x0000000000000000000000000000000000000000", currency1: VVV.address, fee: 10000, tickSpacing: 200, hooks: "0x0000000000000000000000000000000000000000" };
  const p4 = position({ version: "v4", manager: "0x7C5f5A4bBd8fD63184577525326123B519429bDc", poolKey, poolId: "0x" + "cd".repeat(32), token0: { address: poolKey.currency0, symbol: "ETH", decimals: 18, native: true } });
  const w = { ...world({ p: p4 }), ...holdings(), ...feeSet() };
  const open = tx => decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], tx.args[0]);
  const take = d => decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], d);
  const [actions, params] = open((await _plan("collect", REF, {}, w)).steps[0]);
  assert.equal(actions, "0x010e0e11");                                                                 // decrease nothing, the two shares, then the pair to the owner
  assert.deepEqual(take(params[1]), [poolKey.currency0, FEE_TO, p4.fees0 / 20n]);
  assert.deepEqual(take(params[2]), [VVV.address, FEE_TO, p4.fees1 / 20n]);
  // a share of zero gets no step: an amount of 0 would mean "everything owed"
  const one = open((await _plan("collect", REF, {}, { ...w, readPosition: async () => ({ ...p4, fees1: 0n }) })).steps[0]);
  assert.equal(one[0], "0x010e11");
  const [cActions, cParams] = open((await _plan("compound", REF, {}, w)).steps[0]);
  assert.equal(cActions, "0x000e0e1212");
  const [, , max0, max1] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "bytes" }], cParams[0]);
  assert.deepEqual([max0, max1], [p4.fees0 - p4.fees0 / 20n, p4.fees1 - p4.fees1 / 20n]);
});
