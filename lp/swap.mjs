/**
 * lp/swap.mjs — buy a token with the chain's dollar token, or sell it for the dollar token,
 * through Uniswap V3 pools. Both directions; lp/tousd.mjs only sells.
 *
 * Used by exchanges/uniswap.mjs (a strategy's venue) and scripts/uniswap-swap.mjs (by hand).
 *
 *   quoteSwap   reads the pools and says what a trade would pay. Signs nothing.
 *   routeTx     the swap as one transaction.
 *   runSwap     allowance for the exact amount, then the swap, with a key the app holds or with a
 *               `sender` (a Fast Vault allowed to sign unattended: exchanges/uniswap.mjs `vaultSender`).
 *
 * Everything is an ERC-20: "ETH" is bought and held as WETH, so no ETH is sent with a call.
 *
 * The route is the one lp/tousd.mjs finds for selling the token; buying walks it backwards.
 * Limits, as in the rest of lp/:
 *   - the least accepted comes from the pools' own price, less the caller's limit;
 *   - a pool that holds under THIN times what the trade takes out of it is refused
 *     (the pools' price says nothing about a trade that large);
 *   - a price more than MAX_OFF_MARKET from the market price is refused when one is known
 *     (`marketPrice` gives it with its age; callers pass it only when it is fresh);
 *   - every transaction is run read-only as the owner just before it is signed;
 *   - an allowance is for the exact amount, never unlimited.
 *
 * SWAP_CHAINS lists where strategies may swap. Other chains in lp/chains.mjs work for
 * liquidity positions; add one here only after a swap by hand has been seen on it.
 */

import { parseAbi, encodePacked, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { lpChain, lpClient } from "./chains.mjs";
import { ERC20_ABI } from "./positions.mjs";
import { SWAP_ROUTER_ABI, approveTx } from "./calls.mjs";
import { swapOut, lessBps } from "./math.mjs";
import { findRoute, routeOut, usdToken, MAX_UNDER_MARKET } from "./tousd.mjs";
import * as send from "./send.mjs";

export const SWAP_CHAINS = ["base"];
/** A pool must hold this many times what a trade takes out of it. */
export const THIN = 20n;
export const MAX_OFF_MARKET = MAX_UNDER_MARKET;
/**
 * A market price older than this is not used to judge a pool: it says where the price was, not where it is.
 * Fifteen minutes, because the source was seen 1 to 5.5 minutes behind on 2026-12-02 (its answers are held
 * per address for several minutes), and the check is for a pool 3% or more from reality, not for the last tick.
 */
export const MAX_MARKET_AGE_S = 900;
const LLAMA = { base: "base", ethereum: "ethereum", arbitrum: "arbitrum" };

/**
 * The token's price away from its pool, with its age.  → { price, ageS, fresh } | null (none known, or the source did not answer)
 * The source (DefiLlama) refreshes on its own clock, one to several minutes behind,
 * so every answer carries when it was taken. lp/prices.mjs drops that; it is for showing, this is for judging.
 */
export async function marketPrice(chainKey, token, deps = {}) {
  if (deps.marketPrice) return deps.marketPrice(chainKey, token);
  const prefix = LLAMA[lpChain(chainKey).key];
  if (!prefix) return null;
  try {
    const key = `${prefix}:${token.address.toLowerCase()}`;
    const res = await (deps.fetch ?? fetch)(`https://coins.llama.fi/prices/current/${key}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const coin = Object.entries((await res.json()).coins ?? {}).find(([k]) => k.toLowerCase() === key)?.[1];
    if (!(coin?.price > 0) || !(coin.timestamp > 0)) return null;
    const ageS = Math.max(0, Math.round((deps.now ?? Date.now)() / 1000 - coin.timestamp));
    return { price: coin.price, ageS, fresh: ageS <= MAX_MARKET_AGE_S };
  } catch { return null; }
}

/** The limit used when the caller gives none: 1%. */
export const DEFAULT_SLIPPAGE_BPS = 100;

const POOL_SWAP_EVENT = parseAbi(["event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"])[0];
const ROUTER_PATH_ABI = parseAbi([
  "struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }",
  "function exactInput(ExactInputParams params) payable returns (uint256 amountOut)",
]);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const units = (raw, decimals) => Number(raw) / 10 ** decimals;

export function swapChain(chainKey) {
  const chain = lpChain(chainKey);
  if (!SWAP_CHAINS.includes(chain.key)) throw new Error(`Strategies cannot swap on ${chain.name} yet. Swaps are on: ${SWAP_CHAINS.map(k => lpChain(k).name).join(", ")}.`);
  return chain;
}

/** A selling route walked backwards: the dollar token in, the token out. */
export function reverseRoute(route) {
  return { ...route, native: false, hops: route.hops.slice().reverse().map(h => ({ pool: h.pool, fee: h.fee, sqrtPriceX96: h.sqrtPriceX96, sell: h.buy, buy: h.sell, zeroForOne: !h.zeroForOne })) };
}

/** What `amountIn` pays along the hops with the pools' fees left out: a price, not a quote. */
const noFeeOut = (hops, amountIn) => hops.reduce((a, h) => swapOut(h.sqrtPriceX96, h.zeroForOne, a, 0), BigInt(amountIn));

/**
 * The token's price in dollars from its pools, fees left out.  → number, or throws with the reason there is no route.
 * A million tokens are priced so that a token worth a fraction of a cent still has a price.
 */
export async function poolPriceUsd(chainKey, token, deps = {}) {
  swapChain(chainKey);
  const route = await findRoute(chainKey, token, deps, 0n);
  if (route.none) throw new Error(route.none);
  const many = 10n ** BigInt(token.decimals) * 1_000_000n;
  const price = units(noFeeOut(route.hops, many), route.usd.decimals) / 1_000_000;
  if (!(price > 0)) throw new Error(`${token.symbol}'s pools on ${lpChain(chainKey).name} give no price.`);
  return price;
}

/**
 * What a trade would pay now.
 *   side "buy":  `amountIn` is the dollar token, in its smallest unit; the token comes out.
 *   side "sell": `amountIn` is the token, in its smallest unit; the dollar token comes out.
 * → { ok: true, side, chain, token, usd, tokenIn, tokenOut, hops, amountIn, expectedOut, minOut, slippageBps, price, words }
 *   or { ok: false, reason }
 * `price` is dollars per token for this trade, the pools' fees included.
 */
export async function quoteSwap(chainKey, { token, side, amountIn, slippageBps = DEFAULT_SLIPPAGE_BPS, marketUsd = null }, deps = {}) {
  const no = reason => ({ ok: false, reason });
  let chain;
  try { chain = swapChain(chainKey); } catch (e) { return no(e.message); }
  if (side !== "buy" && side !== "sell") return no(`A swap is a buy or a sell, not "${side}".`);
  amountIn = BigInt(amountIn);
  if (amountIn <= 0n) return no("There is nothing to swap.");
  if (!(slippageBps >= 5 && slippageBps <= 500)) return no("The limit must be between 0.05% and 5%.");
  const usd = usdToken(chainKey), client = deps.client ?? lpClient(chainKey);
  if (same(token.address, usd.address)) return no(`${token.symbol} is the dollar token on ${chain.name}: there is nothing to swap it for.`);
  token = { ...token, address: getAddress(token.address), native: false };

  let selling;
  if (side === "sell") selling = await findRoute(chainKey, token, deps, amountIn);
  else {
    // Roughly how many tokens the dollars buy, so the route is chosen for a trade of that size.
    const first = await findRoute(chainKey, token, deps, 0n);
    if (first.none) return no(first.none);
    const many = 10n ** BigInt(token.decimals) * 1_000_000n, perMany = noFeeOut(first.hops, many);
    if (perMany <= 0n) return no(`${token.symbol}'s pools on ${chain.name} give no price.`);
    selling = await findRoute(chainKey, token, deps, amountIn * many / perMany);
  }
  if (selling.none) return no(selling.none);
  const hops = side === "sell" ? selling.hops : reverseRoute(selling).hops;
  const tokenIn = side === "sell" ? token : usd, tokenOut = side === "sell" ? usd : token;

  // Each pool must hold far more of what it pays out than this trade takes.
  const balanceOf = deps.balanceOf ?? ((address, holder) => client.readContract({ address, abi: ERC20_ABI, functionName: "balanceOf", args: [holder] }));
  let running = amountIn;
  for (const h of hops) {
    running = swapOut(h.sqrtPriceX96, h.zeroForOne, running, h.fee);
    const holds = await balanceOf(h.buy, h.pool);
    if (running * THIN > holds) return no(`The pool this would go through holds too little for a trade this size (it would take more than 1/${THIN} of what the pool holds). Nothing was swapped.`);
  }
  const expectedOut = running;
  if (expectedOut <= 0n) return no("The amount is too small to swap: it would pay nothing.");
  const minOut = lessBps(expectedOut, slippageBps);

  const tokens = units(side === "sell" ? amountIn : expectedOut, token.decimals), dollars = units(side === "sell" ? expectedOut : amountIn, usd.decimals);
  const price = dollars / tokens;
  if (marketUsd > 0) {
    const off = price / marketUsd - 1;
    if (Math.abs(off) > MAX_OFF_MARKET) return no(`${token.symbol} is $${fmt(price)} in its pool on ${chain.name} and $${fmt(marketUsd)} on the market, ${(Math.abs(off) * 100).toFixed(1)}% apart. Nothing was swapped.`);
  }
  const names = [tokenIn.symbol, ...hops.map((h, i) => (i === hops.length - 1 ? tokenOut.symbol : "WETH"))];
  const words = `${names.join(" → ")} (${hops.map(h => h.fee / 10000 + "%").join(" and ")} pool${hops.length > 1 ? "s" : ""})`;
  return { ok: true, side, chain: chain.key, token, usd, tokenIn, tokenOut, hops, amountIn, expectedOut, minOut, slippageBps, price, words };
}
const fmt = n => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : n.toPrecision(4));

/** A quote as one transaction: `amountIn` in, at least `minOut` out, paid to the owner. */
export function routeTx(quote, owner) {
  const chain = lpChain(quote.chain), { hops, amountIn, minOut } = quote, last = hops.at(-1);
  const label = `Swap ${quote.tokenIn.symbol} for ${quote.tokenOut.symbol} on ${chain.name}`;
  const watch = { address: last.pool, event: POOL_SWAP_EVENT, args: { recipient: owner } };
  if (hops.length === 1) {
    const h = hops[0];
    return { to: chain.v3.router, abi: SWAP_ROUTER_ABI, functionName: "exactInputSingle", value: 0n, label, watch,
      args: [{ tokenIn: h.sell, tokenOut: h.buy, fee: h.fee, recipient: owner, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }] };
  }
  const types = ["address"], values = [hops[0].sell];
  for (const h of hops) { types.push("uint24", "address"); values.push(h.fee, h.buy); }
  return { to: chain.v3.router, abi: ROUTER_PATH_ABI, functionName: "exactInput", value: 0n, label, watch,
    args: [{ path: encodePacked(types, values), recipient: owner, amountIn, amountOutMinimum: minOut }] };
}

/** Enough ETH for the network fee, twice over?  Throws with the reason when not. */
async function feeCheck(chainKey, tx, owner, deps) {
  const chain = lpChain(chainKey), client = deps.client ?? lpClient(chainKey);
  const [fee, eth] = await Promise.all([(deps.networkFee ?? send.networkFee)(chainKey, tx, owner, deps), client.getBalance({ address: owner })]);
  if (eth === 0n) throw new Error(`The wallet holds no ETH on ${chain.name} to pay the network fee. Nothing was sent.`);
  if (fee != null && eth < fee * 2n) throw new Error(`The wallet holds too little ETH on ${chain.name} for the network fee (${units(eth, 18).toFixed(6)} ETH, the fee is about ${units(fee, 18).toFixed(6)}). Nothing was sent.`);
}

/**
 * Do a swap with a key the app holds.
 * → { hash, confirmed: true, spent, received, quote, allowanceHash }      spent/received in smallest units, read from the receipt
 *   { hash, confirmed: false, quote, find }                              sent, not seen yet: it may still land. Never send it again.
 *                                                                        A vault's transaction has no hash until it is seen: `hash` is then null
 *                                                                        and `find` says where to look for it (settleSwap).
 * `sender` instead of `key`: { owner, send(chainKey, tx, deps) → { hash, receipt, confirmed } }.
 * Throws when nothing was swapped, saying why. A step that already happened (the allowance) is named in the message.
 * `deps.preview` returns the quote and signs nothing.
 */
export async function runSwap(chainKey, { token, side, amountIn, slippageBps, marketUsd = null, key, sender = null }, deps = {}) {
  const chain = swapChain(chainKey), client = deps.client ?? lpClient(chainKey);
  const owner = getAddress(sender ? sender.owner : privateKeyToAccount(key).address);
  const quote = await (deps.quoteSwap ?? quoteSwap)(chainKey, { token, side, amountIn, slippageBps, marketUsd }, deps);
  if (!quote.ok) throw new Error(quote.reason);
  if (deps.preview) return { preview: true, quote, owner };

  const held = await client.readContract({ address: quote.tokenIn.address, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] });
  if (held < quote.amountIn) throw new Error(`The wallet holds ${units(held, quote.tokenIn.decimals)} ${quote.tokenIn.symbol} on ${chain.name}, less than the ${units(quote.amountIn, quote.tokenIn.decimals)} this swap needs. Nothing was sent.`);

  const dryRun = deps.dryRun ?? send.dryRun;
  const sendTx = sender ? tx => sender.send(chainKey, tx, deps) : tx => (deps.sendWithKey ?? send.sendWithKey)(chainKey, tx, key, deps);
  let allowanceHash = null;
  const allowed = await (deps.allowanceOf ?? send.allowanceOf)(client, quote.tokenIn, owner, chain.v3.router);
  if (allowed < quote.amountIn) {
    const approve = approveTx(chainKey, quote.tokenIn, chain.v3.router, quote.amountIn, owner);
    await dryRun(chainKey, approve, owner, deps);
    await feeCheck(chainKey, approve, owner, deps);
    const a = await sendTx(approve);
    allowanceHash = a.hash;
    if (!a.confirmed) throw new Error(`The allowance was sent${a.hash ? ` (${a.hash})` : ""} and has not been seen on ${chain.name} yet. Nothing was swapped.`);
  }

  const tx = routeTx(quote, owner);
  try {
    await dryRun(chainKey, tx, owner, deps);
    await feeCheck(chainKey, tx, owner, deps);
  } catch (e) {
    throw new Error(allowanceHash ? `${e.message} The allowance for ${quote.tokenIn.symbol} was given (${allowanceHash}) and stays until it is used.` : e.message);
  }
  // Where to look later for a transaction that was signed and has not been seen: the paying pool's Swap to the owner,
  // from this block on, and the owner's transaction count now (used and no Swap = it failed).
  const find = sender ? { pool: quote.hops.at(-1).pool, fromBlock: String(await client.getBlockNumber()), nonce: await client.getTransactionCount({ address: owner }) } : null;
  const sent = await sendTx(tx);
  if (!sent.confirmed) return { hash: sent.hash ?? null, confirmed: false, quote, allowanceHash, find };
  const [netIn, netOut] = await (deps.netChanges ?? send.netChanges)(chainKey, sent.receipt, owner, [quote.tokenIn, quote.tokenOut], deps);
  return { hash: sent.hash, confirmed: true, spent: -netIn, received: netOut, quote, allowanceHash };
}

/**
 * What a swap that was sent earlier did, once it is on chain.  → null (not seen yet) | { failed: true } | { spent, received, hash }
 * With no hash (a vault's transaction that was not seen in time), it is looked for by `find`: the pool's Swap to the owner
 * since `fromBlock`. None there and the owner's transaction count has moved on: it was mined and did nothing.
 */
export async function settleSwap(chainKey, { hash, owner, tokenIn, tokenOut, find = null }, deps = {}) {
  const client = deps.client ?? lpClient(chainKey);
  if (!hash) {
    if (!find) return null;
    const logs = await client.getLogs({ address: find.pool, event: POOL_SWAP_EVENT, args: { recipient: getAddress(owner) }, fromBlock: BigInt(find.fromBlock) }).catch(() => []);
    if (logs.length) hash = logs.at(-1).transactionHash;
    else return (await client.getTransactionCount({ address: getAddress(owner) }).catch(() => find.nonce)) > find.nonce ? { failed: true } : null;
  }
  const receipt = await client.getTransactionReceipt({ hash }).catch(() => null);
  if (!receipt) return null;
  if (receipt.status !== "success") return { failed: true };
  const [netIn, netOut] = await (deps.netChanges ?? send.netChanges)(chainKey, receipt, getAddress(owner), [tokenIn, tokenOut], deps);
  return { spent: -netIn, received: netOut, hash };
}
