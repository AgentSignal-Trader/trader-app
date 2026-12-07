/**
 * Osmosis provider: swaps between any two tokens held on Osmosis. Quotes come from
 * Osmosis' own router (SQS); the swap is one MsgSwapExactAmountIn, written by
 * cosmos/swap.mjs `swapMessage` and sent through cosmos/tx.mjs. Ported from toknwrks
 * lib/swap/providers/osmosis.ts; cosmos/swap.mjs (any token to USDC) stays as it is.
 *
 * Fee: our share is taken from the token being sold and sent to the fee address by a
 * send in the same transaction; the rest is swapped. The network fee is paid in OSMO.
 * A quote that already moves the price more than 3% is refused, as in cosmos/swap.mjs.
 */

import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { getChain, txUrl } from "../chains.mjs";
import { FEE_RECIPIENT, fmtAmount } from "../assets.mjs";
import { swapMessage, MAX_PRICE_IMPACT } from "../../cosmos/swap.mjs";
import * as cosmosTx from "../../cosmos/tx.mjs";
import { balanceOf } from "../senders.mjs";

const SQS = "https://sqs.osmosis.zone/router/quote";
const OSMO = { chain: "osmosis", denom: "uosmo" };

async function route(fetcher, from, to, units, signal) {
  const res = await fetcher(`${SQS}?tokenIn=${units}${encodeURIComponent(from.denom)}&tokenOutDenom=${encodeURIComponent(to.denom)}&singleRoute=true`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Osmosis has no route for this pair (${(await res.text()).slice(0, 120)})`);
  const d = await res.json();
  const pools = (d.route?.[0]?.pools ?? []).map(p => ({ poolId: p.id, tokenOutDenom: p.token_out_denom }));
  if ((d.route ?? []).length !== 1 || !pools.length || pools.at(-1).tokenOutDenom !== to.denom) throw new Error("Osmosis did not return a single route for this pair.");
  const out = BigInt(d.amount_out ?? "0");
  if (out <= 0n) throw new Error("Osmosis quoted nothing for this amount.");
  return { pools, out, impact: d.price_impact_unknown ? null : Math.abs(Number(d.price_impact)) };
}

export function makeOsmosisProvider(deps = {}) {
  const fetcher = deps.fetcher ?? fetch, C = deps.cosmosTx ?? cosmosTx;
  const split = (amount, bips) => { const fee = amount * BigInt(bips) / 10_000n; return { fee, swapIn: amount - fee }; };
  return {
    id: "osmosis",
    label: "Osmosis",
    supports: (from, to) => from.chain === "osmosis" && to.chain === "osmosis" && from.id !== to.id && !!from.denom && !!to.denom,

    async quote(req) {
      const { fee, swapIn } = split(req.amount, req.feeBips);
      if (swapIn <= 0n) throw new Error("Amount too small to swap");
      const r = await route(fetcher, req.from, req.to, swapIn, req.signal);
      return [{
        provider: "osmosis", via: ["Osmosis"], amountOut: r.out,
        steps: [{ label: `Swap ${req.from.symbol} to ${req.to.symbol} on Osmosis (${r.pools.map(p => `pool ${p.poolId}`).join(" → ")})`, amountOut: r.out, asset: req.to }],
        priceImpactPct: r.impact == null ? undefined : r.impact * 100,
        ourFee: fee > 0n ? { amount: fee, asset: req.from, bips: req.feeBips } : undefined,
        etaSeconds: 10,
        needs: [{ kind: "cosmos-wallet" }],
        raw: {},
      }];
    },

    async *execute(_route, req, ctx) {
      const links = [], chain = getChain("osmosis");
      try {
        yield { step: 0, status: "Getting quote…" };
        const signer = await ctx.cosmos("osmosis");
        const read = deps.balanceOf ?? balanceOf;
        const [have, osmo, before] = await Promise.all([read(req.from, signer.address, { fetcher }), read(OSMO, signer.address, { fetcher }), read(req.to, signer.address, { fetcher })]);
        if (have < req.amount) throw new Error(`The wallet holds ${fmtAmount(have, req.from.decimals)} ${req.from.symbol} on Osmosis, less than this swap needs. Nothing was sent.`);
        // Quoted again now: the page's numbers are never signed.
        const { fee, swapIn } = split(req.amount, req.feeBips);
        const r = await route(fetcher, req.from, req.to, swapIn, ctx.signal);
        if (r.impact != null && r.impact > MAX_PRICE_IMPACT) throw new Error(`This swap would move the price ${(r.impact * 100).toFixed(1)}%, above the ${MAX_PRICE_IMPACT * 100}% the app accepts. Nothing was sent.`);
        const minOut = r.out * BigInt(Math.round((100 - req.slippagePct) * 1000)) / 100_000n;
        const messages = [swapMessage({ sender: signer.address, pools: r.pools, tokenIn: { denom: req.from.denom, amount: swapIn }, minOut })];
        if (fee > 0n) messages.push({ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: MsgSend.encode(MsgSend.fromPartial({ fromAddress: signer.address, toAddress: req.feeTo ?? FEE_RECIPIENT.osmosis, amount: [{ denom: req.from.denom, amount: String(fee) }] })).finish() });
        const est = await C.estimate(signer, messages, { fetcher, memo: "Swap via AgentSignal Trader" });
        const need = BigInt(est.feeUnits) + (req.from.denom === OSMO.denom ? req.amount : 0n);
        if (osmo < need) throw new Error(`The wallet needs ${est.fee.toFixed(4)} OSMO for the network fee and holds ${fmtAmount(osmo, 6)}. Nothing was sent.`);
        yield { step: 0, status: "Signing…" };
        const sent = await C.signAndSend(signer, est, { fetcher });
        links.push({ label: "Swap transaction", href: txUrl(chain, sent.hash) });
        if (!sent.confirmed) return { kind: "pending", text: "Sent, and Osmosis has not confirmed it yet. Check the transaction before trying again.", links };
        if (!sent.ok) throw new Error(`Osmosis refused the swap: ${sent.error}. Nothing changed but the network fee.`);
        // What arrived is read from the wallet, not taken from the quote.
        const after = await read(req.to, signer.address, { fetcher }).catch(() => null);
        const paidFeeInTo = req.to.denom === OSMO.denom ? BigInt(est.feeUnits) : 0n;
        const received = after != null && after + paidFeeInTo > before ? after + paidFeeInTo - before : r.out;
        ctx.record?.({ kind: "swap", chain: "osmosis", hash: sent.hash, spent: req.amount, spentToken: req.from, received, receivedToken: req.to, arrived: true, wallet: signer.name, via: "Osmosis" });
        return { kind: "success", text: `Done. Received ${fmtAmount(received, req.to.decimals)} ${req.to.symbol} on Osmosis.`, links };
      } catch (e) {
        return { kind: "error", text: String(e?.message ?? "Swap failed").split("\n")[0], links };
      }
    },
  };
}
export const osmosisProvider = makeOsmosisProvider();
