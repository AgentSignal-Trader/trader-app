/**
 * Uniswap provider: swaps and bridges on Ethereum, Base and Robinhood Chain through the
 * Uniswap Trading API. Ported from toknwrks lib/swap/providers/uniswap.ts.
 *
 * The API quotes one leg at a time for our key (a same-chain swap, or a bridge of one asset
 * class through Across), so a mixed cross-chain trade is chained as swap, bridge, swap
 * (buildSwapLegs), each leg its own transaction, sized by the balance that actually arrived.
 *
 * What differs from the site, because the wallet is the app's own and not a browser's:
 *   - An allowance is for the exact amount. The API's approve transaction names the spender;
 *     the amount in it (usually unlimited) is replaced.
 *   - A wallet that cannot sign a bare message (a Secure Vault: its other device is only ever
 *     shown transactions) gives the Permit2 allowance on chain, for the exact amount and half
 *     an hour, instead of signing a permit. One more transaction.
 *   - Every transaction is run read-only as the owner before it is signed (swap/senders.mjs).
 *
 * A last-leg swap on the destination chain needs ETH there for gas; checked before starting.
 */

import { encodeFunctionData, parseAbi, getAddress } from "viem";
import { chainByEvmId, getChain, evmClient, txUrl } from "../chains.mjs";
import { NATIVE_TOKEN, buildSwapLegs, assetForEvmToken, fmtAmount } from "../assets.mjs";
import * as apis from "../apis.mjs";
import { approveRaw, balanceOf, InFlightError } from "../senders.mjs";

const ARRIVAL_POLL_MS = 3000, SWAP_ARRIVAL_MS = 45_000, BRIDGE_ARRIVAL_MS = 10 * 60_000;
const APPROVE_SELECTOR = "0x095ea7b3";
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const PERMIT2_ABI = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
const PERMIT_SECONDS = 30 * 60;
/** Rough seconds for one source-chain transaction to confirm, for the ETA only. */
const TX_SECONDS = 15;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const keyOf = t => chainByEvmId(t.chainId).key;
const chainName = id => chainByEvmId(id)?.name ?? `Chain ${id}`;
const isNative = t => t.address === NATIVE_TOKEN;
const served = a => !!a.evm && !!chainByEvmId(a.evm.chainId)?.uniswap;
const legLabel = leg => leg.kind === "bridge"
  ? `Bridge ${leg.tokenIn.symbol} from ${chainName(leg.tokenIn.chainId)} to ${chainName(leg.tokenOut.chainId)}`
  : `Swap ${leg.tokenIn.symbol} to ${leg.tokenOut.symbol} on ${chainName(leg.tokenIn.chainId)}`;

const quoteLeg = (leg, amountIn, req, deps) => (deps.apis ?? apis).uniswapQuote({
  tokenIn: leg.tokenIn.address, tokenOut: leg.tokenOut.address, tokenInChainId: leg.tokenIn.chainId, tokenOutChainId: leg.tokenOut.chainId,
  amount: amountIn, swapper: req.evmAddress, slippagePct: req.slippagePct, feeBips: leg.fee ? req.feeBips : 0,
}, { signal: req.signal, ...deps });

const holding = (token, owner, deps) => (deps.balanceOf ?? balanceOf)({ chain: keyOf(token), evm: token }, owner, deps.client ? { client: deps.client } : {});

/** The EIP-712 struct no other struct refers to, e.g. PermitSingle. */
export function primaryTypeOf(types) {
  const names = Object.keys(types).filter(n => n !== "EIP712Domain");
  const referenced = new Set(names.flatMap(n => types[n].map(f => f.type.replace(/\[\d*\]$/, ""))));
  return names.find(n => !referenced.has(n)) ?? names[0];
}

/** Refuses anything the API hands back that is not a transaction for this wallet on this chain. */
export function checkTx(tx, chainId, owner) {
  const ok = tx && Number(tx.chainId) === chainId && tx.from?.toLowerCase() === owner.toLowerCase() && /^0x[0-9a-fA-F]{40}$/.test(tx.to ?? "") && /^0x[0-9a-fA-F]+$/.test(tx.data ?? "");
  if (!ok) throw new Error("Uniswap returned a transaction that does not match this wallet or network. Nothing was signed.");
}

/** The spender named in an approve(spender, amount) call on `token`, or an error. */
export function approveSpender(tx, token) {
  if (tx.to.toLowerCase() !== token.toLowerCase() || !tx.data.startsWith(APPROVE_SELECTOR) || tx.data.length !== 138) throw new Error("Uniswap returned an unexpected approval transaction. Nothing was signed.");
  return getAddress("0x" + tx.data.slice(34, 74));
}

async function waitForArrival(token, owner, before, atLeast, timeoutMs, deps) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { const received = (await holding(token, owner, deps)) - before; if (received >= atLeast) return received; } catch { /* RPC hiccup: keep polling */ }
    await sleep(deps.arrivalPollMs ?? ARRIVAL_POLL_MS);
  }
  return null;
}

/** Runs one leg; returns what arrived, or null when a final bridge is still in flight. */
async function* runLeg(leg, index, last, amountIn, sender, req, ctx, links, deps) {
  const chainId = leg.tokenIn.chainId, chainKey = keyOf(leg.tokenIn), owner = sender.address;
  const at = status => ({ step: index, status });
  const q = { evmAddress: owner, slippagePct: req.slippagePct, feeBips: req.feeBips, signal: ctx.signal };
  const A = deps.apis ?? apis;

  // The allowance the leg needs, if any: to the spender the API names, for exactly what is spent.
  async function* approve(bridgeQuote) {
    const { approval, cancel } = await A.uniswapApproval({ walletAddress: owner, token: leg.tokenIn.address, amount: amountIn, chainId, tokenOut: leg.tokenOut.address, tokenOutChainId: leg.tokenOut.chainId, quote: bridgeQuote }, deps);
    for (const [tx, amount, what] of [[cancel, 0n, "Clear the old allowance"], [approval, amountIn, "Allow"]]) {
      if (!tx) continue;
      checkTx(tx, chainId, owner);
      const spender = approveSpender(tx, leg.tokenIn.address);
      yield at(`${what} ${leg.tokenIn.symbol}…`);
      await sender.send(chainKey, approveRaw(leg.tokenIn.address, spender, amount, `${what} ${fmtAmount(amountIn, leg.tokenIn.decimals)} ${leg.tokenIn.symbol} on ${chainName(chainId)}`));
    }
    return !!approval;
  }

  // Swaps: approve first so the quote sees the allowance. Bridges: the approval needs the quote's spender, so quote, approve, quote again.
  yield at("Getting quote…");
  let quoted;
  if (isNative(leg.tokenIn)) {
    quoted = await quoteLeg(leg, amountIn, q, deps);
    // Leave gas for this transaction when the whole native balance would go in.
    const reserve = BigInt(quoted.quote.gasFee ?? "0") * 2n;
    const balance = await holding(leg.tokenIn, owner, deps);
    if (balance < amountIn + reserve) {
      amountIn = balance - reserve;
      if (amountIn <= 0n) throw new Error(`Not enough ${leg.tokenIn.symbol} on ${chainName(chainId)} to cover the network fee.`);
      quoted = await quoteLeg(leg, amountIn, q, deps);
    }
  } else if (leg.kind === "bridge") {
    quoted = await quoteLeg(leg, amountIn, q, deps);
    if (yield* approve(quoted.quote)) { yield at("Getting quote…"); quoted = await quoteLeg(leg, amountIn, q, deps); }
  } else {
    yield* approve();
    yield at("Getting quote…");
    quoted = await quoteLeg(leg, amountIn, q, deps);
  }

  let signature;
  if (quoted.permitData) {
    const { domain, types, values } = quoted.permitData;
    if (String(domain?.verifyingContract ?? "").toLowerCase() !== PERMIT2 || Number(domain?.chainId) !== chainId) throw new Error("Uniswap asked for a permit that is not Permit2 on this network. Nothing was signed.");
    if (sender.canSignTyped) {
      yield at("Signing the permit…");
      const { EIP712Domain, ...structs } = types;
      signature = await sender.signTypedData({ domain, types: structs, primaryType: primaryTypeOf(types), message: values });
    } else {
      // On chain instead: Permit2 lets the router take exactly this amount of this token, for half an hour.
      const token = values?.details?.token, spender = values?.spender;
      if (String(token).toLowerCase() !== leg.tokenIn.address || !/^0x[0-9a-fA-F]{40}$/.test(spender ?? "")) throw new Error("Uniswap's permit does not name this token. Nothing was signed.");
      yield at("Allowing the router through Permit2…");
      const expiration = Math.floor(Date.now() / 1000) + PERMIT_SECONDS;
      await sender.send(chainKey, { to: getAddress(PERMIT2), value: 0n, label: `Let Uniswap's router take ${fmtAmount(amountIn, leg.tokenIn.decimals)} ${leg.tokenIn.symbol} for 30 minutes`, data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: "approve", args: [getAddress(token), getAddress(spender), amountIn, expiration] }) });
      yield at("Getting quote…");
      quoted = await quoteLeg(leg, amountIn, q, deps);
      if (quoted.permitData) throw new Error("Uniswap still asks for a signed permit after the on-chain allowance, which this vault cannot give. The allowance stays for 30 minutes; nothing was swapped.");
    }
  }

  const tx = await A.uniswapSwapTx({ quote: quoted.quote, ...(signature ? { signature, permitData: quoted.permitData } : {}) }, deps);
  checkTx(tx, chainId, owner);

  const before = await holding(leg.tokenOut, owner, deps);
  yield at(leg.kind === "bridge" ? "Sending to the bridge…" : "Swapping…");
  const { hash } = await sender.send(chainKey, { to: tx.to, data: tx.data, value: BigInt(tx.value || "0"), gas: tx.gasLimit, label: legLabel(leg) });
  links.push({ label: `${leg.kind === "bridge" ? "Bridge" : "Swap"} transaction`, href: txUrl(chainKey, hash) });

  yield at("Waiting for funds to arrive…");
  const quotedOut = quoted.amountOut;
  let received;
  if (leg.kind === "bridge") {
    // Bridge output is fixed by the quote; allow a little for relayer rounding.
    received = await waitForArrival(leg.tokenOut, owner, before, quotedOut * 97n / 100n, deps.bridgeArrivalMs ?? BRIDGE_ARRIVAL_MS, deps);
    if (received === null && !last) throw new InFlightError(`The bridge to ${chainName(leg.tokenOut.chainId)} has not delivered yet. Once ${leg.tokenOut.symbol} arrives, swap it from there.`, hash);
  } else {
    received = await waitForArrival(leg.tokenOut, owner, before, 1n, deps.swapArrivalMs ?? SWAP_ARRIVAL_MS, deps);
    if (received === null && !last) throw new InFlightError(`Swapped, but could not read the ${leg.tokenOut.symbol} received. Continue from ${leg.tokenOut.symbol} on ${chainName(chainId)}.`, hash);
    if (received === null) received = quotedOut;
  }
  ctx.record?.({ kind: leg.kind, chain: chainKey, hash, spent: amountIn, spentToken: leg.tokenIn, received: received ?? quotedOut, receivedToken: leg.tokenOut, arrived: received !== null, wallet: sender.name, via: leg.kind === "bridge" ? "Across" : "Uniswap" });
  return received;
}

export function makeUniswapProvider(deps = {}) {
  return {
    id: "uniswap",
    label: "Uniswap",
    supports: (from, to) => served(from) && served(to) && from.id !== to.id,

    async quote(req) {
      const legs = buildSwapLegs(req.from.evm, req.to.evm);
      const quotes = [];
      let amountIn = req.amount;
      for (const leg of legs) {
        const result = await quoteLeg(leg, amountIn, req, deps);
        if (result.amountOut <= 0n) throw new Error(`No output quoted for: ${legLabel(leg)}`);
        quotes.push({ leg, amountIn, result });
        amountIn = result.amountOut;
      }
      const feeQuote = quotes.find(q => q.result.feeAmount > 0n);
      const bridgeMs = quotes.find(q => q.leg.kind === "bridge")?.result.quote.estimatedFillTimeMs ?? 0;
      // A last-leg swap on another chain spends a non-native token there, so it needs gas on that chain.
      const lastLeg = legs[legs.length - 1];
      const needsDestGas = legs.length > 1 && lastLeg.kind === "swap" && !isNative(lastLeg.tokenIn);
      const hasSwap = legs.some(l => l.kind === "swap");
      return [{
        provider: "uniswap",
        via: legs.map(l => (l.kind === "bridge" ? "Across" : "Uniswap")),
        amountOut: amountIn,
        steps: quotes.map(q => ({ label: legLabel(q.leg), amountOut: q.result.amountOut, asset: assetForEvmToken(q.leg.tokenOut) })),
        gasUsd: quotes.reduce((sum, q) => sum + (Number(q.result.quote.gasFeeUSD) || 0), 0),
        priceImpactPct: hasSwap ? quotes.reduce((sum, q) => sum + (q.result.quote.priceImpact ?? 0), 0) : undefined,
        ourFee: feeQuote && { amount: feeQuote.result.feeAmount, asset: assetForEvmToken(feeQuote.leg.tokenOut), bips: req.feeBips },
        etaSeconds: Math.round(bridgeMs / 1000) + legs.length * TX_SECONDS,
        needs: [{ kind: "evm-wallet" }, ...(needsDestGas ? [{ kind: "gas", chain: keyOf(lastLeg.tokenIn) }] : [])],
        raw: { legs },
      }];
    },

    async *execute(route, req, ctx) {
      const { legs } = route.raw, links = [];
      const sender = ctx.evm;
      if (!sender) return { kind: "error", text: "Choose a wallet to pay from first.", links };
      let amountIn = req.amount, index = 0;
      // A multi-leg trade leaves the wallet holding an intermediate asset between legs. Recorded so a failure can say which.
      const remember = (legIndex, held, arriving) => ctx.savePending?.({ kind: "continue", provider: "uniswap", fromId: req.from.id, toId: req.to.id, amount: String(req.amount), amountOut: String(route.amountOut), heldId: assetForEvmToken(legs[legIndex].tokenIn).id, heldAmount: String(held), arriving, wallet: sender.id });
      try {
        const lastLeg = legs[legs.length - 1];
        if (legs.length > 1 && lastLeg.kind === "swap" && !isNative(lastLeg.tokenIn)) {
          yield { step: 0, status: "Checking gas…" };
          const gas = await (deps.client ?? evmClient(keyOf(lastLeg.tokenIn))).getBalance({ address: sender.address });
          if (gas === 0n) return { kind: "error", text: `The wallet needs a little ${getChain(keyOf(lastLeg.tokenIn)).native} on ${chainName(lastLeg.tokenIn.chainId)} to pay the network fee for the last step. Bridge some there first. Nothing was sent.`, links };
        }
        for (; index < legs.length; index++) {
          const last = index === legs.length - 1;
          if (!last) remember(index + 1, route.steps[index].amountOut ?? 0n, true);
          const received = yield* runLeg(legs[index], index, last, amountIn, sender, req, ctx, links, deps);
          if (received === null) { ctx.clearPending?.(); return { kind: "pending", text: `Sent. ${req.to.symbol} has not shown up yet; bridges can take a few minutes.`, links }; }
          amountIn = received;
          if (!last) remember(index + 1, amountIn, false);
        }
        ctx.clearPending?.();
        return { kind: "success", text: `Done. Received ${fmtAmount(amountIn, req.to.decimals)} ${req.to.symbol}.`, links };
      } catch (e) {
        const reason = String(e?.shortMessage ?? e?.message ?? "Swap failed").split("\n")[0];
        // Keep the record true to what the wallet holds now. In flight: the estimate written before the leg already
        // names the asset on its way. Otherwise this leg moved nothing, so the wallet still holds its input.
        if (!e?.inFlight) { if (index > 0) remember(index, amountIn, false); else ctx.clearPending?.(); }
        const leg = legs[index];
        const held = index > 0 ? ` The wallet now holds ${fmtAmount(amountIn, leg.tokenIn.decimals)} ${leg.tokenIn.symbol} on ${chainName(leg.tokenIn.chainId)}; pick it as From to finish.` : "";
        return { kind: e?.inFlight ? "pending" : "error", text: `${legs.length > 1 ? `Step ${index + 1} of ${legs.length}: ` : ""}${reason}${held}`, links };
      }
    },
  };
}
export const uniswapProvider = makeUniswapProvider();
