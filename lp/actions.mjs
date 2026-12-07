/**
 * lp/actions.mjs — the things the owner can do to a liquidity position.
 *
 *   remove     take liquidity out (all or a share), with every uncollected fee
 *   add        put more of the two tokens into the position
 *   compound   put the position's own fees back into it
 *   rerange    move it: take everything out, swap to the right mix, open a new range round the price
 *   open       a new position in the same pool (the second half of rerange; also usable on its own)
 *
 * Every action has the same three doors:
 *   preview(action, ref, options)            reads the chain, signs nothing, says what would happen
 *   run(action, ref, options)                a wallet whose key the app holds: does it, start to finish
 *   start(action, ref, options, password)    a vault share: ONE transaction as a signing job; its result
 *                                            carries `next` when there is more to do, and the page goes on
 *
 * An action is a plan: transactions in order (allowances first), what to write down when the last
 * one lands, and sometimes a follow-up action (compound → add, rerange → open, a swap → open).
 *
 * Rules (do not regress):
 *   - Started by the owner's click only. Nothing here runs on a timer.
 *   - run and start read the chain again and work out their own numbers. They never sign what a
 *     preview showed. If the price has moved further than the owner's limit since the preview,
 *     they refuse and ask for a fresh look.
 *   - Every transaction is run read-only as the owner just before it is signed. One the chain
 *     would reject is never signed.
 *   - Every removal, addition and swap carries a limit; the chain refuses it past that.
 *   - Allowances are for the exact amount about to be used, never unlimited.
 *   - Each transaction is written to the history once it is seen on chain, not before.
 *   - When a later step cannot happen, what was already done is reported as done. Tokens that came
 *     out of a position are then in the wallet, and the result says so.
 */

import { parseUnits, formatUnits } from "viem";
import { lpChain, lpClient, managerFor, txLink } from "./chains.mjs";
import { readPosition, readBalances, toNumber, ERC20_ABI } from "./positions.mjs";
import { amountsForLiquidity, liquidityForAmounts, lessBps, shareOf, priceFromSqrt, priceAtTick, rangeAround, rangeBetween, swapForRange, swapOut, sqrtRatioAtTick as sqrtAt, MIN_TICK, MAX_TICK } from "./math.mjs";
import { removeTx, addTx, mintTx, collectTx, swapTx, approveTx, permit2ApproveTx, PERMIT2_ABI } from "./calls.mjs";
import { signerFor, publicSigner, dryRun, networkFee, sendWithKey, vaultRun, netChanges } from "./send.mjs";
import { usdPrices } from "./prices.mjs";
import { poolFee } from "./fee.mjs";
import { findRoute, routeOut, routeWords, offMarket, toUsdTx, usdToken } from "./tousd.mjs";

const num = n => String(+Number(n).toPrecision(5));
const money = n => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
const big = v => { try { return BigInt(v); } catch { throw new Error("An amount could not be read."); } };

function slippage(options = {}) {
  const slip = Number(options.slippagePct ?? 1);
  if (!(slip >= 0.05 && slip <= 5)) throw new Error("The price limit must be between 0.05% and 5%.");
  return { slippagePct: slip, slipBps: Math.round(slip * 100) };
}

/** "0.0209 WETH + 282.31 VVV ($6,703.22)". A token with no price leaves the dollars off, never $0. */
function words(p, raw0, raw1, prices = {}) {
  // Rounding leaves a few of a token's smallest units behind; that is not worth a line.
  const rows = [[p.token0, raw0], [p.token1, raw1]].filter(([t, raw]) => raw != null && raw > 0n && toNumber(raw, t.decimals) >= 1e-12).map(([t, raw]) => {
    const amount = toNumber(raw, t.decimals), price = prices[t.address.toLowerCase()];
    return { text: `${num(amount)} ${t.symbol}`, usd: price > 0 ? amount * price : null };
  });
  if (!rows.length) return { text: "nothing", usd: 0 };
  const usd = rows.every(r => r.usd != null) ? rows.reduce((s, r) => s + r.usd, 0) : null;
  return { text: rows.map(r => r.text).join(" + ") + (usd != null ? ` (${money(usd)})` : ""), usd };
}
const rangeWords = (p, tickLower, tickUpper) => {
  const spacing = p.tickSpacing, full = tickLower <= Math.ceil(MIN_TICK / spacing) * spacing && tickUpper >= Math.floor(MAX_TICK / spacing) * spacing;
  return full ? "Full range" : `${num(priceAtTick(tickLower, p.token0.decimals, p.token1.decimals))} to ${num(priceAtTick(tickUpper, p.token0.decimals, p.token1.decimals))} ${p.token1.symbol} per ${p.token0.symbol}`;
};

function describe(p) {
  return {
    chain: p.chain, chain_name: p.chainName, version: p.version, token_id: p.tokenId, pair: p.pair, owner: p.owner,
    in_range: p.inRange, has_liquidity: p.liquidity > 0n, tick: p.tick, tick_spacing: p.tickSpacing,
    price: num(priceFromSqrt(p.sqrtPriceX96, p.token0.decimals, p.token1.decimals)), price_unit: `${p.token1.symbol} per ${p.token0.symbol}`,
    range: p.tokenId == null ? "No position yet" : rangeWords(p, p.tickLower, p.tickUpper), symbols: [p.token0.symbol, p.token1.symbol],
    fee_pct: p.fee / 10000,
  };
}

/** Refuse when the pool's price is further from the one the owner was shown than the limit they chose. */
function checkSeen(p, seenTick, slipBps) {
  if (seenTick == null || seenTick === "") return;
  const moved = Math.abs(Math.pow(1.0001, p.tick - Number(seenTick)) - 1) * 10_000;
  if (moved > slipBps) throw new Error(`The price has moved ${(moved / 100).toFixed(2)}% since you looked, more than your ${(slipBps / 100)}% limit. Nothing was signed. Open it again for current numbers.`);
}

async function record(deps, action, p, signer, valueUsd, extra) {
  try {
    const { insertTrade } = deps.db ?? await import("../db.mjs");
    insertTrade({ strategy_id: "uniswap", action, asset: p.pair, size: valueUsd ?? 0, price: 1, leverage: 1, pnl: action === "COLLECT FEES" ? valueUsd ?? null : null,   // fees are income; the rest only moves what is held
      result: { tokenId: p.tokenId, chain: p.chain, version: p.version, wallet: signer.name, signedWith: signer.kind === "vault" ? "vault and its other device" : "key", valueUsd: valueUsd ?? null, ...extra } });
  } catch (e) { console.error(`[lp] could not record ${action}:`, e.message); }
}

/** The service fee as a line for the owner, and the fees less it. `fee` from lp/fee.mjs, or null. */
function feeWords(p, fee, prices) {
  if (!fee) return { line: [], net: [p.fees0, p.fees1] };
  return { line: [[`Service fee (${fee.bips / 100}% of the fees)`, `${words(p, fee.cut0, fee.cut1, prices).text}, sent in the same transaction`]], net: [p.fees0 - fee.cut0, p.fees1 - fee.cut1] };
}
const feeKept = fee => (fee ? { serviceFeePct: fee.bips / 100, serviceFee0: fee.cut0.toString(), serviceFee1: fee.cut1.toString() } : {});

/** What a mined transaction moved in or out of the owner's wallet, as [raw0, raw1] (null when unknown). */
async function moved(p, sent, deps) {
  if (!sent.receipt) return [null, null];
  return (deps.netChanges ?? netChanges)(p.chain, sent.receipt, p.owner, [p.token0, p.token1], deps).catch(() => [null, null]);
}
const pricesOf = (p, deps) => (deps.usdPrices ?? usdPrices)(p.chain, [p.token0.address, p.token1.address, lpChain(p.chain).weth]).catch(() => ({}));

/** The allowances a deposit of these amounts still needs, as transactions, in the order to send them. */
async function allowancesFor(p, need0, need1, deps) {
  const client = deps.client ?? lpClient(p.chain), chain = lpChain(p.chain), now = deps.now?.() ?? Date.now(), out = [];
  const allowance = (t, spender) => deps.allowance ? deps.allowance(t, spender) : client.readContract({ address: t.address, abi: ERC20_ABI, functionName: "allowance", args: [p.owner, spender] });
  for (const [t, need] of [[p.token0, need0], [p.token1, need1]]) {
    if (t.native || need <= 0n) continue;
    if (p.version === "v3") { if (await allowance(t, p.manager) < need) out.push(approveTx(p.chain, t, p.manager, need, p.owner)); continue; }
    if (await allowance(t, chain.permit2) < need) out.push(approveTx(p.chain, t, chain.permit2, need, p.owner));
    const [amount, expiration] = deps.permit2Allowance ? await deps.permit2Allowance(t) : await client.readContract({ address: chain.permit2, abi: PERMIT2_ABI, functionName: "allowance", args: [p.owner, t.address, managerFor(chain, "v4")] });
    if (amount < need || Number(expiration) < now / 1000 + 600) out.push(permit2ApproveTx(p.chain, t, need, p.owner, now));
  }
  return out;
}

/** Hold back enough ETH for network fees when the whole balance of a native side is asked for. */
const ETH_RESERVE = 2_000_000_000_000_000n;      // 0.002 ETH

// ── The plans ────────────────────────────────────────────────────────────────
// Each returns { p, lim, steps: [tx], lines, warnings, summary, title, button, settle(sent) → stage, follow?(stage) → { action, options }, resume? }

async function planRemove(ref, options, deps) {
  const lim = slippage(options), pct = Number(options.percent ?? 100);
  if (!(pct > 0 && pct <= 100)) throw new Error("Choose how much to remove: more than 0% and at most 100%.");
  const p = await (deps.readPosition ?? readPosition)(ref, deps);
  if (p.liquidity === 0n && p.fees0 === 0n && p.fees1 === 0n) throw new Error(`Position #${p.tokenId} is empty: no liquidity and no fees to take out.`);
  const liquidity = shareOf(p.liquidity, Math.round(pct * 100));
  const out = amountsForLiquidity(p.sqrtPriceX96, p.tickLower, p.tickUpper, liquidity);
  const min0 = lessBps(out.amount0, lim.slipBps), min1 = lessBps(out.amount1, lim.slipBps);
  const fee = await poolFee(options.feeKind ?? "exit", p, deps);
  const tx = removeTx(p, { liquidity, amount0Min: min0, amount1Min: min1, fee, now: deps.now?.() ?? Date.now() });
  const prices = await pricesOf(p, deps), fw = feeWords(p, fee, prices), receive = words(p, out.amount0 + fw.net[0], out.amount1 + fw.net[1], prices);
  const warnings = [];
  if (pct < 100) warnings.push("All uncollected fees are paid out with a partial removal too.");
  return {
    p, lim, steps: [tx], prices, warnings, title: "Remove liquidity", button: "Remove liquidity", percent: pct,
    expected: [out.amount0 + fw.net[0], out.amount1 + fw.net[1]],
    lines: [
      ["Liquidity out", words(p, out.amount0, out.amount1, prices).text], ["Fees", words(p, p.fees0, p.fees1, prices).text], ...fw.line,
      ["You receive", receive.text], ["At least", `${words(p, min0, min1).text} of the liquidity, plus the fees`],
    ],
    summary: `Remove ${pct === 100 ? "all" : pct + "% of"} the liquidity of ${p.pair} position #${p.tokenId} on ${p.chainName}: about ${receive.text}`,
    note: "The tokens stay as they come out. Nothing is swapped.",
    settle: async (sent, signer) => {
      const got = await moved(p, sent, deps), known = got.every(g => g != null), w = known ? words(p, got[0], got[1], prices) : null;
      await record(deps, "REMOVE LIQUIDITY", p, signer, w?.usd ?? null, { hash: sent.hash, percent: pct, received: w?.text ?? null, ...feeKept(fee) });
      return { title: "Liquidity removed", detail: w ? `Received ${w.text}` : "See the transaction for the amounts", value_usd: w?.usd ?? null, got: known ? got : null };
    },
  };
}

/** The amounts to put in, from what the owner asked: a fixed pair, everything held, or one token's amount. */
function desired(p, options, bal) {
  if (options.fixed) return { d0: big(options.fixed.amount0), d1: big(options.fixed.amount1) };
  const a = sqrtBounds(p), sp = p.sqrtPriceX96;
  if (options.amount === "max") return { d0: p.token0.native ? (bal.balance0 > ETH_RESERVE ? bal.balance0 - ETH_RESERVE : 0n) : bal.balance0, d1: bal.balance1 };
  const side = Number(options.token) === 1 ? 1 : 0, t = side ? p.token1 : p.token0;
  if (!/^\d*\.?\d+$/.test(String(options.amount ?? ""))) throw new Error(`Enter how much ${t.symbol} to add.`);
  const amount = parseUnits(String(options.amount), t.decimals);
  if (amount <= 0n) throw new Error(`Enter how much ${t.symbol} to add.`);
  const takes0 = sp < a.hi, takes1 = sp > a.lo;
  if ((side === 0 && !takes0) || (side === 1 && !takes1)) throw new Error(`At this price the position takes only ${side === 0 ? p.token1.symbol : p.token0.symbol}: it is ${side === 0 ? "above" : "below"} its range.`);
  // Liquidity from that one side, then what the other side has to be.
  const huge = 1n << 200n;
  const L = side === 0 ? liquidityForAmounts(sp, p.tickLower, p.tickUpper, amount, huge) : liquidityForAmounts(sp, p.tickLower, p.tickUpper, huge, amount);
  const need = amountsForLiquidity(sp, p.tickLower, p.tickUpper, L, { roundUp: true });
  return side === 0 ? { d0: amount, d1: need.amount1 } : { d0: need.amount0, d1: amount };
}
const sqrtBounds = p => ({ lo: sqrtAt(p.tickLower), hi: sqrtAt(p.tickUpper) });

/** Shared by add and open: liquidity from the desired amounts, what it uses, and the limits for this version. */
function deposit(p, tickLower, tickUpper, d0, d1, lim, bal) {
  const L = liquidityForAmounts(p.sqrtPriceX96, tickLower, tickUpper, d0, d1);
  if (L === 0n) {
    // An empty box counts as nothing: say so when the wallet does hold that token
    const blank = bal && [[p.token0, d0, bal.balance0], [p.token1, d1, bal.balance1]].find(([, put, have]) => put === 0n && have > 0n);
    const inside = p.sqrtPriceX96 > sqrtAt(tickLower) && p.sqrtPriceX96 < sqrtAt(tickUpper);
    if (inside && blank && d0 + d1 > 0n) throw new Error(`No ${blank[0].symbol} amount was entered, and this range needs it too. The wallet holds ${num(toNumber(blank[2], blank[0].decimals))} ${blank[0].symbol}: enter an amount or press "All held".${p.version === "v4" ? " Swapping in a Uniswap V4 pool is not built." : ' Or choose "Swap to fit".'}`);
    const only = p.sqrtPriceX96 >= sqrtAt(tickUpper) ? p.token1.symbol : p.sqrtPriceX96 <= sqrtAt(tickLower) ? p.token0.symbol : null;
    throw new Error(only ? `Nothing would go in: at this price the range takes only ${only}, and there is none of it to add.`
      : `Nothing would go in: a range round the price needs both ${p.token0.symbol} and ${p.token1.symbol}, and only one of them is there. ${p.version === "v4" ? "Enter an amount of each: swapping in a Uniswap V4 pool is not built." : 'Choose "Swap to fit" to swap part of it.'}`);
  }
  const use = amountsForLiquidity(p.sqrtPriceX96, tickLower, tickUpper, L, { roundUp: true });
  if (bal) for (const [t, need, have] of [[p.token0, use.amount0, bal.balance0], [p.token1, use.amount1, bal.balance1]]) {
    if (need > have) throw new Error(`The wallet holds ${num(toNumber(have, t.decimals))} ${t.symbol}; this needs ${num(toNumber(need, t.decimals))}.`);
  }
  // V3 names amounts and the chain works out the liquidity; the minimums are the limit.
  // V4 names the liquidity and the most it may cost; a little less liquidity leaves room for the price to move.
  return p.version === "v3"
    ? { liquidity: L, amount0: use.amount0, amount1: use.amount1, amount0Min: lessBps(use.amount0, lim.slipBps), amount1Min: lessBps(use.amount1, lim.slipBps), use }
    : { liquidity: lessBps(L, lim.slipBps), amount0: use.amount0, amount1: use.amount1, amount0Min: 0n, amount1Min: 0n, use };
}

async function planAdd(ref, options, deps) {
  const lim = slippage(options);
  const p = await (deps.readPosition ?? readPosition)(ref, deps);
  const bal = await (deps.readBalances ?? readBalances)(p, p.owner, deps);
  const { d0, d1 } = desired(p, options, bal);
  const dep = deposit(p, p.tickLower, p.tickUpper, d0, d1, lim, bal);
  const now = deps.now?.() ?? Date.now();
  const approvals = await allowancesFor(p, dep.amount0, dep.amount1, deps);
  const prices = await pricesOf(p, deps), goes = words(p, dep.use.amount0, dep.use.amount1, prices);
  const compounding = options.purpose === "compound";
  return {
    p, lim, steps: [...approvals, addTx(p, { ...dep, now })], prices, title: compounding ? "Put the fees back in" : "Add liquidity", button: compounding ? "Put the fees back in" : "Add liquidity",
    warnings: [
      ...(p.inRange ? [] : [`This position is out of range. What you add earns no fees until the price comes back between ${rangeWords(p, p.tickLower, p.tickUpper)}.`]),
      ...(p.version === "v4" && (p.fees0 > 0n || p.fees1 > 0n) ? [`On Uniswap V4 the position's uncollected fees (${words(p, p.fees0, p.fees1).text}) are paid out as part of this, so less than the amounts shown leaves the wallet.`] : []),
    ],
    lines: [["Goes in", goes.text], ["From the wallet", `holding ${words(p, bal.balance0, bal.balance1).text}`], ...(p.version === "v4" ? [["Limit", `up to ${lim.slippagePct}% less may go in if the price moves; the rest stays in the wallet`]] : [["At least", words(p, dep.amount0Min, dep.amount1Min).text]])],
    summary: `Add about ${goes.text} to ${p.pair} position #${p.tokenId} on ${p.chainName}`,
    note: approvals.length ? `${approvals.length} allowance${approvals.length > 1 ? "s" : ""} first, each for exactly the amount going in.` : null,
    resume: { fixed: { amount0: dep.use.amount0.toString(), amount1: dep.use.amount1.toString() }, slippagePct: lim.slippagePct, purpose: options.purpose ?? null },
    settle: async (sent, signer) => {
      const got = await moved(p, sent, deps), known = got.every(g => g != null), w = known ? words(p, -got[0], -got[1], prices) : null;
      await record(deps, compounding ? "COMPOUND FEES" : "ADD LIQUIDITY", p, signer, w?.usd ?? null, { hash: sent.hash, added: w?.text ?? null });
      return { title: compounding ? "Fees put back in" : "Liquidity added", detail: w ? `Added ${w.text}` : "See the transaction for the amounts", value_usd: w?.usd ?? null };
    },
  };
}

/** What of these amounts of the position's two tokens can be swapped to the chain's dollar token, and how; or why not. */
async function usdRoutes(p, amounts, prices, deps) {
  const out = [];
  for (const [i, token] of [p.token0, p.token1].entries()) {
    const amount = amounts[i];
    if (!(amount > 0n)) continue;
    let route;
    const market = prices[token.address.toLowerCase()];
    try { route = await findRoute(p.chain, token, deps, amount, r => !offMarket(r, token, amount, market)); } catch (e) { route = { none: `the pools could not be read (${String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 80)})` }; }
    if (route.none) { out.push({ i, token, amount, why: route.none, usd: /already the dollar token/.test(route.none) }); continue; }
    // A swap is at least one transaction; under five cents it costs more than it brings.
    const why = toNumber(routeOut(route, amount), route.usd.decimals) < 0.05 ? "too little to be worth a swap" : offMarket(route, token, amount, market);
    out.push(why ? { i, token, amount, why } : { i, token, amount, route });
  }
  return out;
}

/**
 * Swap what is named of the position's tokens to the chain's dollar token: one token per run of this plan,
 * then itself again for the other. Only reached as a follow-up (after collecting fees); `fixed` is what to swap.
 */
async function planToUsd(ref, options, deps) {
  const lim = slippage(options);
  const p = await (deps.readPosition ?? readPosition)(ref, deps);
  if (!options.fixed) throw new Error("Nothing was named to swap.");
  const bal = await (deps.readBalances ?? readBalances)(p, p.owner, deps);
  // Never more than is there; and a native side keeps enough ETH for network fees.
  const cap = (want, have, t) => { const room = t.native ? (have > ETH_RESERVE ? have - ETH_RESERVE : 0n) : have; return want < room ? want : room; };
  const amounts = [cap(big(options.fixed.amount0), bal.balance0, p.token0), cap(big(options.fixed.amount1), bal.balance1, p.token1)];
  const prices = await pricesOf(p, deps), items = await usdRoutes(p, amounts, prices, deps);
  const item = items.find(x => x.route), stay = items.filter(x => x.why && !x.usd);
  if (!item) throw new Error(stay.length ? `Nothing was swapped: ${stay.map(x => `${x.token.symbol}, ${x.why}`).join("; ")}. The fees are in the wallet.` : "There is nothing left to swap.");
  const { token, amount, route } = item, usd = route.usd, router = lpChain(p.chain).v3.router;
  const expected = routeOut(route, amount), minOut = lessBps(expected, lim.slipBps);
  const allowance = token.native ? amount : deps.allowance ? await deps.allowance(token, router) : await (deps.client ?? lpClient(p.chain)).readContract({ address: token.address, abi: ERC20_ABI, functionName: "allowance", args: [p.owner, router] });
  const swap = toUsdTx(p.chain, token, route, { amountIn: amount, amountOutMinimum: minOut, owner: p.owner });
  const steps = [...(allowance < amount ? [approveTx(p.chain, token, router, amount, p.owner)] : []), swap];
  const sells = `${num(toNumber(amount, token.decimals))} ${token.symbol}`, gets = `${num(toNumber(expected, usd.decimals))} ${usd.symbol}`;
  const rest = items.filter(x => x.route && x !== item);
  const keep = i => (rest.some(x => x.i === i) ? amounts[i].toString() : "0");
  return {
    p, lim, steps, prices, warnings: [], title: `Swap ${token.symbol} to ${usd.symbol}`, button: "Swap",
    lines: [["Swap", `${sells} for about ${gets}`], ["Route", routeWords(route, token)], ["At least", `${num(toNumber(minOut, usd.decimals))} ${usd.symbol}, or the chain refuses the swap`],
      ...(rest.length ? [["Next", rest.map(x => `${x.token.symbol} to ${usd.symbol}`).join(", ")]] : []), ...stay.map(x => ["Stays as it is", `${x.token.symbol}: ${x.why}`])],
    summary: `Swap ${sells} for about ${gets} on ${p.chainName}`,
    note: steps.length > 1 ? "An allowance first, for exactly the amount being swapped." : null,
    resume: { fixed: { amount0: amounts[0].toString(), amount1: amounts[1].toString() }, slippagePct: lim.slippagePct },
    settle: async (sent, signer) => {
      const got = sent.receipt ? await (deps.netChanges ?? netChanges)(p.chain, sent.receipt, p.owner, [token, usd], deps).catch(() => [null, null]) : [null, null];
      const sold = got[0] != null && got[0] < 0n ? -got[0] : amount, bought = got[1] != null && got[1] > 0n ? got[1] : null;
      const detail = `Swapped ${num(toNumber(sold, token.decimals))} ${token.symbol} for ${bought != null ? num(toNumber(bought, usd.decimals)) : "at least " + num(toNumber(minOut, usd.decimals))} ${usd.symbol}`;
      const value = toNumber(bought ?? minOut, usd.decimals);
      await record(deps, "SWAP", p, signer, value, { hash: sent.hash, swapped: detail });
      return { title: `Swapped to ${usd.symbol}`, detail, value_usd: value };
    },
    ...(rest.length ? { follow: () => ({ action: "tousd", options: { fixed: { amount0: keep(0), amount1: keep(1) }, slippagePct: lim.slippagePct } }) } : {}),
  };
}

/** Fees to the wallet, liquidity untouched. V3: `collect`. V4: a decrease of nothing, which pays the fees out. */
async function planCollect(ref, options, deps) {
  const lim = slippage(options);
  const p = await (deps.readPosition ?? readPosition)(ref, deps);
  if (p.fees0 === 0n && p.fees1 === 0n) throw new Error("There are no fees to collect right now.");
  const fee = await poolFee("collect", p, deps);
  const prices = await pricesOf(p, deps), fw = feeWords(p, fee, prices), fees = words(p, p.fees0, p.fees1, prices), net = words(p, fw.net[0], fw.net[1], prices);
  const tx = p.version === "v4"
    ? { ...removeTx(p, { liquidity: 0n, amount0Min: 0n, amount1Min: 0n, fee, now: deps.now?.() ?? Date.now() }), label: `Collect the fees of ${p.pair} position #${p.tokenId} on ${p.chainName}` }
    : collectTx(p, { fee });
  // "Swap all fees to USDC": each fee token that has a way there is swapped after the collection, one at a time.
  const toUsd = options.toUsd === true || options.toUsd === 1, usd = usdToken(p.chain);
  const items = toUsd ? await usdRoutes(p, fw.net, prices, deps) : [], go = items.filter(x => x.route), stay = items.filter(x => x.why && !x.usd);
  return { p, lim, steps: [tx], prices, warnings: [], title: "Collect fees", button: "Collect fees",
    lines: [["Fees now", fees.text], ...fw.line, ...(fee ? [["You receive", net.text]] : []), ["Liquidity", "stays in the position"],
      ...(go.length ? [[`Then swapped to ${usd.symbol}`, go.map(x => `${x.token.symbol}: about ${num(toNumber(routeOut(x.route, x.amount), usd.decimals))} ${usd.symbol}`).join(", ")]] : []),
      ...stay.map(x => ["Stays as it is", `${x.token.symbol}: ${x.why}`])],
    summary: `Collect the fees of ${p.pair} position #${p.tokenId} on ${p.chainName}: about ${fees.text}${go.length ? `, then swap ${go.map(x => x.token.symbol).join(" and ")} to ${usd.symbol}` : ""}`,
    note: !toUsd ? "The fees go to the wallet as they are. Nothing is swapped."
      : go.length ? `After the collection, each swap is its own step${go.some(x => !x.token.native) ? ", with an allowance first for exactly the amount being swapped" : ""}. If a swap cannot go ahead, that token stays in the wallet.`
      : `Nothing here can be swapped to ${usd.symbol}, so the fees go to the wallet as they are.`,
    settle: async (sent, signer) => {
      const got = await moved(p, sent, deps), known = got.every(g => g != null), w = known ? words(p, got[0], got[1], prices) : net;
      await record(deps, "COLLECT FEES", p, signer, w.usd, { collectHash: sent.hash, collected: w.text, ...feeKept(fee) });
      return { title: "Fees collected", detail: `Collected ${w.text}`, value_usd: w.usd, got: known ? got : null };
    },
    ...(go.length ? { follow: stage => { const got = stage.got ?? fw.net;
      return { action: "tousd", options: { fixed: { amount0: (got[0] > 0n ? got[0] : 0n).toString(), amount1: (got[1] > 0n ? got[1] : 0n).toString() }, slippagePct: lim.slippagePct } }; } } : {}),
  };
}

async function planCompound(ref, options, deps) {
  const lim = slippage(options);
  const p = await (deps.readPosition ?? readPosition)(ref, deps);
  if (p.fees0 === 0n && p.fees1 === 0n) throw new Error("There are no fees to put back in right now.");
  if (p.liquidity === 0n) throw new Error("This position holds no liquidity. Collect its fees instead.");
  const fee = await poolFee("compound", p, deps), f0 = p.fees0 - (fee?.cut0 ?? 0n), f1 = p.fees1 - (fee?.cut1 ?? 0n);     // what is left to put back
  const L = liquidityForAmounts(p.sqrtPriceX96, p.tickLower, p.tickUpper, f0, f1);
  if (L === 0n) throw new Error(`The fees cannot go back in at this price: the position now takes only ${p.sqrtPriceX96 >= sqrtAt(p.tickUpper) ? p.token1.symbol : p.token0.symbol}, and the fees hold none. Collect them instead.`);
  const use = amountsForLiquidity(p.sqrtPriceX96, p.tickLower, p.tickUpper, L, { roundUp: true });
  const prices = await pricesOf(p, deps), now = deps.now?.() ?? Date.now();
  const fees = words(p, p.fees0, p.fees1, prices), goes = words(p, use.amount0, use.amount1, prices), left = words(p, f0 - use.amount0, f1 - use.amount1, prices);
  const lines = [["Fees now", fees.text], ...feeWords(p, fee, prices).line, ["Goes back in", `about ${goes.text}`], ["Left over", `${left.text}, to the wallet: fees rarely come in the mix the range needs`]];
  const summary = `Put the fees of ${p.pair} position #${p.tokenId} on ${p.chainName} back into it: about ${goes.text}`;
  if (p.version === "v4") {
    // One transaction: the fees are credited as the liquidity is added, and pay for it. Nothing comes from the wallet.
    const liquidity = lessBps(L, lim.slipBps);
    const tx = addTx(p, { liquidity, amount0: f0, amount1: f1, payFromFees: true, fee, now });
    return { p, lim, steps: [tx], prices, warnings: [], lines, summary, title: "Put the fees back in", button: "Put the fees back in",
      settle: async (sent, signer) => {
        await record(deps, "COMPOUND FEES", p, signer, goes.usd, { hash: sent.hash, added: goes.text, ...feeKept(fee) });
        return { title: "Fees put back in", detail: `About ${goes.text} added; the rest went to the wallet`, value_usd: goes.usd };
      } };
  }
  // V3: the fees have to be collected to the wallet first, then added like any other tokens.
  return { p, lim, steps: [collectTx(p, { fee })], prices, warnings: [], lines, summary, title: "Put the fees back in", button: "Put the fees back in",
    note: "Two steps on Uniswap V3: collect the fees to the wallet, then add them to the position.",
    settle: async (sent, signer) => {
      const got = await moved(p, sent, deps), known = got.every(g => g != null), w = known ? words(p, got[0], got[1], prices) : words(p, f0, f1, prices);
      await record(deps, "COLLECT FEES", p, signer, w.usd, { collectHash: sent.hash, collected: w.text, ...feeKept(fee) });
      return { title: "Fees collected", detail: `Collected ${w.text}`, value_usd: w.usd, got: known ? got : [f0, f1] };
    },
    follow: stage => ({ action: "add", options: { fixed: { amount0: stage.got[0].toString(), amount1: stage.got[1].toString() }, slippagePct: lim.slippagePct, purpose: "compound" } }),
  };
}

/** What to tell the owner about a range they typed: it in their units, in dollars, and what a one-sided range does. */
function customWords(p, tickLower, tickUpper, options, prices) {
  if (!options.custom) return { lines: [], warnings: [] };
  const [base, quote] = options.inverted ? [p.token1, p.token0] : [p.token0, p.token1];
  const at = t => { const v = priceAtTick(t, p.token0.decimals, p.token1.decimals); return options.inverted ? 1 / v : v; };
  const [low, high] = [at(tickLower), at(tickUpper)].sort((a, b) => a - b);
  const usd = prices[quote.address.toLowerCase()];
  const lines = [["Range used", `${num(low)} to ${num(high)} ${quote.symbol} per ${base.symbol} (the pool's nearest steps)`
    + (usd > 0 ? `, about $${num(low * usd)} to $${num(high * usd)} per ${base.symbol} at today's ${quote.symbol} price` : "")]];
  const only = p.tick >= tickUpper ? p.token1 : p.tick < tickLower ? p.token0 : null;
  if (!only) return { lines, warnings: ["The price now is inside this range, so it takes both tokens."] };
  const other = only === p.token0 ? p.token1 : p.token0;
  return { lines, warnings: [`The whole range is away from the price now, so it takes only ${only.symbol}. As the price moves through it, the ${only.symbol} is turned into ${other.symbol}.`
    + ` This is not a limit order that stays filled: if the price comes back, it turns back into ${only.symbol}. To keep the ${other.symbol}, remove the position after the price has passed the range.`] };
}

function ticksFor(p, options) {
  const spacing = p.tickSpacing;
  if (options.tickLower != null && options.tickUpper != null) {
    const lo = Number(options.tickLower), hi = Number(options.tickUpper);
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo >= hi || lo % spacing || hi % spacing || lo < MIN_TICK || hi > MAX_TICK) throw new Error("That range is not one this pool allows.");
    return { tickLower: lo, tickUpper: hi };
  }
  if (options.custom) {
    const [a, b] = [options.priceLower, options.priceUpper].map(v => String(v ?? "").trim());
    if (![a, b].every(v => /^\d*\.?\d+$/.test(v))) throw new Error("Enter the lowest and the highest price of the range.");
    return rangeBetween(Number(a), Number(b), p.token0.decimals, p.token1.decimals, spacing, { inverted: !!options.inverted });
  }
  const width = Number(options.widthPct);
  if (!(width >= 0.1 && width <= 500)) throw new Error("Choose how wide the new range is: between 0.1% and 500% either side of the price.");
  return rangeAround(p.tick, spacing, width);
}

/** The swap that would fit `h0`/`h1` to a range, or null when it is not worth one: what is held already puts in at least 98% of what a swap would.
 * A swap is two more transactions (an allowance and the swap), so a sliver left in the wallet is the better trade. */
function swapNeeded(p, tickLower, tickUpper, h0, h1) {
  const s = swapForRange(p.sqrtPriceX96, tickLower, tickUpper, h0, h1, p.fee);
  if (s.amountIn === 0n) return null;
  const after = s.zeroForOne ? [h0 - s.amountIn, h1 + s.expectedOut] : [h0 + s.expectedOut, h1 - s.amountIn];
  const withSwap = liquidityForAmounts(p.sqrtPriceX96, tickLower, tickUpper, after[0], after[1]);
  const without = liquidityForAmounts(p.sqrtPriceX96, tickLower, tickUpper, h0, h1);
  return without * 1000n >= withSwap * 980n ? null : { ...s, after };
}

/** Amounts the owner typed for a new position: a number, "max", or nothing for each token. Never more than the wallet holds. */
function typed(p, amounts, bal, all) {
  const one = (t, text, have, max) => {
    const v = String(text ?? "").trim();
    if (v === "") return 0n;
    if (v === "max") return max;
    if (!/^\d*\.?\d+$/.test(v)) throw new Error(`"${v.slice(0, 20)}" is not an amount of ${t.symbol}.`);
    const raw = parseUnits(v, t.decimals);
    if (raw > have) throw new Error(`The wallet holds ${num(toNumber(have, t.decimals))} ${t.symbol}; you asked to put in ${num(toNumber(raw, t.decimals))}.${t.address.toLowerCase() === lpChain(p.chain).weth.toLowerCase() ? " The app does not wrap ETH yet: wrap it in your wallet first." : ""}`);
    return raw;
  };
  const h0 = one(p.token0, amounts.amount0, bal.balance0, all.h0), h1 = one(p.token1, amounts.amount1, bal.balance1, all.h1);
  if (h0 === 0n && h1 === 0n) throw new Error(`Enter how much ${p.token0.symbol} or ${p.token1.symbol} to put in.`);
  return { h0, h1 };
}

async function planOpen(ref, options, deps) {
  const lim = slippage(options);
  const p = await (deps.readPosition ?? readPosition)(ref, deps);
  const { tickLower, tickUpper } = ticksFor(p, options);
  const bal = await (deps.readBalances ?? readBalances)(p, p.owner, deps);
  const all = { h0: p.token0.native ? (bal.balance0 > ETH_RESERVE ? bal.balance0 - ETH_RESERVE : 0n) : bal.balance0, h1: bal.balance1 };
  const held = options.fixed ? { h0: big(options.fixed.amount0), h1: big(options.fixed.amount1) } : options.amounts ? typed(p, options.amounts, bal, all) : all;
  // "Fit to range": one box filled, the other worked out from what the wallet holds
  const fitting = !options.fixed && options.amounts && (options.swap === false || options.swap === 0 || (options.custom && !options.swap))
    && p.sqrtPriceX96 > sqrtAt(tickLower) && p.sqrtPriceX96 < sqrtAt(tickUpper);
  const empty = side => String(options.amounts?.[`amount${side}`] ?? "").trim() === "";
  const worked = fitting && empty(0) !== empty(1) ? (empty(0) ? 0 : 1) : null;       // the side the app fills in
  if (worked != null) held[`h${worked}`] = all[`h${worked}`];
  const h0 = held.h0 < bal.balance0 ? held.h0 : bal.balance0, h1 = held.h1 < bal.balance1 ? held.h1 : bal.balance1;      // never more than is there
  const prices = await pricesOf(p, deps), now = deps.now?.() ?? Date.now();
  const range = rangeWords(p, tickLower, tickUpper), pinned = { tickLower, tickUpper, slippagePct: lim.slippagePct };
  const typedRange = customWords(p, tickLower, tickUpper, options, prices);

  // "Close when filled": the new position is watched as a limit order, from the side the price is on now.
  if (options.closeWhenFilled) {
    const side = options.fillDirection ?? (p.tick < tickLower ? "up" : p.tick >= tickUpper ? "down" : null);
    if (!side) throw new Error('The price is inside this range, so there is no side to fill from. Move the range, or leave "Close when filled" off.');
    Object.assign(pinned, { closeWhenFilled: true, fillDirection: side });
    typedRange.warnings.push("It will be closed automatically once the price has passed all the way through, while this app is running. Switch it off in Manage.");
  }
  // A typed range is swapped for only when the owner asks: on a one-sided range a swap would sell everything entered.
  const noSwap = options.swap === false || options.swap === 0 || (options.custom && !options.swap);
  const swap = noSwap ? null : options.swapFixed
    ? { zeroForOne: !!options.swapFixed.zeroForOne, amountIn: big(options.swapFixed.amountIn), expectedOut: swapOut(p.sqrtPriceX96, !!options.swapFixed.zeroForOne, big(options.swapFixed.amountIn), p.fee) }
    : swapNeeded(p, tickLower, tickUpper, h0, h1);
  if (swap) {
    if (p.version !== "v3") throw new Error(`The tokens held do not fit this range without a swap, and swapping in a Uniswap V4 pool is not built. Held: ${words(p, h0, h1).text}.`);
    const tin = swap.zeroForOne ? p.token0 : p.token1, tout = swap.zeroForOne ? p.token1 : p.token0, router = lpChain(p.chain).v3.router;
    const minOut = lessBps(swap.expectedOut, lim.slipBps);
    const allowance = deps.allowance ? await deps.allowance(tin, router) : await (deps.client ?? lpClient(p.chain)).readContract({ address: tin.address, abi: ERC20_ABI, functionName: "allowance", args: [p.owner, router] });
    const steps = [...(allowance < swap.amountIn ? [approveTx(p.chain, tin, router, swap.amountIn, p.owner)] : []), swapTx(p, { zeroForOne: swap.zeroForOne, amountIn: swap.amountIn, amountOutMinimum: minOut })];
    const sells = `${num(toNumber(swap.amountIn, tin.decimals))} ${tin.symbol}`, gets = `${num(toNumber(swap.expectedOut, tout.decimals))} ${tout.symbol}`;
    return {
      p, lim, steps, prices, title: "Swap to fit the new range",
      // An empty box counts as nothing, so what the wallet holds of that token is not used: say so before the swap
      warnings: [...typedRange.warnings, ...[0, 1].filter(i => options.amounts && String(options.amounts[`amount${i}`] ?? "").trim() === "" && bal[`balance${i}`] > 0n && !p[`token${i}`].native)
        .map(i => `The ${num(toNumber(bal[`balance${i}`], p[`token${i}`].decimals))} ${p[`token${i}`].symbol} in the wallet is NOT used: its box is empty, so part of the other token is sold for ${p[`token${i}`].symbol}. Choose "Fit to range" to use what you hold.`)], button: "Swap",
      lines: [["New range", range], ...typedRange.lines, ["Held", words(p, h0, h1, prices).text], ["Swap", `${sells} for about ${gets}, in this ${p.fee / 10000}% pool`], ["At least", `${num(toNumber(minOut, tout.decimals))} ${tout.symbol}, or the chain refuses the swap`]],
      summary: `Swap ${sells} for about ${gets} on ${p.chainName}, to fit a new ${p.pair} range`,
      note: "A range round the price needs both tokens in a set mix. This swap gets there; the new position is opened next.",
      resume: { ...pinned, fixed: { amount0: h0.toString(), amount1: h1.toString() }, swapFixed: { zeroForOne: swap.zeroForOne, amountIn: swap.amountIn.toString() } },
      settle: async (sent, signer) => {
        const got = await moved(p, sent, deps), known = got.every(g => g != null);
        const sold = known ? (swap.zeroForOne ? -got[0] : -got[1]) : swap.amountIn, bought = known ? (swap.zeroForOne ? got[1] : got[0]) : minOut;
        const detail = `Swapped ${num(toNumber(sold, tin.decimals))} ${tin.symbol} for ${num(toNumber(bought, tout.decimals))} ${tout.symbol}`;
        const usd = prices[tout.address.toLowerCase()] > 0 ? toNumber(bought, tout.decimals) * prices[tout.address.toLowerCase()] : null;
        await record(deps, "SWAP", p, signer, usd, { hash: sent.hash, swapped: detail });
        return { title: "Swapped", detail, value_usd: usd, after: swap.zeroForOne ? [h0 - sold, h1 + bought] : [h0 + bought, h1 - sold] };
      },
      follow: stage => ({ action: "open", options: { ...pinned, swap: false, fixed: { amount0: stage.after[0].toString(), amount1: stage.after[1].toString() } } }),
    };
  }

  const dep = deposit(p, tickLower, tickUpper, h0, h1, lim, bal);
  const approvals = await allowancesFor(p, dep.amount0, dep.amount1, deps);
  const goes = words(p, dep.use.amount0, dep.use.amount1, prices), left = words(p, h0 - dep.use.amount0, h1 - dep.use.amount1, prices);
  // The amount asked for does not all fit: the other token ran out
  if (fitting) {
    const given = worked != null ? 1 - worked : null;
    for (const side of given == null ? [] : [given]) {
      const t = [p.token0, p.token1][side], other = [p.token0, p.token1][1 - side], want = [h0, h1][side], goesIn = [dep.use.amount0, dep.use.amount1][side];
      if (goesIn * 1000n < want * 999n) typedRange.warnings.push(`Only ${num(toNumber(goesIn, t.decimals))} of ${num(toNumber(want, t.decimals))} ${t.symbol} fits: there is not enough ${other.symbol} for the rest. ${p.version === "v3" ? 'To put it all in, a swap is needed: choose "Swap to fit".' : "A swap is needed, and swapping in a Uniswap V4 pool is not built."}`);
    }
  }
  const fill = worked == null ? null : { [`amount${worked}`]: formatUnits(worked ? dep.use.amount1 : dep.use.amount0, [p.token0, p.token1][worked].decimals) };
  return {
    fill, p, lim, steps: [...approvals, mintTx(p, { tickLower, tickUpper, ...dep, now })], prices, warnings: typedRange.warnings, title: "Open the new position", button: "Open the position",
    lines: [["New range", range], ...typedRange.lines, ["Goes in", goes.text], ...(left.text !== "nothing" ? [["Stays in the wallet", left.text]] : [])],
    summary: `Open a new ${p.pair} position on ${p.chainName}, ${range}, with about ${goes.text}`,
    note: approvals.length ? `${approvals.length} allowance${approvals.length > 1 ? "s" : ""} first, each for exactly the amount going in.` : null,
    resume: { ...pinned, swap: false, fixed: { amount0: dep.use.amount0.toString(), amount1: dep.use.amount1.toString() } },
    settle: async (sent, signer) => {
      const minted = (sent.receipt?.logs ?? []).find(l => l.address.toLowerCase() === p.manager.toLowerCase() && l.topics.length === 4 && BigInt(l.topics[1]) === 0n);
      const newId = minted ? BigInt(minted.topics[3]).toString() : null;
      await record(deps, "OPEN POSITION", p, signer, goes.usd, { hash: sent.hash, newTokenId: newId, range, added: goes.text });
      let watch = "";
      if (pinned.closeWhenFilled) {
        try {
          if (!newId) throw new Error("its number was not read");
          const armed = await (deps.armLimit ?? (await import("./autoclose.mjs")).arm)({ chain: p.chain, version: p.version, tokenId: newId }, { direction: pinned.fillDirection }, deps);
          watch = armed.warning ? `. Watched: ${armed.warning}` : ". It will be closed when filled";
        } catch (e) { watch = `. NOT watched (${e.message}): switch "Close when filled" on in Manage`; }
      }
      return { title: "New position opened", detail: `${newId ? "#" + newId + ", " : ""}${range}, with about ${goes.text}${watch}`, value_usd: goes.usd, new_token_id: newId };
    },
  };
}

async function planRerange(ref, options, deps) {
  const lim = slippage(options);
  const removal = await planRemove(ref, { percent: 100, slippagePct: lim.slippagePct, feeKind: "rerange" }, deps), p = removal.p;
  if (p.liquidity === 0n) throw new Error("This position holds no liquidity to move.");
  const { tickLower, tickUpper } = ticksFor(p, options);
  const [h0, h1] = removal.expected, prices = removal.prices;
  const swap = swapNeeded(p, tickLower, tickUpper, h0, h1);
  if (swap && p.version !== "v3") throw new Error(`Moving this position to ${rangeWords(p, tickLower, tickUpper)} needs a swap, and swapping in a Uniswap V4 pool is not built. Remove the liquidity instead, or choose a range that what comes out already fits.`);
  const after = swap ? swap.after : [h0, h1];
  const L = liquidityForAmounts(p.sqrtPriceX96, tickLower, tickUpper, after[0], after[1]);
  if (L === 0n) throw new Error("Nothing would go into that range at this price.");
  const use = amountsForLiquidity(p.sqrtPriceX96, tickLower, tickUpper, L, { roundUp: true });
  const tin = swap && (swap.zeroForOne ? p.token0 : p.token1), tout = swap && (swap.zeroForOne ? p.token1 : p.token0);
  const lines = [
    ["Now", `${rangeWords(p, p.tickLower, p.tickUpper)}, ${p.inRange ? "in range" : "out of range"}`],
    ...removal.lines.filter(l => l[0].startsWith("Service fee")),
    ["1. Comes out", removal.lines.find(l => l[0] === "You receive")[1]],
    ...(swap ? [["2. Swap", `${num(toNumber(swap.amountIn, tin.decimals))} ${tin.symbol} for about ${num(toNumber(swap.expectedOut, tout.decimals))} ${tout.symbol}, in this ${p.fee / 10000}% pool`]] : []),
    [`${swap ? 3 : 2}. New range`, rangeWords(p, tickLower, tickUpper)],
    ["Goes in", `about ${words(p, use.amount0, use.amount1, prices).text}`],
  ];
  const typedRange = customWords(p, tickLower, tickUpper, options, prices);
  lines.push(...typedRange.lines);
  const warnings = ["The amounts after the first step are worked out from today's price. Each later step is checked against the chain again before it is signed.", ...typedRange.warnings];
  if (swap) warnings.push(`The swap pays the pool's ${p.fee / 10000}% fee on what is swapped, and moves the price if the pool is thin: this position's own liquidity will already be out of it.`);
  return {
    ...removal, lim, lines, warnings, title: "Move to a new range", button: "Start: remove the liquidity",
    summary: `Move ${p.pair} position #${p.tokenId} on ${p.chainName} to ${rangeWords(p, tickLower, tickUpper)}: remove everything${swap ? ", swap to the right mix," : ""} and open a new position`,
    note: "The old position stays in the wallet, empty. The new one has a new number.",
    follow: stage => stage.got ? { action: "open", options: { tickLower, tickUpper, slippagePct: lim.slippagePct, fixed: { amount0: stage.got[0].toString(), amount1: stage.got[1].toString() } } } : null,
  };
}

const PLANS = { remove: planRemove, add: planAdd, collect: planCollect, tousd: planToUsd, compound: planCompound, rerange: planRerange, open: planOpen };
/** For tests and read-only checks against a chain: the plan itself, transactions included. */
export const _plan = (action, ref, options = {}, deps = {}) => PLANS[action](ref, options, deps);
export const ACTIONS = Object.keys(PLANS);
const planFor = (action, ref, options, deps) => {
  if (!PLANS[action]) throw new Error("Unknown action.");
  return PLANS[action](ref, options ?? {}, deps);
};
const stageOf = (p, tx, sent, extra = {}) => ({ title: tx.label, hash: sent.hash, link: txLink(p.chain, sent.hash), detail: null, ...extra });

// ── The three doors ──────────────────────────────────────────────────────────

/** What the action would do, read from the chain. Nothing is signed. */
export async function preview(action, ref, options = {}, deps = {}) {
  const plan = await planFor(action, ref, options, deps), p = plan.p;
  const signer = await (deps.signerFor ?? signerFor)(p.owner, p.chain, deps);
  const first = plan.steps[0], client = deps.client ?? lpClient(p.chain);
  await (deps.dryRun ?? dryRun)(p.chain, first, p.owner, deps);
  const [feeWei, eth] = await Promise.all([(deps.networkFee ?? networkFee)(p.chain, first, p.owner, deps), client.getBalance({ address: p.owner }).catch(() => null)]);
  const ethUsd = plan.prices?.[lpChain(p.chain).weth.toLowerCase()] ?? null, warnings = [...plan.warnings];
  if (feeWei != null && eth != null && eth < feeWei + (first.value ?? 0n)) warnings.push(`${signer.name ?? short(p.owner)} holds ${num(toNumber(eth, 18))} ETH on ${p.chainName}, less than this needs for the network fee.`);
  if (p.hooks && BigInt(p.hooks) !== 0n) warnings.push(`This pool runs a hook contract (${short(p.hooks)}). A hook can change what a change to the position pays or costs; the limits still hold.`);
  return {
    action, title: plan.title, button: plan.button, position: describe(p), signer: publicSigner(signer),
    lines: plan.lines, fill: plan.fill ?? null, note: plan.note ?? null, warnings, summary: `${plan.summary}${signer.name ? `, with ${signer.name}` : ""}`,
    steps: plan.steps.map(s => s.label), transactions: plan.steps.length, more: !!plan.follow,
    network_fee: feeWei == null ? null : `about ${num(toNumber(feeWei, 18))} ETH${ethUsd ? ` (${money(toNumber(feeWei, 18) * ethUsd)})` : ""}${plan.steps.length > 1 || plan.follow ? " for the first transaction" : ""}`,
    first: { label: first.label, to: first.to, value_eth: num(toNumber(first.value ?? 0n, 18)) },
  };
}

/**
 * Do it with a wallet whose key the app holds: every transaction of the plan, then its follow-ups.
 * → { done, stages: [{ title, hash, link, detail }], note?, error? }. `done: false` with stages means it stopped part way.
 */
export async function run(action, ref, options = {}, deps = {}, depth = 0) {
  const plan = await planFor(action, ref, options, deps), p = plan.p, stages = [];
  const signer = await (deps.signerFor ?? signerFor)(p.owner, p.chain, deps);
  if (signer.kind !== "key") throw new Error(signer.kind === "vault" ? `${signer.name} is a vault: this needs its other device.` : signer.reason);
  checkSeen(p, options.seen_tick, plan.lim.slipBps);
  let sent;
  for (const tx of plan.steps) {
    try {
      await (deps.dryRun ?? dryRun)(p.chain, tx, p.owner, deps);
      sent = await (deps.sendWithKey ?? sendWithKey)(p.chain, tx, signer.key, deps);
    } catch (e) { if (!stages.length && depth === 0) throw e; return { done: false, stages, error: e.message }; }
    if (!sent.confirmed) return { done: false, stages: [...stages, stageOf(p, tx, sent)], note: `The last transaction was sent but ${p.chainName} has not confirmed it yet. Check it before trying again: trying again now would send it a second time.` };
    if (tx !== plan.steps.at(-1)) stages.push(stageOf(p, tx, sent, { title: tx.label }));
  }
  const stage = await plan.settle(sent, signer);
  const { got: _got, after: _after, ...shown } = stage;                 // BigInts for the follow-up, not for the page
  stages.push(stageOf(p, plan.steps.at(-1), sent, shown));
  const next = plan.follow?.(stage);
  if (!next) return { done: true, stages, wallet: signer.name };
  if (depth > 4) return { done: false, stages, error: "Too many steps." };
  let rest;
  try { rest = await run(next.action, ref, next.options, deps, depth + 1); }
  catch (e) { rest = { done: false, stages: [], error: e.message }; }
  return { ...rest, stages: [...stages, ...rest.stages], wallet: signer.name };
}

/**
 * One transaction with a vault share and its other device. Returns a signing job at once (vaults.mjs `getJob`).
 * The job's result: { done, stage, next?: { action, options } } or { done: false, failed?, note }.
 */
export async function start(action, ref, options = {}, password = "", deps = {}) {
  const plan = await planFor(action, ref, options, deps), p = plan.p;
  const signer = await (deps.signerFor ?? signerFor)(p.owner, p.chain, deps);
  if (signer.kind !== "vault") throw new Error(signer.kind === "key" ? `${signer.name} is a key wallet: no other device is needed.` : signer.reason);
  checkSeen(p, options.seen_tick, plan.lim.slipBps);
  const tx = plan.steps[0], last = plan.steps.length === 1;
  await (deps.dryRun ?? dryRun)(p.chain, tx, p.owner, deps);
  const { startSigning } = deps.vaults ?? await import("../vaults.mjs");
  const runTx = deps.run ?? vaultRun(p.chain, tx, deps);
  return startSigning({
    id: signer.share.id, password, remember: !!deps.rememberPassword, purpose: `lp_${action}`, message: tx.label,
    run: async ctx => {
      const sent = await runTx(ctx);
      if (!sent.seen) return { done: false, failed: !!sent.failed, note: sent.note };
      // An allowance landed: the same action again, with its amounts pinned so the allowance fits.
      if (!last) return { done: false, stage: stageOf(p, tx, sent, { sent_by: sent.sent_by }), next: { action, options: plan.resume ?? options } };
      const stage = stageOf(p, tx, sent, { ...(await plan.settle(sent, signer)), sent_by: sent.sent_by });
      const next = plan.follow?.(stage) ?? null;
      const { got, after, ...shown } = stage;
      return { done: !next, stage: shown, next };
    },
  }, deps);
}

// The first action built keeps its own names.
export const previewRemove = (ref, options, deps) => preview("remove", ref, options, deps);
export const runRemove = (ref, options, deps) => run("remove", ref, options, deps);
export const startRemove = (ref, options, password, deps) => start("remove", ref, options, password, deps);
