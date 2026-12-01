/**
 * lp/tousd.mjs — the way from a token to the chain's dollar token, through Uniswap V3 pools.
 *
 * Used after fees are collected ("Swap all fees to USDC"). It only finds a route and
 * builds the swap; lp/actions.mjs decides when, and signs nothing without the owner.
 *
 *   the dollar token itself     nothing to do
 *   ETH or WETH                 one hop, in the deepest WETH/dollar pool
 *   any other token             its deepest pool against the dollar token, or against
 *                               WETH and then on to the dollar token (one transaction)
 *
 * Among a pair's pools the cheapest fee wins, as long as the pool holds at least 200
 * times the trade of the token being bought; failing that, the deepest pool.
 * Only Uniswap's own V3 factory is asked for pools, so a token that trades only in a
 * V4 pool has no route here and stays as it is.
 *
 * The limit on a swap comes from the pools' own prices (lp/math.mjs `swapOut`), less
 * the owner's limit. A route whose price is far under the market price is refused
 * when a market price is known: that is what a thin or pushed pool looks like.
 */

import { parseAbi, encodePacked, getAddress } from "viem";
import { lpChain, lpClient, NATIVE } from "./chains.mjs";
import { ERC20_ABI } from "./positions.mjs";
import { SWAP_ROUTER_ABI } from "./calls.mjs";
import { swapOut, lessBps } from "./math.mjs";

/** The dollar token fees are swapped to on each chain. */
export const USD_TOKEN = {
  base: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 },
  ethereum: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC", decimals: 6 },
  arbitrum: { address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", symbol: "USDC", decimals: 6 },
  robinhood: { address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", symbol: "USDG", decimals: 6 },
};
export const usdToken = chainKey => { const t = USD_TOKEN[lpChain(chainKey).key]; return { ...t, address: getAddress(t.address) }; };

const FEES = [100, 500, 3000, 10000];
/** A route's price may be this far from the market price, either way, before it is refused. */
export const MAX_UNDER_MARKET = 0.03;
/** A pool holding less than this of the token being bought is not a route. */
const MIN_DEPTH_USD = 500;

const FACTORY_ABI = parseAbi(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"]);
const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
]);
const ROUTER_PATH_ABI = parseAbi([
  "struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }",
  "function exactInput(ExactInputParams params) payable returns (uint256 amountOut)",
]);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const before = (a, b) => BigInt(a) < BigInt(b);          // token0 of a pool is the lower address

/** Every V3 pool of a pair, with its price and how much of `buy` it holds. */
async function poolsOf(client, chain, sell, buy) {
  const addrs = await Promise.all(FEES.map(fee => client.readContract({ address: chain.v3.factory, abi: FACTORY_ABI, functionName: "getPool", args: [sell, buy, fee] }).catch(() => NATIVE)));
  const out = await Promise.all(addrs.map(async (pool, i) => {
    if (!pool || same(pool, NATIVE)) return null;
    try {
      const [slot, active, depth] = await Promise.all([
        client.readContract({ address: pool, abi: POOL_ABI, functionName: "slot0" }),
        client.readContract({ address: pool, abi: POOL_ABI, functionName: "liquidity" }),
        client.readContract({ address: buy, abi: ERC20_ABI, functionName: "balanceOf", args: [pool] }),
      ]);
      // No liquidity at the price it shows: that price is where the last trade left it, and means nothing.
      if (slot[0] === 0n || active === 0n) return null;
      return { pool: getAddress(pool), fee: FEES[i], sqrtPriceX96: slot[0], depth, sell, buy, zeroForOne: before(sell, buy) };
    } catch { return null; }
  }));
  return out.filter(Boolean);
}
const deepest = pools => pools.reduce((best, p) => (!best || p.depth > best.depth ? p : best), null);
/** Room to spare for a trade: the pool holds this many times the trade of what is being bought. */
const ROOM = 200;
/** The cheapest pool with room to spare for a trade of `tradeUsd`, else the deepest. `depthUsd(pool)` is its depth in dollars. */
function choose(pools, depthUsd, tradeUsd) {
  const roomy = pools.filter(p => depthUsd(p) >= Math.max(MIN_DEPTH_USD, tradeUsd * ROOM));
  return roomy.length ? roomy.reduce((best, p) => (!best || p.fee < best.fee || (p.fee === best.fee && p.depth > best.depth) ? p : best), null) : deepest(pools);
}

/**
 * The route for selling `token` on a chain.
 * → { hops: [{ pool, fee, sqrtPriceX96, sell, buy, zeroForOne }], usd, native }   or   { none: "why" }
 * `accept(route)` lets the caller turn a route down (a price far from the market's) so the next best is tried.
 */
export async function findRoute(chainKey, token, deps = {}, amount = 0n, accept = () => true) {
  if (deps.findRoute) return deps.findRoute(chainKey, token, amount);
  const chain = lpChain(chainKey), client = deps.client ?? lpClient(chainKey), usd = usdToken(chainKey);
  const native = !!token.native, sell = native ? chain.weth : getAddress(token.address);
  if (same(sell, usd.address)) return { none: `${token.symbol} is already the dollar token` };
  const mains = await poolsOf(client, chain, chain.weth, usd.address), ref = deepest(mains);       // `ref` prices WETH in dollars
  const dollars = raw => Number(raw) / 10 ** usd.decimals;
  const wethInUsd = raw => (ref ? dollars(swapOut(ref.sqrtPriceX96, ref.zeroForOne, raw, 0)) : 0);
  const mainFor = tradeUsd => choose(mains, p => dollars(p.depth), tradeUsd);
  if (same(sell, chain.weth)) {
    const main = ref && mainFor(wethInUsd(amount));
    if (!main || dollars(main.depth) < MIN_DEPTH_USD) return { none: `there is no WETH/${usd.symbol} pool on ${chain.name} deep enough to swap in` };
    if (!accept({ hops: [main], usd, native })) return { none: `the WETH/${usd.symbol} pool's price on ${chain.name} is far from the market price` };
    return { hops: [main], usd, native };
  }
  const [direct, viaWeth] = await Promise.all([poolsOf(client, chain, sell, usd.address), poolsOf(client, chain, sell, chain.weth)]);
  // Roughly what the trade is worth, from the deepest pool of each kind, to judge which pools have room for it.
  const da = deepest(direct), db = ref ? deepest(viaWeth) : null;
  const tradeUsd = da ? dollars(swapOut(da.sqrtPriceX96, da.zeroForOne, amount, 0)) : db ? wethInUsd(swapOut(db.sqrtPriceX96, db.zeroForOne, amount, 0)) : 0;
  const a = da && choose(direct, p => dollars(p.depth), tradeUsd), b = db && choose(viaWeth, p => wethInUsd(p.depth), tradeUsd);
  const deepEnough = [a && { hops: [a], usd, native, depth: dollars(a.depth) }, b && { hops: [b, mainFor(tradeUsd)], usd, native, depth: wethInUsd(b.depth) }].filter(r => r && r.depth >= MIN_DEPTH_USD);
  if (!deepEnough.length) return { none: `there is no Uniswap V3 pool on ${chain.name} deep enough to swap ${token.symbol} in` };
  const routes = deepEnough.filter(accept);
  if (!routes.length) return { none: `the price in ${token.symbol}'s pools on ${chain.name} is far from the market price` };
  // Both have room: the one that pays more. Otherwise the one with room, or the deeper.
  const roomy = routes.filter(r => r.depth >= tradeUsd * ROOM);
  const best = roomy.length > 1 && amount > 0n ? roomy.reduce((x, y) => (routeOut(y, amount) > routeOut(x, amount) ? y : x)) : roomy[0] ?? routes.reduce((x, y) => (y.depth > x.depth ? y : x));
  return { hops: best.hops, usd, native };
}

/** What `amountIn` pays along a route at the pools' prices now, after their fees. */
export const routeOut = (route, amountIn) => route.hops.reduce((amount, h) => swapOut(h.sqrtPriceX96, h.zeroForOne, amount, h.fee), BigInt(amountIn));

export const routeWords = (route, token) => [token.symbol, ...route.hops.map((h, i) => (i === route.hops.length - 1 ? route.usd.symbol : "WETH"))].join(" → ")
  + ` (${route.hops.map(h => h.fee / 10000 + "%").join(" and ")} pool${route.hops.length > 1 ? "s" : ""})`;

/**
 * Does the route's price agree with the market price of the token?  → null, or why not.
 * Too far under is a thin or pushed pool; too far over is a price that is not real either.
 * No market price: nothing to compare with, so the pools' own price and the owner's limit decide.
 */
export function offMarket(route, token, amountIn, marketUsd) {
  if (!(marketUsd > 0) || amountIn <= 0n) return null;
  const market = Number(amountIn) / 10 ** token.decimals * marketUsd, here = Number(routeOut(route, amountIn)) / 10 ** route.usd.decimals;
  const off = here / market - 1;
  if (off < -MAX_UNDER_MARKET) return `the pool pays ${(-off * 100).toFixed(1)}% less than the market price for ${token.symbol}`;
  if (off > MAX_UNDER_MARKET) return `the pool's price for ${token.symbol} is far above the market price, so it is not a real price`;
  return null;
}

/** The swap as a transaction: `amountIn` of the token, at least `amountOutMinimum` of the dollar token, paid to the owner. */
export function toUsdTx(chainKey, token, route, { amountIn, amountOutMinimum, owner }) {
  const chain = lpChain(chainKey), last = route.hops.at(-1), value = route.native ? amountIn : 0n;
  const label = `Swap ${token.symbol} for ${route.usd.symbol} on ${chain.name}`;
  // The pool that pays out names the owner as recipient: that is how a vault's transaction is recognised on chain.
  const watch = { address: last.pool, event: POOL_ABI[1], args: { recipient: owner } };
  if (route.hops.length === 1) {
    const h = route.hops[0];
    return { to: chain.v3.router, abi: SWAP_ROUTER_ABI, functionName: "exactInputSingle", value, label, watch,
      args: [{ tokenIn: h.sell, tokenOut: h.buy, fee: h.fee, recipient: owner, amountIn, amountOutMinimum, sqrtPriceLimitX96: 0n }] };
  }
  const types = [], values = [];
  route.hops.forEach((h, i) => { if (i === 0) { types.push("address"); values.push(h.sell); } types.push("uint24", "address"); values.push(h.fee, h.buy); });
  return { to: chain.v3.router, abi: ROUTER_PATH_ABI, functionName: "exactInput", value, label, watch,
    args: [{ path: encodePacked(types, values), recipient: owner, amountIn, amountOutMinimum }] };
}

export { lessBps };
