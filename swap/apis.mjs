/**
 * swap/apis.mjs — the two outside services the Swap page asks for routes:
 * Uniswap's Trading API and SwapKit's API. Ported from toknwrks
 * (lib/uniswap/trade.ts, lib/swapkit/server.ts and the app/api routes beside them).
 *
 * There is ONE key for each service, the owner's, and neither is in this app (owner, 2026-12-03:
 * the SwapKit commission comes from its key, and a user cannot be asked to get a developer key
 * of their own; the repo is public, so no key can ship in it). Uniswap calls go to agentsignal.app
 * (since 2026-12-07, seen live that day):
 *   /api/uniswap/trade/{quote,approval,swap}     Uniswap's Trading API
 * and every other call to the toknwrks site's own routes, which hold the keys on the server:
 *   /api/swap/swapkit/{quote,swap,track}         SwapKit
 *   /api/swap/thorchain/{quote,track}            THORChain direct (no key; the site sets the affiliate)
 *   /api/swap/tokens                             the token search
 * This app's shapes were ported from those routes, so the answers are the same. On the Uniswap
 * routes the site sets who is paid the fee; this app only says how much (`feeBips`).
 *
 * A UNISWAP_API_KEY or SWAPKIT_API_KEY in .env, if one is set, goes straight to that service
 * instead: for the owner's own testing, offered nowhere in the app.
 *
 * What these services return is never signed as it comes: swap/providers/* check every
 * transaction against the wallet, the chain and the amount first.
 */

import { FEE_RECIPIENT } from "./assets.mjs";

const TRADE_API = "https://trade-api.gateway.uniswap.org/v1";
const SWAPKIT_API = "https://api.swapkit.dev";
/** The site that holds the SwapKit key. `www.` matters: the bare name answers a POST with a redirect. */
export const swapService = (env = process.env) => String(env.SWAP_SERVICE_URL || "https://www.toknwrks.com").replace(/\/+$/, "");
/** The site that holds the Uniswap key and names the Uniswap fee's recipient: agentsignal.app (`UNISWAP_SERVICE_URL` points it elsewhere). */
export const uniswapService = (env = process.env) => String(env.UNISWAP_SERVICE_URL || env.AGENT_SIGNAL_URL || "https://agentsignal.app").replace(/\/+$/, "");
/** Routes that settle as one wallet transaction. UniswapX orders (DUTCH_*, PRIORITY) are not wired. */
export const SUPPORTED_ROUTINGS = ["CLASSIC", "WRAP", "UNWRAP", "BRIDGE"];
// Quotes need some swapper; this one holds nothing and can sign nothing.
const DISPLAY_SWAPPER = "0x0000000000000000000000000000000000000001";
const AMM_PROTOCOLS = ["V2", "V3", "V4"];

export class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } }
/** True when a key is set here and Uniswap's Trading API is called directly; otherwise the site is asked. */
export const uniswapDirect = (env = process.env) => !!env.UNISWAP_API_KEY;
/** True when a key of the owner's own is set here and SwapKit is called directly; otherwise the site is asked. */
export const swapkitDirect = (env = process.env) => !!env.SWAPKIT_API_KEY;

export async function tradeApiPost(path, body, { fetcher = fetch, env = process.env, signal } = {}) {
  const apiKey = env.UNISWAP_API_KEY;
  const res = await fetcher(`${TRADE_API}${path}`, {
    method: "POST",
    headers: { "x-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => null);
  // Errors arrive as { errorCode, detail }.
  if (!res.ok) throw new ApiError(typeof json?.detail === "string" ? json.detail : `Uniswap responded ${res.status}`, res.status);
  return json;
}

/**
 * One leg: a same-chain swap, or a bridge of the same asset to another chain.
 * → { routing, quote, permitData, amountOut, feeAmount }   amountOut is what the swapper receives, after our fee.
 * The quote object goes back to uniswapSwapTx untouched; never reshape it.
 */
export async function uniswapQuote({ tokenIn, tokenOut, tokenInChainId, tokenOutChainId, amount, swapper, slippagePct, feeBips }, deps = {}) {
  if (!(slippagePct >= 0.05 && slippagePct <= 5)) throw new Error("The limit must be between 0.05% and 5%.");
  if (!uniswapDirect(deps.env)) {
    // The site clamps the limit and the fee, fixes the fee's recipient, and works out amountOut net of the fee.
    const d = await uniSite("/api/uniswap/trade/quote", { tokenIn, tokenOut, tokenInChainId, tokenOutChainId, amount: String(amount), ...(swapper ? { swapper } : {}), slippage: slippagePct, feeBips }, deps);
    if (!SUPPORTED_ROUTINGS.includes(d.routing) || !d.quote) throw new Error(`Route type ${d.routing} is not supported here.`);
    return { routing: d.routing, quote: d.quote, permitData: d.permitData ?? null, amountOut: BigInt(d.amountOut ?? "0"), feeAmount: BigInt(d.feeAmount ?? "0") };
  }
  const sameChain = tokenInChainId === tokenOutChainId;
  const base = {
    tokenIn, tokenOut, tokenInChainId, tokenOutChainId, amount: String(amount),
    swapper: swapper ?? DISPLAY_SWAPPER, type: "EXACT_INPUT", slippageTolerance: slippagePct,
    // Bridges and wraps ignore the field.
    ...(feeBips > 0 && sameChain ? { integratorFees: [{ bips: feeBips, recipient: FEE_RECIPIENT.evm }] } : {}),
  };
  let result;
  if (sameChain) {
    // Pool routes only. Wrap and unwrap only quote with no protocols set, hence the retry.
    try { result = await tradeApiPost("/quote", { ...base, protocols: AMM_PROTOCOLS }, deps); }
    catch (err) { if (!(err instanceof ApiError) || err.status !== 404) throw err; result = await tradeApiPost("/quote", base, deps); }
  } else result = await tradeApiPost("/quote", base, deps);
  if (!SUPPORTED_ROUTINGS.includes(result.routing)) throw new Error(`Route type ${result.routing} is not supported here.`);
  // With a fee, output.amount is gross; aggregatedOutputs splits it between swapper and fee recipient.
  const feeAmount = (result.quote?.aggregatedOutputs ?? []).filter(o => o.recipient?.toLowerCase() === FEE_RECIPIENT.evm).reduce((sum, o) => sum + BigInt(o.amount ?? "0"), 0n);
  const amountOut = BigInt(result.quote?.output?.amount ?? "0") - feeAmount;
  return { routing: result.routing, quote: result.quote, permitData: result.permitData ?? null, amountOut, feeAmount };
}

/** The approve transaction a wallet still has to send before a leg, if any. → { approval, cancel } (each a transaction or null) */
export async function uniswapApproval({ walletAddress, token, amount, chainId, tokenOut, tokenOutChainId, quote }, deps = {}) {
  const ask = { walletAddress, token, amount: String(amount), chainId, tokenOut, tokenOutChainId, ...(quote ? { quote } : {}) };
  const r = uniswapDirect(deps.env) ? await tradeApiPost("/check_approval", ask, deps) : await uniSite("/api/uniswap/trade/approval", ask, deps);
  return { approval: r.approval ?? null, cancel: r.cancel ?? null };
}

/** Turns a quote into the transaction the wallet signs. */
export async function uniswapSwapTx({ quote, signature, permitData }, deps = {}) {
  if (!!signature !== !!permitData) throw new Error("A permit and its signature go together.");
  const ask = { quote, ...(signature ? { signature, permitData } : {}) };
  const r = uniswapDirect(deps.env) ? await tradeApiPost("/swap", { ...ask, refreshGasPrice: true }, deps) : await uniSite("/api/uniswap/trade/swap", ask, deps);
  if (!r.swap) throw new Error("Uniswap returned no transaction.");
  return r.swap;
}

async function swapkit(method, path, body, { fetcher = fetch, env = process.env, signal, timeoutMs = 30_000 } = {}) {
  const res = await fetcher(`${SWAPKIT_API}${path}`, {
    method,
    headers: { "x-api-key": env.SWAPKIT_API_KEY, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => null);
  // Errors arrive as { error, message }.
  if (!res.ok) throw new ApiError(typeof json?.message === "string" ? json.message : `SwapKit responded ${res.status}`, res.status);
  return json;
}
export const swapkitGet = (path, deps) => swapkit("GET", path, null, { timeoutMs: 40_000, ...deps });

/** One of the site's swap routes. Errors arrive as { error }. Nothing but the request itself is sent: no key, no account. */
/** A Uniswap call: agentsignal.app holds the key and names the fee's recipient (owner, 2026-12-07: the app's Uniswap fees are tracked apart from toknwrks'). Seen live that day. */
const uniSite = (path, body, deps = {}) => site("POST", path, body, { ...deps, base: uniswapService(deps.env) });

async function site(method, path, body, { fetcher = fetch, env = process.env, signal, timeoutMs = 35_000, base = swapService(env) } = {}) {
  let res;
  try {
    res = await fetcher(`${base}${path}`, {
      method, redirect: "error",
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw new ApiError(`The swap service (${base.replace(/^https?:\/\//, "")}) could not be reached.`, 0);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(typeof json?.error === "string" ? json.error : `The swap service responded ${res.status}`, res.status);
  if (!json) throw new ApiError("The swap service sent an answer that could not be read.", 502);
  return json;
}
/** Token search on the site: every token SwapKit can route on a network, the owner's curation laid over it. → [SwapKit token] */
export async function siteTokens(chainKey, query, deps = {}) {
  return (await site("GET", `/api/swap/tokens?chain=${encodeURIComponent(chainKey)}&q=${encodeURIComponent(String(query).slice(0, 80))}`, null, deps)).tokens ?? [];
}

/** Every route SwapKit's providers offer for a pair. Amounts are decimal strings. → { routes, declined } */
export async function swapkitQuote({ sellAsset, buyAsset, sellAmount, slippagePct, feeBips }, deps = {}) {
  const ask = { sellAsset, buyAsset, sellAmount, slippage: slippagePct, affiliateFee: feeBips };
  if (!swapkitDirect(deps.env)) { const d = await site("POST", "/api/swap/swapkit/quote", ask, deps); return { routes: d.routes ?? [], declined: d.declined ?? [] }; }
  const data = await swapkit("POST", "/v3/quote", ask, deps);
  const routes = (data.routes ?? []).map(r => ({
    routeId: r.routeId, providers: r.providers ?? [], expectedBuyAmount: r.expectedBuyAmount,
    fees: (r.fees ?? []).map(f => ({ type: f.type, amount: f.amount, amountBps: f.amountBps, asset: f.asset })),
    estimatedTime: { total: r.estimatedTime?.total }, txHint: r.txHint, tags: r.meta?.tags ?? [],
    totalSlippageBps: typeof r.totalSlippageBps === "number" ? r.totalSlippageBps : undefined,
  }));
  // Why each provider that offered nothing declined (amount too small, no liquidity…).
  const declined = [...new Set((data.providerErrors ?? []).map(e => (typeof e?.message === "string" ? e.message : "")).filter(Boolean))];
  return { routes, declined };
}

/**
 * The transaction for a quoted route (a routeId lives 5 minutes). SwapKit checks the source
 * balance, screens both addresses and, with `disableBuildTx`, only opens the deposit address.
 */
export async function swapkitSwap({ routeId, sourceAddress, destinationAddress, disableBuildTx }, deps = {}) {
  const ask = { routeId, sourceAddress, destinationAddress, ...(disableBuildTx ? { disableBuildTx: true } : {}) };
  if (!swapkitDirect(deps.env)) {
    const d = await site("POST", "/api/swap/swapkit/swap", ask, deps);
    if (!d.tx && !(disableBuildTx && d.targetAddress)) throw new Error("SwapKit returned no transaction.");
    return { txType: d.txType, tx: d.tx ?? null, approvalTx: d.approvalTx ?? null, expectedBuyAmount: d.expectedBuyAmount, targetAddress: d.targetAddress, depositChannelId: d.depositChannelId, depositChannelExpiration: d.depositChannelExpiration };
  }
  const data = await swapkit("POST", "/v3/swap", ask, deps);
  if (!data?.tx && !(disableBuildTx && data?.targetAddress)) throw new Error("SwapKit returned no transaction.");
  return {
    txType: data.txType, tx: data.tx ?? null, approvalTx: data.approvalTx ?? null, expectedBuyAmount: data.expectedBuyAmount,
    targetAddress: data.targetAddress, depositChannelId: data.meta?.providerDepositChannelId, depositChannelExpiration: data.meta?.depositChannelExpiration,
  };
}

/**
 * A direct THORChain quote from the site (toknwrks lib/thorchain/swap.ts). Amounts are in THORChain's 1e8 units
 * whatever the asset's decimals. With `destination` the answer also carries inboundAddress, memo and expiry.
 * → { expectedAmountOut, affiliateFee, slippageBps, etaSeconds, totalFees, outboundFee, minAmountIn, inboundAddress?, memo?, expiry? }
 */
export async function thorQuote(ask, deps = {}) {
  const d = await site("POST", "/api/swap/thorchain/quote", ask, deps);
  if (!/^\d+$/.test(String(d.expectedAmountOut ?? ""))) throw new ApiError("THORChain returned no amount.", 502);
  return d;
}
/** Where a direct THORChain swap stands, by its source transaction. → { status: pending | completed | refunded, observed } */
export async function thorTrack({ hash }, deps = {}) {
  const d = await site("POST", "/api/swap/thorchain/track", { hash }, deps);
  return { status: d.status, observed: !!d.observed };
}

/** Status of a swap by its source-chain transaction ({ hash, chainId }) or its deposit channel ({ depositChannelId }). */
export async function swapkitTrack(body, deps = {}) {
  const data = swapkitDirect(deps.env) ? await swapkit("POST", "/track", body, deps) : await site("POST", "/api/swap/swapkit/track", body, deps);
  return { status: data.status, trackingStatus: data.trackingStatus, toAmount: data.toAmount };
}
