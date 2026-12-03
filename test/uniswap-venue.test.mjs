import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadEngine, makeStrategy } from "./helpers.mjs";

const { db, engine } = await loadEngine();
const swap = await import("../lp/swap.mjs");
const tousd = await import("../lp/tousd.mjs");
const { LP_CHAINS } = await import("../lp/chains.mjs");
const { UniswapExchange, uniswapExchangeFor, uniswapHoldings, tokenFor, KNOWN_TOKENS } = await import("../exchanges/uniswap.mjs");
const { setRole, setDailyBuyLimit } = await import("../wallet-book.mjs");

const USDC = tousd.usdToken("base");
const WETH = { ...KNOWN_TOKENS.base.ETH };
const VVV = { address: getAddress("0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf"), symbol: "VVV", decimals: 18 };
const ROUTER = LP_CHAINS.base.v3.router;

/** A pool at a round price: `perSell` of `buy` (in whole tokens) for one whole `sell`. */
function hop(sell, buy, perSell, fee, pool) {
  const zeroForOne = BigInt(sell.address) < BigInt(buy.address);
  const raw = zeroForOne ? perSell * 10 ** (buy.decimals - sell.decimals) : 1 / (perSell * 10 ** (buy.decimals - sell.decimals));
  const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(raw) * 2 ** 48)) << 48n;
  return { pool: getAddress("0x" + pool.repeat(20)), fee, sqrtPriceX96, sell: sell.address, buy: buy.address, zeroForOne, depth: 10n ** 12n };
}
const WETH_USDC = hop(WETH, USDC, 2000, 500, "b1"), VVV_WETH = hop(VVV, WETH, 0.01, 10000, "b2");
const ROUTES = { [WETH.address]: { hops: [WETH_USDC], usd: USDC, native: false }, [VVV.address]: { hops: [VVV_WETH, WETH_USDC], usd: USDC, native: false } };
/** The chain as the quote sees it: routes by token, and pools that hold plenty unless told otherwise. */
const chain = (over = {}) => ({ findRoute: async (_c, token) => ROUTES[getAddress(token.address)] ?? { none: "there is no pool" }, balanceOf: async () => 10n ** 30n, ...over });

// ── The quote ────────────────────────────────────────────────────────────────
test("a buy walks the selling route backwards, and a sell walks it forwards; each takes the pools' fees and the limit", async () => {
  const buy = await swap.quoteSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n }, chain());        // $20
  assert.equal(buy.ok, true);
  assert.equal(buy.tokenIn.symbol, "USDC"); assert.equal(buy.tokenOut.symbol, "WETH");
  assert.equal(buy.hops[0].sell, USDC.address); assert.equal(buy.hops[0].zeroForOne, !WETH_USDC.zeroForOne);
  const weth = Number(buy.expectedOut) / 1e18;
  assert.ok(weth > 0.00999 && weth < 0.01, `about 0.01 WETH less the 0.05% fee, got ${weth}`);
  assert.equal(buy.minOut, buy.expectedOut * 9900n / 10000n);                                                   // 1% unless told otherwise
  assert.ok(Math.abs(buy.price - 2001) < 0.1, `a buy pays the fee on top of $2000, got ${buy.price}`);
  assert.equal(buy.words, "USDC → WETH (0.05% pool)");

  const sell = await swap.quoteSwap("base", { token: WETH, side: "sell", amountIn: 10n ** 16n, slippageBps: 50 }, chain());
  assert.equal(sell.tokenOut.symbol, "USDC");
  assert.ok(Math.abs(Number(sell.expectedOut) / 1e6 - 19.99) < 0.001);
  assert.equal(sell.minOut, sell.expectedOut * 9950n / 10000n);

  const two = await swap.quoteSwap("base", { token: VVV, side: "buy", amountIn: 20_000_000n }, chain());
  assert.equal(two.words, "USDC → WETH → VVV (0.05% and 1% pools)");
  assert.equal(two.hops.length, 2); assert.equal(two.hops[1].buy, VVV.address);
  assert.ok(Math.abs(Number(two.expectedOut) / 1e18 - 0.9895) < 0.001, "one VVV is $20; both fees come off");
});

test("a quote is refused, in words, when the pool is thin, the price is off the market's, or the chain is not one strategies swap on", async () => {
  const thin = await swap.quoteSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n }, chain({ balanceOf: async () => 10n ** 17n }));   // the pool holds 0.1 WETH; the buy takes 0.01
  assert.equal(thin.ok, false); assert.match(thin.reason, /holds too little for a trade this size/);
  const off = await swap.quoteSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, marketUsd: 1800 }, chain());
  assert.match(off.reason, /11\.\d% apart\. Nothing was swapped/);
  assert.equal((await swap.quoteSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, marketUsd: 2010 }, chain())).ok, true);
  assert.match((await swap.quoteSwap("ethereum", { token: WETH, side: "buy", amountIn: 20_000_000n }, chain())).reason, /cannot swap on Ethereum yet/);
  assert.match((await swap.quoteSwap("base", { token: USDC, side: "buy", amountIn: 20_000_000n }, chain())).reason, /is the dollar token/);
  assert.match((await swap.quoteSwap("base", { token: { ...VVV, address: getAddress("0x" + "77".repeat(20)) }, side: "sell", amountIn: 5n }, chain())).reason, /there is no pool/);
  assert.match((await swap.quoteSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, slippageBps: 900 }, chain())).reason, /between 0\.05% and 5%/);
  assert.ok(Math.abs(await swap.poolPriceUsd("base", WETH, chain()) - 2000) < 0.001);
});

test("the transaction: one pool is exactInputSingle, two are a path; the owner is paid and no ETH is sent", async () => {
  const owner = getAddress("0x" + "c0".repeat(20));
  const one = swap.routeTx(await swap.quoteSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n }, chain()), owner);
  assert.equal(one.to, ROUTER); assert.equal(one.functionName, "exactInputSingle"); assert.equal(one.value, 0n);
  assert.equal(one.args[0].tokenIn, USDC.address); assert.equal(one.args[0].tokenOut, WETH.address); assert.equal(one.args[0].recipient, owner); assert.equal(one.args[0].amountIn, 20_000_000n);
  assert.ok(one.args[0].amountOutMinimum > 0n);
  const q = await swap.quoteSwap("base", { token: VVV, side: "sell", amountIn: 10n ** 18n }, chain());
  const two = swap.routeTx(q, owner);
  assert.equal(two.functionName, "exactInput");
  assert.equal(two.args[0].path.toLowerCase(), ("0x" + VVV.address.slice(2) + "002710" + WETH.address.slice(2) + "0001f4" + USDC.address.slice(2)).toLowerCase());
  assert.equal(two.watch.address, WETH_USDC.pool);
});

// ── Sending ──────────────────────────────────────────────────────────────────
const KEY = generatePrivateKey(), OWNER = getAddress(privateKeyToAccount(KEY).address);
/** Stand-ins for the chain and the sender. `sent` collects what was signed. */
function world({ held = 10n ** 30n, allowance = 0n, confirmed = true, eth = 10n ** 16n, reject = null } = {}) {
  const sent = [];
  return { ...chain(), sent,
    client: { readContract: async ({ functionName }) => (functionName === "balanceOf" ? held : 0n), getBalance: async () => eth },
    allowanceOf: async () => allowance,
    dryRun: async (_c, tx) => { if (reject && tx.functionName !== "approve") throw new Error(`The chain would reject this now (${tx.label}): ${reject}`); },
    networkFee: async () => 10n ** 13n,
    sendWithKey: async (_c, tx) => { sent.push(tx); const ok = confirmed || tx.functionName === "approve"; return { hash: "0x" + String(sent.length).padStart(64, "a"), receipt: ok ? { status: "success", logs: [] } : null, confirmed: ok }; },
    netChanges: async (_c, _r, _o, [tin]) => (tin.symbol === "USDC" ? [-20_000_000n, 9_990_000_000_000_000n] : [-9_990_000_000_000_000n, 19_950_000n]),
  };
}

test("a swap with a key: an allowance for the exact amount, then the swap; a preview signs nothing", async () => {
  const w = world();
  const pre = await swap.runSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, key: KEY }, { ...w, preview: true });
  assert.equal(pre.preview, true); assert.equal(w.sent.length, 0);
  const r = await swap.runSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, key: KEY }, w);
  assert.deepEqual(w.sent.map(t => t.functionName), ["approve", "exactInputSingle"]);
  assert.deepEqual(w.sent[0].args, [ROUTER, 20_000_000n]);                                                       // exact, never unlimited
  assert.equal(w.sent[1].args[0].recipient, OWNER);
  assert.equal(r.confirmed, true); assert.equal(r.spent, 20_000_000n); assert.equal(r.received, 9_990_000_000_000_000n);

  const had = world({ allowance: 20_000_000n });
  await swap.runSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, key: KEY }, had);
  assert.deepEqual(had.sent.map(t => t.functionName), ["exactInputSingle"]);
});

test("nothing is sent when the wallet holds too little, has no ETH for the fee, or the chain would reject the swap", async () => {
  const poor = world({ held: 5_000_000n });
  await assert.rejects(swap.runSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, key: KEY }, poor), /holds 5 USDC on Base, less than the 20/);
  assert.equal(poor.sent.length, 0);
  const noGas = world({ eth: 0n });
  await assert.rejects(swap.runSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, key: KEY }, noGas), /holds no ETH on Base to pay the network fee/);
  assert.equal(noGas.sent.length, 0);
  const moved = world({ reject: "Too little received" });
  await assert.rejects(swap.runSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, key: KEY }, moved), /Too little received.*The allowance for USDC was given/);
  assert.deepEqual(moved.sent.map(t => t.functionName), ["approve"]);
  const late = await swap.runSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, key: KEY }, world({ confirmed: false }));
  assert.equal(late.confirmed, false); assert.ok(late.hash);
});

// ── The ledger ───────────────────────────────────────────────────────────────
test("the ledger: a buy adds what arrived and its cost, a sale takes the same share of the cost, and a transaction counts once", () => {
  const ref = { strategy_id: "ledger-1", chain: "base", token: WETH.address, wallet: OWNER };
  db.applySwapFill({ ...ref, side: "buy", token_raw: "1000", usd_raw: "2000000", hash: "0xa1" });
  assert.equal(db.applySwapFill({ ...ref, side: "buy", token_raw: "1000", usd_raw: "2000000", hash: "0xa1" }), null);
  db.applySwapFill({ ...ref, side: "buy", token_raw: "1000", usd_raw: "4000000", hash: "0xa2" });
  let h = db.getSwapHolding("ledger-1");
  assert.equal(h.amount_raw, "2000"); assert.equal(h.cost_usd_raw, "6000000"); assert.equal(h.token, WETH.address.toLowerCase());
  h = db.applySwapFill({ ...ref, side: "sell", token_raw: "500", usd_raw: "9000000", hash: "0xa3" });
  assert.equal(h.amount_raw, "1500"); assert.equal(h.cost_usd_raw, "4500000");
  h = db.applySwapFill({ ...ref, side: "sell", token_raw: "99999", usd_raw: "1", hash: "0xa4" });                // more than held: down to nothing, never below
  assert.equal(h.amount_raw, "0"); assert.equal(h.cost_usd_raw, "0");
  assert.equal(db.swapBoughtSince(OWNER, "2000-01-01 00:00:00"), 6_000_000n);
  assert.equal(db.swapBoughtSince(OWNER, "2999-01-01 00:00:00"), 0n);
});

// ── The venue ────────────────────────────────────────────────────────────────
/** A venue whose swaps fill at $2000 with no fee, against a wallet holding `inWallet` of the token. */
function venue(strategyId, { inWallet = 10n ** 30n, confirmed = true, key = generatePrivateKey(), now = () => Date.parse("2026-12-02T12:00:00Z"), dailyLimitUsd = null } = {}) {
  const swaps = [];
  const deps = { now, swaps,
    client: { readContract: async () => deps.inWallet, getTransaction: async () => deps.known ? {} : null },
    inWallet, known: true,
    poolPriceUsd: async () => 2000, marketPrice: async () => ({ price: 2000, ageS: 40, fresh: true }),
    runSwap: async (_c, a) => {
      swaps.push(a);
      const hash = "0x" + (strategyId + swaps.length).padStart(64, "0");
      if (!confirmed) return { hash, confirmed: false };
      return a.side === "buy" ? { hash, confirmed: true, spent: a.amountIn, received: a.amountIn * 10n ** 12n / 2000n, quote: { words: "USDC → WETH" } }
        : { hash, confirmed: true, spent: a.amountIn, received: a.amountIn * 2000n / 10n ** 12n, quote: { words: "WETH → USDC" } };
    } };
  return { deps, swaps, x: new UniswapExchange({ strategyId, chain: "base", token: WETH, key, db, deps, dailyLimitUsd, walletName: "Bot wallet" }) };
}

test("the position is what the strategy bought, not what the wallet holds; a close sells only that", async () => {
  const { x, swaps } = venue("v-1");
  assert.equal(await x.getPosition(), null, "a wallet full of WETH is not this strategy's position");
  await x.getMidPrice();
  const fill = await x.placeMarketOrder("ETH", "buy", 0.01);
  assert.deepEqual(engine.parseFill(fill), { filled: true, size: 0.01, price: 2000 });
  assert.equal(swaps[0].amountIn, 20_000_000n); assert.equal(swaps[0].marketUsd, 2000);
  assert.doesNotThrow(() => JSON.stringify(fill), "the result is stored as JSON: no BigInt in it");
  assert.deepEqual(await x.getPosition(), { szi: "0.01", entryPx: "2000", coin: "WETH" });
  const out = await x.closePosition("ETH");
  assert.equal(swaps[1].side, "sell"); assert.equal(swaps[1].amountIn, 10n ** 16n);
  assert.equal(engine.parseFill(out).size, 0.01);
  assert.equal(await x.getPosition(), null);
  assert.equal(await x.closePosition("ETH"), null, "nothing held: nothing sold");
  await assert.rejects(x.placeMarketOrder("ETH", "sell", 0.01), /cannot open a short/);
  await assert.rejects(x.setLeverage("ETH", 3), /no leverage/);
});

test("when the owner moved some of the tokens away, only what is left is the position", async () => {
  const { x, deps, swaps } = venue("v-2");
  await x.getMidPrice(); await x.placeMarketOrder("ETH", "buy", 0.01);
  deps.inWallet = 4n * 10n ** 15n;
  const p = await x.getPosition();
  assert.equal(p.szi, "0.004"); assert.equal(p.entryPx, "2000");
  await x.closePosition("ETH");
  assert.equal(swaps[1].amountIn, 4n * 10n ** 15n);
});

test("a wallet has no daily limit unless the owner sets one; with one, buys through it stop there; a sale is never stopped", async () => {
  const free = venue("v-free");
  await free.x.getMidPrice();
  await free.x.placeMarketOrder("ETH", "buy", 5);                                                              // $10,000 in one day: nothing stops it
  assert.equal(free.swaps[0].amountIn, 10_000_000_000n);
  const key = generatePrivateKey();
  const a = venue("v-3", { key, dailyLimitUsd: 100 }), b = venue("v-4", { key, dailyLimitUsd: 100 });
  await a.x.getMidPrice(); await b.x.getMidPrice();
  await a.x.placeMarketOrder("ETH", "buy", 0.04);                                                               // $80
  await assert.rejects(b.x.placeMarketOrder("ETH", "buy", 0.02), /bought \$80\.00 through Bot wallet today.*daily limit of \$100 you set for it \(Settings → Wallets\)/);
  assert.equal(b.swaps.length, 0);
  await b.x.placeMarketOrder("ETH", "buy", 0.005);                                                              // $10 still fits
  await assert.rejects(a.x.placeMarketOrder("ETH", "buy", 0.0001), /under the \$1 minimum/);
  await b.x.buyUsd("ETH", 1);                                                                                   // exactly $1 is not under $1
  assert.equal(b.swaps.at(-1).amountIn, 1_000_000n);
  assert.ok(await a.x.closePosition("ETH"));
});

test("a swap that was sent and not seen blocks the strategy until it is settled, and is never sent twice", async () => {
  let t = Date.parse("2026-12-02T12:00:00Z");
  const { x, deps, swaps } = venue("v-5", { confirmed: false, now: () => t });
  await x.getMidPrice();
  await assert.rejects(x.placeMarketOrder("ETH", "buy", 0.01), /was sent \(0x.*looked for again on the next run/);
  deps.settleSwap = async () => null;
  await assert.rejects(x.getPosition(), /has not been seen on Base yet/);
  await assert.rejects(x.placeMarketOrder("ETH", "buy", 0.01), /has not been seen on Base yet/);
  await assert.rejects(x.closePosition("ETH"), /has not been seen on Base yet/);
  assert.equal(swaps.length, 1);
  // It lands: the ledger and the trade history get it, once.
  deps.settleSwap = async () => ({ spent: 20_000_000n, received: 10n ** 16n });
  assert.deepEqual(await x.getPosition(), { szi: "0.01", entryPx: "2000", coin: "WETH" });
  const rows = db.getTradeHistory("v-5");
  assert.equal(rows.length, 1); assert.match(rows[0].action, /ENTERED LONG 0\.01 WETH .*seen late/);
  assert.equal(db.getSwapHolding("v-5").pending, null);

  // One that failed on chain, and one the chain forgot, are dropped without a position.
  const f = venue("v-6", { confirmed: false, now: () => t });
  await f.x.getMidPrice(); await assert.rejects(f.x.placeMarketOrder("ETH", "buy", 0.01));
  f.deps.settleSwap = async () => ({ failed: true });
  assert.equal(await f.x.getPosition(), null);
  const g = venue("v-7", { confirmed: false, now: () => t });
  await g.x.getMidPrice(); await assert.rejects(g.x.placeMarketOrder("ETH", "buy", 0.01));
  g.deps.settleSwap = async () => null; g.deps.known = false;
  await assert.rejects(g.x.getPosition(), /has not been seen/);                                                  // too soon to call it dropped
  t += 31 * 60_000;
  assert.equal(await g.x.getPosition(), null);
});

test("the market price carries its age: an old one or none stops a buy, and a sale goes ahead without the check", async () => {
  const at = Date.parse("2026-12-02T12:00:00Z"), stamp = at / 1000;
  const answer = (timestamp, price = 2000) => ({ fetch: async () => ({ ok: true, json: async () => ({ coins: { ["base:" + WETH.address.toLowerCase()]: { price, timestamp } } }) }), now: () => at });
  assert.deepEqual(await swap.marketPrice("base", WETH, answer(stamp - 90)), { price: 2000, ageS: 90, fresh: true });
  assert.deepEqual(await swap.marketPrice("base", WETH, answer(stamp - 1800)), { price: 2000, ageS: 1800, fresh: false });
  assert.equal(await swap.marketPrice("base", WETH, { fetch: async () => ({ ok: true, json: async () => ({ coins: {} }) }) }), null);
  assert.equal(await swap.marketPrice("base", WETH, { fetch: async () => { throw new Error("down"); } }), null);

  const { x, deps, swaps } = venue("v-8");
  await x.getMidPrice(); await x.placeMarketOrder("ETH", "buy", 0.01);
  deps.marketPrice = async () => ({ price: 1500, ageS: 1800, fresh: false });
  await assert.rejects(x.placeMarketOrder("ETH", "buy", 0.01), /Nothing was bought: the market price for WETH is 30 minutes old/);
  deps.marketPrice = async () => null;
  await assert.rejects(x.placeMarketOrder("ETH", "buy", 0.01), /Nothing was bought: there is no market price for WETH/);
  assert.equal(swaps.length, 1);
  assert.ok(await x.closePosition("ETH"));
  assert.equal(swaps[1].side, "sell"); assert.equal(swaps[1].marketUsd, null);
});

test("what strategies hold on chain, for the Positions page: amount, average price paid, price now, and the gain", async () => {
  const wallet = "0x" + "5a".repeat(20);
  db.upsertStrategy({ id: "pos-1", name: "ETH Accumulate", symbol: "ETH", exchange: "uniswap" });
  db.applySwapFill({ strategy_id: "pos-1", chain: "base", token: WETH.address, wallet, side: "buy", token_raw: String(10n ** 15n), usd_raw: "1600000", hash: "0xp1" });   // 0.001 WETH for $1.60
  db.applySwapFill({ strategy_id: "pos-gone", chain: "base", token: WETH.address, wallet, side: "buy", token_raw: "500", usd_raw: "1", hash: "0xp2" });
  db.applySwapFill({ strategy_id: "pos-gone", chain: "base", token: WETH.address, wallet, side: "sell", token_raw: "500", usd_raw: "1", hash: "0xp3" });       // sold out: not listed
  const deps = { db, client: { readContract: async () => 10n ** 30n }, poolPriceUsd: async () => 2000 };
  const mine = (await uniswapHoldings(deps)).filter(h => h.strategy_id.startsWith("pos-"));
  assert.equal(mine.length, 1);
  const h = mine[0];
  assert.equal(h.strategy_name, "ETH Accumulate"); assert.equal(h.symbol, "WETH"); assert.equal(h.chain, "Base");
  assert.equal(h.amount, 0.001); assert.equal(h.entry, 1600); assert.equal(h.price, 2000); assert.equal(h.value, 2); assert.ok(Math.abs(h.pnl - 0.4) < 1e-9); assert.equal(h.moved, false);
  // The owner moved half away: what is there is shown. A price that cannot be read is "no price", never zero.
  const half = (await uniswapHoldings({ db, client: { readContract: async () => 5n * 10n ** 14n }, poolPriceUsd: async () => { throw new Error("rpc down"); } })).find(x => x.strategy_id === "pos-1");
  assert.equal(half.amount, 0.0005); assert.equal(half.moved, true); assert.equal(half.price, null); assert.equal(half.value, null); assert.equal(half.pnl, null);
});

// ── Who may swap ─────────────────────────────────────────────────────────────
test("a strategy gets the venue only with 1x, a wallet that signs alone, and the Automated role", async () => {
  const main = generatePrivateKey(), agent = generatePrivateKey();
  db.insertWallet({ id: "u-main", name: "Main", key: main });
  db.insertWallet({ id: "u-agent", name: "HL key", key: agent, hl_account: privateKeyToAccount(main).address });
  db.insertWatchWallet({ id: "u-watch", name: "Cold", address: "0x" + "9a".repeat(20) });
  const s = over => ({ id: "u-s", name: "ETH on Base", symbol: "ETH-USD", exchange: "uniswap", leverage: 1, wallet_id: "u-main", ...over });
  await assert.rejects(uniswapExchangeFor(s({ leverage: 3 })), /set to 3x.*set it to 1x/);
  await assert.rejects(uniswapExchangeFor(s({ wallet_id: "u-watch" })), /cannot sign on its own/);
  await assert.rejects(uniswapExchangeFor(s({ wallet_id: "u-agent" })), /Hyperliquid trading-only key/);
  await assert.rejects(uniswapExchangeFor(s({ wallet_id: "gone" })), /no longer in the app/);
  await assert.rejects(uniswapExchangeFor(s({ chain: "ethereum" })), /cannot swap on Ethereum yet/);
  await assert.rejects(uniswapExchangeFor(s()), /not set to Automated/);
  setRole("u-main", "automated");
  await assert.rejects(uniswapExchangeFor(s({ symbol: "DOGE-USD" })), /DOGE has no known token on Base/);
  const x = await uniswapExchangeFor(s());
  assert.equal(x.dailyLimitUsd, null, "no limit until the owner sets one");
  assert.deepEqual(setDailyBuyLimit("u-main", "250"), { id: "u-main", daily_buy_limit_usd: 250 });
  assert.equal((await uniswapExchangeFor(s())).dailyLimitUsd, 250);
  assert.throws(() => setDailyBuyLimit("u-main", "-5"), /above zero, or empty for no limit/);
  assert.throws(() => setDailyBuyLimit("u-watch", 50), /not a wallet strategies can buy with/);
  setDailyBuyLimit("u-main", null);
  assert.equal((await uniswapExchangeFor(s())).dailyLimitUsd, null);
  assert.equal(x.name, "Uniswap (Base)"); assert.equal(x.spotOnly, true); assert.equal(x.token.symbol, "WETH");
  assert.equal((await tokenFor(s({ symbol: "BTC-USD" }))).symbol, "cbBTC");
  const named = await tokenFor(s({ symbol: "VVV-USD", token_address: VVV.address }), { client: { readContract: async ({ functionName }) => (functionName === "symbol" ? "VVV" : 18) } });
  assert.deepEqual(named, VVV);
  db.setStrategyVenue("nope", { chain: "base", token_address: VVV.address, wallet_id: "u-main" });                // no such row: nothing happens
});

// ── Through the engine ───────────────────────────────────────────────────────
test("the engine, end to end: LONG buys, a second LONG holds, SHORT only closes, and the P&L is from the ledger's cost", async () => {
  const strategy = makeStrategy(db, { symbol: "ETH-USD", leverage: 1, position_size_usd: 20, exchange: "uniswap" });
  db.setStrategyVenue(strategy.id, { chain: "base", token_address: null, wallet_id: "u-main" });
  assert.equal(db.getStrategy(strategy.id).chain, "base");
  const { x, deps, swaps } = venue(strategy.id);
  assert.match(await engine.executeTrade(strategy, "LONG", null, { exchange: x }), /ENTERED LONG 0\.01 ETH @ ~\$2,000 \(1x\)/);
  assert.match(await engine.executeTrade(strategy, "LONG", { signal: "LONG" }, { exchange: x }), /HOLD/);
  assert.equal(swaps.length, 1);
  deps.poolPriceUsd = async () => 2200;
  deps.marketPrice = async () => ({ price: 2200, ageS: 40, fresh: true });
  deps.runSwap = async (_c, a) => { swaps.push(a); return { hash: "0x" + "ee".repeat(32), confirmed: true, spent: a.amountIn, received: a.amountIn * 2200n / 10n ** 12n, quote: {} }; };
  assert.match(await engine.executeTrade(strategy, "SHORT", { signal: "LONG" }, { exchange: x }), /^CLOSED 0\.01 ETH @ ~\$2,200$/);
  assert.equal(swaps.length, 2, "spot only: the SHORT closed and opened nothing");
  const closed = db.getTradeHistory(strategy.id).find(t => t.action.startsWith("CLOSED"));
  assert.equal(closed.pnl, 2);
  assert.equal(await x.getPosition(), null);
});
