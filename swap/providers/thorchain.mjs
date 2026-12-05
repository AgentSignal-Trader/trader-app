/**
 * THORChain provider: a swap straight through THORChain, with no aggregator in between.
 * Ported from toknwrks lib/swap/providers/thorchain.ts (2026-12-05); keep the two in step.
 * No cap on the swap size (SwapKit's key has one), and the fee goes to the site's own THORName.
 *
 * A swap is ONE payment of the input asset to THORChain's inbound address, carrying a memo
 * that names the output asset, the recipient, the price limit and the affiliate. Nothing else.
 * Quotes and tracking come from the toknwrks site (swap/apis.mjs: thorQuote, thorTrack), which
 * sets the affiliate; this app only sends how much (`feeBips`).
 *
 * Who pays:
 *   Cosmos Hub ATOM   a Keplr-key wallet or the older vault: one send with the memo.
 *   Bitcoin           a Bitcoin wallet in the app (swap/senders.mjs bitcoinSender): one payment
 *                     with the memo in an OP_RETURN. A deposit from outside cannot carry a memo.
 * Not built: EVM sources (they need THORChain's router, not a plain send).
 *
 * Before signing, in order: a fresh quote that names the destination (the inbound address
 * rotates, so the displayed quote's is never used); refused if it pays over 1% less than was
 * shown; the address and memo are checked against this swap; and the address is looked up
 * among THORChain's active vaults on a node the site does not run. Any of these failing
 * sends nothing.
 */

import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { getChain, txUrl } from "../chains.mjs";
import { findAsset, fmtAmount } from "../assets.mjs";
import * as apis from "../apis.mjs";
import * as cosmosTx from "../../cosmos/tx.mjs";

/** Chain prefixes THORChain has pools on, as SwapKit identifiers spell them (the two notations agree). */
const THOR_CHAINS = new Set(["BTC", "ETH", "BASE", "BSC", "AVAX", "DOGE", "LTC", "BCH", "GAIA", "SOL"]);
const THOR_DECIMALS = 8n;
const MSG_SEND = "/cosmos.bank.v1beta1.MsgSend";
const TRACK_POLL_MS = 6000;
/** A fresh quote may pay this much less than the displayed route before the swap is stopped. */
const MAX_REQUOTE_DROP_BPS = 100n;
/** Do not start a payment this close to the inbound address expiring. */
const MIN_EXPIRY_MARGIN_S = 120;
const THORNODE = "https://gateway.liquify.com/chain/thorchain_api";
const sleep = ms => new Promise(r => setTimeout(r, ms));

const onThorchain = a => !!a.swapkit && THOR_CHAINS.has(a.swapkit.split(".")[0].toUpperCase());
const isAtom = a => a.swapkit === "GAIA.ATOM" && a.denom === "uatom";
const isBitcoin = a => a.swapkit === "BTC.BTC" && a.chain === "bitcoin";
/** A Bitcoin memo travels in an OP_RETURN output, which holds 80 bytes. */
const MAX_BTC_MEMO_BYTES = 80;
const clampSlippage = pct => Math.min(5, Math.max(0.05, pct));

/** Asset base units to THORChain's 1e8 units and back. Digits THORChain cannot hold are dropped. */
export const toThor = (amount, decimals) => { const d = BigInt(decimals); return d >= THOR_DECIMALS ? amount / 10n ** (d - THOR_DECIMALS) : amount * 10n ** (THOR_DECIMALS - d); };
export const fromThor = (amount, decimals) => { const d = BigInt(decimals); return d >= THOR_DECIMALS ? amount * 10n ** (d - THOR_DECIMALS) : amount / 10n ** (THOR_DECIMALS - d); };

/** The payment only becomes a swap if it goes to THORChain's address with THORChain's memo. Throws when either does not fit. */
export function checkPayment(q, { chain, owner, destination, now = Date.now() }) {
  const { inboundAddress, memo, expiry } = q;
  const ok = typeof inboundAddress === "string" && typeof memo === "string"
    && new RegExp(chain.addressPattern).test(inboundAddress) && inboundAddress !== owner
    && memo.startsWith("=:") && memo.toLowerCase().includes(String(destination).toLowerCase());
  if (!ok) throw new Error("THORChain returned payment details that do not match this swap. Nothing was sent.");
  if (expiry && expiry - now / 1000 < MIN_EXPIRY_MARGIN_S) throw new Error("THORChain's payment address is about to change. Get a new quote and try again. Nothing was sent.");
}

/** Is `address` one of THORChain's active vaults on `code` (GAIA, BTC…)? Asked of a public node, not of the site that quoted. */
export async function isActiveVault(address, code, { fetcher = fetch } = {}) {
  const res = await fetcher(`${THORNODE}/thorchain/vaults/asgard`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const vaults = await res.json();
  if (!Array.isArray(vaults)) throw new Error("no vault list");
  return vaults.some(v => v.status === "ActiveVault" && (v.addresses ?? []).some(a => a.chain === code && a.address === address));
}

export function makeThorchainProvider(deps = {}) {
  const A = deps.apis ?? apis, pause = deps.sleep ?? sleep, now = deps.now ?? Date.now;

  const fetchQuote = (req, slippagePct, destination, signal) => A.thorQuote({
    fromAsset: req.from.swapkit, toAsset: req.to.swapkit, amount: toThor(req.amount, req.from.decimals).toString(),
    feeBips: req.feeBips, slippage: clampSlippage(slippagePct), ...(destination ? { destination } : {}),
  }, { signal, ...deps });

  function checkMinimum(q, req) {
    const min = BigInt(q.minAmountIn ?? "0");
    if (min > toThor(req.amount, req.from.decimals)) throw new Error(`THORChain takes no less than ${fmtAmount(fromThor(min, req.from.decimals), req.from.decimals)} ${req.from.symbol}.`);
  }

  /** Follows a swap whose source transaction is sent, until THORChain pays out, refunds, or the wait runs out. */
  async function* watchTrack(pending, ctx) {
    const from = findAsset(pending.fromId), to = findAsset(pending.toId), { links } = pending;
    if (!from || !to) { ctx.clearPending?.(); return { kind: "error", text: "The saved swap refers to an asset that is no longer listed.", links }; }
    yield { step: 0, status: "Waiting for THORChain to see the payment…" };
    // Payouts on Bitcoin-style chains wait for a block, so allow at least twenty minutes.
    const deadline = pending.savedAt + Math.max(pending.etaSeconds * 3, 1200) * 1000;
    while (now() < deadline) {
      if (ctx.signal?.aborted) return { kind: "pending", text: "Stopped watching. The swap carries on; follow it on the tracker.", links };
      await pause(deps.trackPollMs ?? TRACK_POLL_MS);
      let state;
      try { state = await A.thorTrack({ hash: pending.hash }, deps); } catch { continue; }
      if (state.status === "completed") { ctx.clearPending?.(); return { kind: "success", text: `Done. About ${fmtAmount(pending.amountOut, to.decimals)} ${to.symbol} sent to ${getChain(to.chain).name}.`, links }; }
      if (state.status === "refunded") { ctx.clearPending?.(); return { kind: "error", text: `THORChain could not complete the swap and refunded the ${from.symbol}, less its network fee.`, links }; }
      if (state.observed) yield { step: 0, status: "Swapping on THORChain…" };
    }
    ctx.clearPending?.();
    return { kind: "pending", text: "Sent. The swap is still in progress; follow it on the tracker.", links };
  }

  return {
    id: "thorchain",
    label: "THORChain",
    /** Pays an address on another chain, so the recipient need not be the paying wallet. */
    paysElsewhere: true,
    // The sources this provider can sign for so far.
    supports: (from, to) => from.id !== to.id && onThorchain(from) && onThorchain(to) && (isAtom(from) || isBitcoin(from)),

    async quote(req) {
      if (toThor(req.amount, req.from.decimals) <= 0n) throw new Error("Amount is too small for THORChain.");
      const q = await fetchQuote(req, req.slippagePct, null, req.signal);
      checkMinimum(q, req);
      const fee = fromThor(BigInt(q.affiliateFee ?? "0"), req.to.decimals), payout = fromThor(BigInt(q.outboundFee ?? "0"), req.to.decimals);
      // The fees are in the output asset and already off the output, so their share is fees / (output + fees).
      // THORNode's own total_bps is not used: it understated a real loss (toknwrks notes, 2026-12-05).
      const out = Number(q.expectedAmountOut), fees = Number(q.totalFees);
      return [{
        provider: "thorchain", via: ["THORChain"],
        amountOut: fromThor(BigInt(q.expectedAmountOut), req.to.decimals),
        steps: [{ label: `Swap ${req.from.symbol} to ${req.to.symbol} through THORChain` }],
        priceImpactPct: q.slippageBps / 100,
        ourFee: fee > 0n ? { amount: fee, asset: req.to, bips: req.feeBips } : undefined,
        feePct: fees > 0 && out + fees > 0 ? (fees / (out + fees)) * 100 : undefined,
        payoutFee: payout > 0n ? { amount: payout, asset: req.to } : undefined,
        etaSeconds: q.etaSeconds,
        needs: [{ kind: isBitcoin(req.from) ? "bitcoin-wallet" : "cosmos-wallet" }, { kind: "recipient" }],
        raw: null,
      }];
    },

    async *execute(route, req, ctx) {
      const links = [], at = status => ({ step: 0, status });
      const chain = getChain(req.from.chain);
      try {
        const destination = ctx.destinationAddress;
        if (!destination) throw new Error(`Enter the ${getChain(req.to.chain).name} address to receive ${req.to.symbol}.`);
        const fromBitcoin = isBitcoin(req.from);
        if (fromBitcoin && !ctx.bitcoin) throw new Error("Choose a Bitcoin wallet in this app to pay from.");
        const cosmos = fromBitcoin ? null : await ctx.cosmos(chain.key);
        const payer = fromBitcoin ? ctx.bitcoin : cosmos;

        yield at("Getting payment details from THORChain…");
        const q = await fetchQuote(req, ctx.slippagePct, destination, ctx.signal);
        checkMinimum(q, req);
        const fresh = fromThor(BigInt(q.expectedAmountOut), req.to.decimals);
        if (fresh * 10_000n < route.amountOut * (10_000n - MAX_REQUOTE_DROP_BPS)) throw new Error(`The price moved: this route now returns ${fmtAmount(fresh, req.to.decimals)} ${req.to.symbol}. Get a new quote and try again. Nothing was sent.`);
        checkPayment(q, { chain, owner: payer.address, destination, now: now() });
        if (fromBitcoin && Buffer.byteLength(q.memo, "utf8") > MAX_BTC_MEMO_BYTES) throw new Error("The swap instruction for this pair is too long for a Bitcoin payment. Nothing was sent.");
        // The site named the address. A node the site does not run must agree it is THORChain's.
        let known;
        try { known = await (deps.isActiveVault ?? isActiveVault)(q.inboundAddress, chain.swapkitCode, deps); }
        catch (e) { throw new Error(`THORChain's payment address could not be checked (${String(e.message).slice(0, 80)}). Nothing was sent.`); }
        if (!known) throw new Error("The payment address is not one of THORChain's active vaults. Nothing was sent.");
        if (ctx.signal?.aborted) throw new Error("Stopped. Nothing was sent.");

        yield at("Signing…");
        let hash;
        if (fromBitcoin) {
          // The memo is the swap instruction; it must go out exactly as THORChain gave it.
          ({ txid: hash } = await payer.pay({ to: q.inboundAddress, amount: req.amount, memo: q.memo, minFeeRate: q.minFeeRate, label: route.steps[0].label }));
          links.push({ label: "Source transaction", href: txUrl(chain, hash) });
        } else {
          const C = deps.cosmosTx ?? cosmosTx;
          // The memo is the swap instruction; it must go out exactly as THORChain gave it.
          const message = { typeUrl: MSG_SEND, value: MsgSend.encode(MsgSend.fromPartial({ fromAddress: cosmos.address, toAddress: q.inboundAddress, amount: [{ denom: req.from.denom, amount: req.amount.toString() }] })).finish() };
          const est = await C.estimate(cosmos, [message], { memo: q.memo });
          const sent = await C.signAndSend(cosmos, est);
          hash = sent.hash;
          links.push({ label: "Source transaction", href: txUrl(chain, hash) });
          if (sent.confirmed && !sent.ok) throw new Error(`${chain.name} refused the transaction: ${sent.error}`);
        }

        ctx.record?.({ kind: "swap", chain: chain.key, hash, spent: req.amount, spentToken: req.from, received: fresh, receivedToken: req.to, arrived: false, wallet: payer.name, via: "THORChain", to: destination });
        links.push({ label: "Track", href: `https://thorchain.net/tx/${hash}` });
        // From here the swap runs without the wallet, so it can be followed again after a restart.
        const pending = { kind: "track", savedAt: now(), provider: "thorchain", fromId: req.from.id, toId: req.to.id, amount: String(req.amount), amountOut: String(fresh), hash, links, etaSeconds: q.etaSeconds };
        ctx.savePending?.(pending);
        return yield* watchTrack(pending, ctx);
      } catch (e) {
        return { kind: e?.inFlight ? "pending" : "error", text: String(e?.shortMessage ?? e?.message ?? "Swap failed").split("\n")[0], links };
      }
    },

    resume(pending, ctx) {
      if (pending.kind === "track") return watchTrack(pending, ctx);
      throw new Error(`THORChain cannot resume a "${pending.kind}" swap`);
    },
  };
}
export const thorchainProvider = makeThorchainProvider();
