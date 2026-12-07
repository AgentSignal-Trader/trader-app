import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import "./helpers.mjs";

const db = await import("../db.mjs");
const math = await import("../lp/math.mjs");
const { addPool, listPools, removePool, identifyPool, signingWallets } = await import("../lp/pools.mjs");
const { preview, run, _plan } = await import("../lp/actions.mjs");
const { handleLp, handlePools } = await import("../lp/routes.mjs");
const { lpPageScript } = await import("../lp-page.mjs");

const POOL = getAddress("0x01784ef301d79e4b2df3a21ad9a536d4cf09a5ce");
const OWNER = getAddress("0x217c05b2a1a8ea1f1f4a9c3b6c2d7e8f90a1b2c3");
const NPM = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
const WETH = { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18, native: false };
const VVV = { address: getAddress("0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf"), symbol: "VVV", decimals: 18, native: false };
const info = { chain: "base", chainName: "Base", address: POOL, token0: WETH, token1: VVV, fee: 10000, tickSpacing: 200, sqrtPriceX96: math.sqrtRatioAtTick(900), tick: 900 };
/** The chain: the pool is on Base only. */
const readPoolInfo = async (chain, address) => {
  if (chain !== "base" || getAddress(address) !== POOL) throw new Error(`${address.slice(0, 6)}… is not a Uniswap V3 pool on ${chain}.`);
  return info;
};

test("add a pool: found on its chain, listed with its price, taken off again", async () => {
  await assert.rejects(() => identifyPool("not an address", {}, { readPoolInfo }), /Paste a Uniswap V3 pool's contract address .* or a V4 pool ID/);
  // a V4 pool ID is only looked for where the app handles V4 (not Arbitrum), and says why it may not be found
  const asked = [];
  await assert.rejects(() => identifyPool("0x" + "ab".repeat(32), {}, { readPoolInfo: async chain => { asked.push(chain); throw new Error("not found"); } }), /is not a Uniswap V4 pool the app can find on Base, Ethereum, Robinhood Chain.*nobody has opened a position in/);
  assert.deepEqual(asked.sort(), ["base", "ethereum", "robinhood"]);
  await assert.rejects(() => identifyPool("0x" + "12".repeat(20), {}, { readPoolInfo }), /is not a Uniswap V3 pool on Base, Ethereum, Arbitrum, Robinhood Chain\. For a Uniswap V4 pool, paste its pool ID/);
  // an address that answers like a pool but that the factory did not make: that reason wins
  const fake = async chain => { throw new Error(chain === "ethereum" ? "0x1212…1212 answers like a pool but Uniswap's factory on Ethereum did not create it. It was not added." : "not a pool"); };
  await assert.rejects(() => identifyPool("0x" + "12".repeat(20), {}, { readPoolInfo: fake }), /factory on Ethereum did not create it/);

  const added = await addPool(POOL.toLowerCase(), {}, { readPoolInfo });
  assert.deepEqual([added.chain, added.pair, added.fee_pct, added.address, added.id], ["base", "WETH/VVV", 1, POOL, "base:" + POOL.toLowerCase()]);
  await addPool(POOL, {}, { readPoolInfo });                                                       // twice is still one
  assert.equal(db.listLpPools().length, 1);

  const walletBook = [
    { source: "wallets", address: OWNER.toLowerCase(), name: "LBP", kind: "eoa", signs_with: "key" },
    { source: "wallets", address: "0x" + "8d".repeat(20), name: "Midgard", kind: "secure_vault", is_vault: true, signs_with: "phone" },
    { source: "wallets", address: "0x" + "77".repeat(20), name: "Watched", kind: "address", signs_with: null },
    { source: "wallets", address: "0x" + "55".repeat(20), name: "Agent", kind: "hl_agent", signs_with: "key" },
    { source: "vault", address: "0x" + "99".repeat(20), name: "Vultisig vault", signs_with: "password" },
  ];
  assert.deepEqual((await signingWallets({ walletBook })).map(w => [w.name, w.vault]), [["LBP", false], ["Midgard", true]]);   // only wallets that can sign a position
  const listed = await listPools({ readPoolInfo, walletBook });
  assert.deepEqual([listed.pools.length, listed.pools[0].price_unit, listed.pools[0].wallets.length], [1, "VVV per WETH", 2]);
  assert.ok(Number(listed.pools[0].price) > 1);
  // a pool whose price cannot be read is still listed
  assert.equal((await listPools({ readPoolInfo: async () => { throw new Error("HTTP 429"); }, walletBook })).pools[0].price, null);
  assert.equal((await handlePools("/api/lp/pools", "GET", {}, { readPoolInfo, walletBook })).pools.length, 1);

  assert.deepEqual(await removePool(added.id), { removed: added.id });
  await assert.rejects(() => removePool(added.id), /not in the list/);
});

/** The pool as a position that does not exist yet, for LBP. */
const blank = { chain: "base", chainName: "Base", version: "v3", tokenId: null, manager: NPM, owner: OWNER, token0: WETH, token1: VVV, fee: 10000, tickSpacing: 200, hooks: null, pool: POOL, poolKey: null,
  tickLower: 0, tickUpper: 0, liquidity: 0n, sqrtPriceX96: info.sqrtPriceX96, tick: 900, fees0: 0n, fees1: 0n, feesExact: true, principal0: 0n, principal1: 0n, inRange: false, pair: "WETH/VVV" };
const REF = { chain: "base", version: "v3", pool: POOL, wallet: OWNER };

function world(wallet) {
  const sent = [];
  return {
    sent,
    readPosition: async ref => { assert.equal(ref.pool, POOL); return blank; },
    signerFor: async () => ({ kind: "key", name: "LBP", key: "0x" + "11".repeat(32) }),
    dryRun: async () => {}, usdPrices: async () => ({ [WETH.address.toLowerCase()]: 2000, [VVV.address.toLowerCase()]: 20 }), networkFee: async () => 10n ** 13n,
    client: { getBalance: async () => 10n ** 16n }, now: () => 1_800_000_000_000,
    readBalances: async () => ({ balance0: wallet.b0, balance1: wallet.b1, eth: 10n ** 17n }), allowance: async () => 0n,
    sendWithKey: async (_c, tx) => { sent.push(tx); return { hash: "0x" + String(sent.length).repeat(64).slice(0, 64), confirmed: true, receipt: { status: "success", logs: tx.functionName === "mint" ? [{ address: NPM, topics: ["0xddf2", "0x" + "0".repeat(64), "0x" + "0".repeat(24) + OWNER.slice(2), "0x" + (4242n).toString(16).padStart(64, "0")], data: "0x" }] : [] } }; },
    netChanges: async () => {
      const tx = sent.at(-1);
      if (tx.functionName === "exactInputSingle") { const a = tx.args[0]; wallet.b1 -= a.amountIn; wallet.b0 += a.amountOutMinimum + 3n; return [a.amountOutMinimum + 3n, -a.amountIn]; }
      return [0n, 0n];
    },
  };
}

test("from no position: one token typed, swapped to fit the range, and the first position opened", async () => {
  const wallet = { b0: 0n, b1: 500n * 10n ** 18n }, w = world(wallet);
  const v = await preview("open", REF, { widthPct: 10, amounts: { amount0: "", amount1: "100" } }, w);
  assert.deepEqual([v.position.token_id, v.position.range, v.position.pair, v.title], [null, "No position yet", "WETH/VVV", "Swap to fit the new range"]);
  assert.deepEqual(v.steps, ["Allow Uniswap to move VVV on Base", "Swap VVV for WETH on Base"]);
  assert.equal(v.more, true);
  assert.doesNotThrow(() => JSON.stringify(v));

  const r = await run("open", REF, { widthPct: 10, amounts: { amount0: "", amount1: "100" } }, w);
  assert.deepEqual(w.sent.map(s => s.functionName), ["approve", "exactInputSingle", "approve", "approve", "mint"]);
  const swap = w.sent[1].args[0], mint = w.sent[4].args[0];
  assert.ok(swap.amountIn > 0n && swap.amountIn < 100n * 10n ** 18n);                              // part of the 100, never the other 400
  assert.ok(mint.amount1Desired <= 100n * 10n ** 18n - swap.amountIn && mint.amount0Desired > 0n);
  const range = math.rangeAround(900, 200, 10);
  assert.deepEqual([mint.token0, mint.token1, mint.fee, mint.tickLower, mint.tickUpper, mint.recipient], [WETH.address, VVV.address, 10000, range.tickLower, range.tickUpper, OWNER]);
  assert.deepEqual([r.done, r.stages.at(-1).title], [true, "New position opened"]);
  assert.match(r.stages.at(-1).detail, /^#4242, /);
  assert.equal(db.getTradeHistory("uniswap", 1)[0].action, "OPEN POSITION");
});

test("from no position: what is typed is the limit, and nothing is assumed", async () => {
  const w = world({ b0: 10n ** 18n, b1: 500n * 10n ** 18n });
  await assert.rejects(() => _plan("open", REF, { widthPct: 10, amounts: { amount0: "", amount1: "" } }, w), /Enter how much WETH or VVV to put in/);
  await assert.rejects(() => _plan("open", REF, { widthPct: 10, amounts: { amount0: "2", amount1: "" } }, w), /The wallet holds 1 WETH; you asked to put in 2\. The app does not wrap ETH yet/);
  await assert.rejects(() => _plan("open", REF, { widthPct: 10, amounts: { amount0: "1e5", amount1: "" } }, w), /is not an amount of WETH/);
  await assert.rejects(() => _plan("open", REF, { amounts: { amount0: "1", amount1: "" } }, w), /Choose how wide the new range is/);
  // "use what fits": no swap, the rest stays in the wallet
  const noSwap = await _plan("open", REF, { widthPct: 10, swap: false, amounts: { amount0: "0.5", amount1: "max" } }, w);
  assert.deepEqual(noSwap.steps.map(s => s.functionName), ["approve", "approve", "mint"]);
  const m = noSwap.steps[2].args[0];
  assert.ok(m.amount0Desired <= 5n * 10n ** 17n && m.amount1Desired <= 500n * 10n ** 18n);
  assert.ok(noSwap.lines.some(l => l[0] === "Stays in the wallet"));
  // one-sided and no swap, for a range that needs both: something still goes in only if the range takes that side
  await assert.rejects(() => _plan("open", { ...REF, wallet: "" }, { widthPct: 10, amounts: { amount0: "1" } }, { ...w, readPosition: undefined, client: {} }), /Choose the wallet that will hold the position/);
});

test("the route: a pool can only have a position opened in it", async () => {
  const w = world({ b0: 10n ** 18n, b1: 500n * 10n ** 18n });
  const body = { action: "open", chain: "base", pool: POOL, wallet: OWNER, options: { widthPct: 10, swap: false, amounts: { amount0: "0.5", amount1: "max" } } };
  assert.equal((await handleLp("/api/lp/preview", body, w)).preview.title, "Open the new position");
  await assert.rejects(() => handleLp("/api/lp/preview", { ...body, action: "remove" }, w), /can only have one opened in it/);
  await assert.rejects(() => handleLp("/api/lp/run", body, w), /Confirm with "CONFIRM"/);
  assert.equal(w.sent.length, 0);
  const src = lpPageScript();
  assert.doesNotThrow(() => new Function(src));
  assert.ok(src.includes("window.lpAddPool = async function") && src.includes("window.lpLoadPools = async function"));
});

test("a V4 pool by its ID: listed as V4, and its first position is one call to the V4 position manager", async () => {
  const USDC = { address: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), symbol: "USDC", decimals: 6, native: false };
  const poolKey = { currency0: USDC.address, currency1: VVV.address, fee: 375, tickSpacing: 4, hooks: "0x0000000000000000000000000000000000000000" };
  const { v4PoolId } = await import("../lp/positions.mjs");
  const ID = v4PoolId(poolKey), PM = "0x7C5f5A4bBd8fD63184577525326123B519429bDc";
  const tick = math.tickForPrice(0.04, 6, 18, 4), sqrtPriceX96 = math.sqrtRatioAtTick(tick);
  const v4info = { chain: "base", chainName: "Base", version: "v4", address: ID, token0: USDC, token1: VVV, fee: 375, tickSpacing: 4, hooks: poolKey.hooks, poolKey, poolId: ID, sqrtPriceX96, tick };
  const added = await addPool(ID, {}, { readPoolInfo: async chain => { if (chain !== "base") throw new Error("not here"); return v4info; } });
  assert.deepEqual([added.version, added.pair, added.fee_pct, added.hooks, added.address], ["v4", "USDC/VVV", 0.0375, null, ID]);
  assert.match(added.explorer, /^https:\/\/app\.uniswap\.org\/explore\/pools\/base\/0x/);
  assert.equal(db.listLpPools().find(r => r.id === added.id).version, "v4");
  await removePool(added.id);

  const blank4 = { ...blank, version: "v4", manager: PM, token0: USDC, token1: VVV, fee: 375, tickSpacing: 4, hooks: poolKey.hooks, pool: null, poolKey, poolId: ID, sqrtPriceX96, tick, pair: "USDC/VVV" };
  const w = { ...world({ b0: 500n * 10n ** 6n, b1: 500n * 10n ** 18n }), readPosition: async () => blank4, permit2Allowance: async () => [0n, 0] };
  const ref4 = { chain: "base", version: "v4", pool: ID, wallet: OWNER };
  const plan = await _plan("open", ref4, { widthPct: 10, swap: false, amounts: { amount0: "100", amount1: "max" } }, w);
  // each token allows Permit2, Permit2 allows the position manager, then the mint
  assert.deepEqual(plan.steps.map(s => s.functionName), ["approve", "approve", "approve", "approve", "modifyLiquidities"]);
  const mint = plan.steps.at(-1);
  assert.deepEqual([mint.to, mint.value], [PM, 0n]);
  const { decodeAbiParameters } = await import("viem");
  assert.equal(decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], mint.args[0])[0], "0x020d");          // MINT_POSITION, SETTLE_PAIR
  // Fit to range: one box filled, the other worked out from what the wallet holds
  const fit = await _plan("open", ref4, { widthPct: 10, swap: false, amounts: { amount0: "100", amount1: "" } }, w);
  assert.ok(Number(fit.fill.amount1) > 0 && Number(fit.fill.amount1) <= 500, JSON.stringify(fit.fill));
  // so much of one side that the other runs out: says so, and that a swap is needed
  const short = await _plan("open", ref4, { widthPct: 10, swap: false, amounts: { amount0: "max", amount1: "" } }, { ...w, readBalances: async () => ({ balance0: 10n ** 24n, balance1: 10n ** 18n }) });
  assert.ok(short.warnings.some(x => /Only .* fits.*A swap is needed/.test(x)), short.warnings.join(" "));
  await assert.rejects(() => _plan("open", ref4, { widthPct: 10, amounts: { amount0: "100", amount1: "" } }, w), /swapping in a Uniswap V4 pool is not built/);
  assert.equal((await handleLp("/api/lp/preview", { action: "open", chain: "base", pool: ID, wallet: OWNER, options: { widthPct: 10, swap: false, amounts: { amount0: "100", amount1: "max" } } }, w)).preview.position.version, "v4");
});

// ── pools offered in the "Add a pool" dialog (lp/suggested.mjs) ───────────────────────
test("offered pools: a tab for every chain, well-formed ids, no pool twice, and those already listed are marked", async () => {
  const { SUGGESTED_POOLS, suggestedByChain } = await import("../lp/suggested.mjs");
  const { LP_CHAINS } = await import("../lp/chains.mjs");
  for (const [chain, pools] of Object.entries(SUGGESTED_POOLS)) {
    assert.ok(LP_CHAINS[chain], `${chain} is a chain the app manages positions on`);
    for (const p of pools) {
      assert.match(p.address, p.version === "v4" ? /^0x[0-9a-fA-F]{64}$/ : /^0x[0-9a-fA-F]{40}$/, `${chain} ${p.pair}`);
      if (p.version === "v4") assert.ok(LP_CHAINS[chain].v4, `${chain} has no V4 here, so ${p.pair} could not be added`);
      assert.ok(p.dynamic ? p.fee === null && /^0x[0-9a-fA-F]{40}$/.test(p.hook) : Number.isInteger(p.fee) && p.fee > 0, `${chain} ${p.pair} fee`);
    }
    assert.equal(new Set(pools.map(p => p.address.toLowerCase())).size, pools.length, `${chain} lists a pool twice`);
  }
  const tabs = suggestedByChain(["base:0xd0b53d9277642d899df5c87a3966a349a798f224"]);
  assert.deepEqual(tabs.map(t => t.key).sort(), Object.keys(LP_CHAINS).sort());
  const base = tabs.find(t => t.key === "base");
  assert.deepEqual(base.pools.filter(p => p.added).map(p => p.address), ["0xd0b53D9277642d899DF5C87A3966A349A798F224"]);
  assert.equal(base.pools.find(p => p.pair === "USDC/USDT" && p.version === "v4").fee_text, "0.0007%");
  assert.equal(tabs.find(t => t.key === "ethereum").pools.find(p => p.pair === "USDC/USDG").fee_text, "fee set by its hook");
  assert.ok(!JSON.stringify(tabs).includes("dynamic"));
});

test("offered pools on Raydium and Osmosis: their own tabs, well-formed, and figures from the venue itself", async () => {
  const { OTHER_POOLS, otherVenueTabs } = await import("../lp/suggested.mjs");
  const { venueStats } = await import("../lp/pool-stats.mjs");
  const { isSolanaAddress } = await import("../solana/address.mjs");
  for (const p of OTHER_POOLS.solana.pools) assert.ok(isSolanaAddress(p.address) && p.fee > 0 && p.fee < 0.05, p.pair);
  for (const p of OTHER_POOLS.osmosis.pools) assert.ok(/^[0-9]+$/.test(p.address) && p.fee > 0 && p.fee < 0.05, p.pair);
  for (const v of Object.values(OTHER_POOLS)) assert.equal(new Set(v.pools.map(p => p.address)).size, v.pools.length);
  const tabs = otherVenueTabs();
  assert.deepEqual(tabs.map(t => [t.key, t.venue]), [["solana", "raydium"], ["osmosis", "osmosis"]]);
  assert.deepEqual([tabs[0].pools[0].fee_text, tabs[0].pools[0].link, tabs[1].pools[0].link], ["0.04%", null, "https://app.osmosis.zone/pool/1135"]);
  assert.ok(tabs.every(t => t.pools.every(p => p.added === false)));                       // never "on your list": these are not listed

  const answer = body => async () => ({ ok: true, json: async () => body });
  const ray = await venueStats("raydium", [{ address: "AbC" }], { fetcher: answer({ data: [{ id: "AbC", tvl: 1000, day: { volume: 500, feeApr: 12.5 } }, null] }) });
  assert.deepEqual(ray, { abc: { tvl_usd: 1000, volume24_usd: 500, apr_pct: 12.5, apr_low: null, apr_high: null } });
  const osmo = await venueStats("osmosis", [{ address: "1135" }, { address: "9" }], { fetcher: answer([{ chain_model: { id: 1135 }, liquidity_cap: "220159", apr_data: { swap_fees: { lower: 0.15, upper: 46.3 } } }, { chain_model: { id: 9 }, liquidity_cap: "", apr_data: { swap_fees: {} } }]) });
  assert.deepEqual(osmo["1135"], { tvl_usd: 220159, volume24_usd: null, apr_pct: null, apr_low: 0.15, apr_high: 46.3 });
  assert.deepEqual(osmo["9"], { tvl_usd: null, volume24_usd: null, apr_pct: null, apr_low: null, apr_high: null });      // not read is null, never zero
  await assert.rejects(venueStats("raydium", [{ address: "AbC" }], { fetcher: async () => ({ ok: false, status: 429 }) }), /could not be read/);
});

test("pool figures: Uniswap's APR is a day's fees over a year against value locked; what cannot be read is null, not zero", async () => {
  const { poolApr, poolStats } = await import("../lp/pool-stats.mjs");
  assert.equal(poolApr(1_000_000, 10_000_000, 3000), 10.95);              // $3,000 of fees a day on $10M
  assert.equal(poolApr(0, 10_000_000, 3000), 0);
  assert.equal(poolApr(1_000_000, 0, 3000), null);
  assert.equal(poolApr(1_000_000, 10_000_000, null), null);
  const A = "0x" + "a".repeat(40), HOOKED = "0x" + "b".repeat(64), GONE = "0x" + "c".repeat(40);
  let asked = null;
  const fetcher = async url => { asked = String(url); return { ok: true, json: async () => ({ data: [
    { attributes: { address: A, reserve_in_usd: "10000000", volume_usd: { h24: "1000000" } } },
    { attributes: { address: HOOKED, reserve_in_usd: "2000000", volume_usd: { h24: "500000" } } } ] }) }; };
  const client = { readContract: async () => [0n, 0, 0, 0] };           // the hook's pool reports no standing fee
  const s = await poolStats("ethereum", [{ address: A, fee: 3000 }, { address: HOOKED, fee: null, dynamic: true }, { address: GONE, fee: 500 }], { fetcher, client });
  assert.match(asked, /\/networks\/eth\/pools\/multi\//);
  assert.deepEqual(s[A], { tvl_usd: 10_000_000, volume24_usd: 1_000_000, fee: 3000, fee_is_now: false, apr_pct: 10.95 });
  assert.deepEqual(s[HOOKED], { tvl_usd: 2_000_000, volume24_usd: 500_000, fee: null, fee_is_now: false, apr_pct: null });
  assert.equal(s[GONE], undefined);
  await assert.rejects(poolStats("base", [{ address: A, fee: 3000 }], { fetcher: async () => ({ ok: false, status: 429 }) }), /could not be read/);
});

test("a range typed above or below the price takes one token and never swaps unasked", async () => {
  const w = world({ b0: 10n ** 18n, b1: 500n * 10n ** 18n });
  const now = math.priceAtTick(900, 18, 18);          // VVV per WETH
  // VVV dearer than now = fewer VVV per WETH: the range sits under the tick and holds only VVV (token1).
  const options = { custom: true, priceLower: String(1 / (now * 0.9)), priceUpper: String(1 / (now * 0.85)), inverted: true, amounts: { amount0: "", amount1: "100" } };
  const plan = await _plan("open", REF, options, w);
  const mint = plan.steps.at(-1);
  assert.equal(plan.title, "Open the new position");
  assert.ok(plan.warnings.some(x => /takes only VVV.*not a limit order/.test(x)), plan.warnings.join(" "));
  assert.ok(mint);
  assert.ok(plan.resume.tickUpper <= 900);
  await assert.rejects(() => _plan("open", REF, { ...options, amounts: { amount0: "0.5", amount1: "" } }, w), /takes only VVV/);
  await assert.rejects(() => _plan("open", REF, { ...options, priceUpper: "" }, w), /lowest and the highest price/);
});
