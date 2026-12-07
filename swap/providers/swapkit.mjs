/**
 * SwapKit provider: one-transaction cross-chain swaps through SwapKit's aggregated
 * providers (THORChain, NEAR Intents, Chainflip, Maya…). Ported from toknwrks
 * lib/swap/providers/swapkit.ts.
 *
 * Who pays:
 *   EVM chains     a key wallet or a vault share (swap/senders.mjs)
 *   Cosmos Hub     a Keplr-key wallet or the older vault: one send with the swap's memo
 *   Bitcoin, Dogecoin, Litecoin, Bitcoin Cash
 *                  nobody in the app. SwapKit opens a deposit address, the owner pays it
 *                  from their own wallet, and the swap is followed by its channel id.
 *                  Only `simpleTransfer` routes work this way; memo routes need a wallet.
 *   Solana         receive only: the app holds no Solana key.
 *
 * The fee level goes with each quote (`affiliateFee`); who it pays is set in the SwapKit
 * dashboard of the key in use. SwapKit caps swaps at $1,000 on the site's key.
 *
 * Every transaction SwapKit builds is checked against the wallet and the quoted amount
 * before it is signed, and an ERC-20 allowance is cut down to the exact amount.
 */

import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { getChain, txUrl } from "../chains.mjs";
import { NATIVE_TOKEN, findAsset, findAssetBySwapkit, fromUnits, fmtAmount } from "../assets.mjs";
import * as apis from "../apis.mjs";
import { approveRaw, senderAddress } from "../senders.mjs";
import * as cosmosTx from "../../cosmos/tx.mjs";

const APPROVE_SELECTOR = "0x095ea7b3";
const TRACK_POLL_MS = 5000, DEPOSIT_POLL_MS = 10_000;
const MSG_SEND = "/cosmos.bank.v1beta1.MsgSend";
/** A fresh build may quote this much less than the displayed route before the swap is stopped. */
const MAX_REQUOTE_DROP_BPS = 100n;
const PROVIDER_LABEL = { NEAR: "NEAR Intents", FLASHNET: "Flashnet", THORCHAIN: "THORChain", THORCHAIN_STREAMING: "THORChain", MAYACHAIN: "Maya", MAYACHAIN_STREAMING: "Maya", CHAINFLIP: "Chainflip", CHAINFLIP_STREAMING: "Chainflip", GARDEN: "Garden", HARBOR: "Harbor", MAYAN: "Mayan", PACTSWAP: "PactSwap", ONEINCH: "1inch" };
const TERMINAL_FAILURES = ["failed", "dropped", "reverted", "retries_exceeded"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** SwapKit amounts are decimal strings; cut any digits past the asset's precision. */
export const toBase = (decimal, decimals) => { const [i, f = ""] = String(decimal).split("."); return BigInt(i + f.slice(0, decimals).padEnd(decimals, "0")); };

/** Which kinds of transaction the app can make on the source chain. */
function signable(from, route) {
  const signs = getChain(from.chain).signs;
  if (signs === "evm") return route.txHint === "simpleTransfer" || route.txHint === "contractCall";
  if (signs === "cosmos" || signs === "solana") return route.txHint === "simpleTransfer" || route.txHint === "transferWithMemo";
  // Paid from an outside wallet, which can make a plain send but not attach a swap memo.
  return signs === "deposit" && route.txHint === "simpleTransfer";
}

function checkEvmTx(tx, owner) {
  const ok = tx && tx.from?.toLowerCase() === owner.toLowerCase() && /^0x[0-9a-fA-F]{40}$/.test(tx.to ?? "") && /^0x[0-9a-fA-F]*$/.test(tx.data ?? "");
  if (!ok) throw new Error("SwapKit returned a transaction that does not match this wallet. Nothing was signed.");
}

/** A Cosmos route must be exactly one send of the quoted amount from this wallet. */
export function checkCosmosTx(tx, from, amount, owner) {
  const [msg] = tx?.msgs ?? [], coin = msg?.value?.amount?.[0];
  const ok = tx.chainId === getChain(from.chain).swapkitChainId && tx.msgs.length === 1 && msg.typeUrl === MSG_SEND && msg.value.fromAddress === owner
    && typeof msg.value.toAddress === "string" && msg.value.amount.length === 1 && coin.denom === from.denom && BigInt(coin.amount) === amount;
  if (!ok) throw new Error("SwapKit returned a transaction that does not match this swap. Nothing was signed.");
}

export function makeSwapkitProvider(deps = {}) {
  const A = deps.apis ?? apis, pause = deps.sleep ?? sleep, now = deps.now ?? Date.now;

  /** Follows a swap whose source transaction is already sent, until it settles or the wait runs out. */
  async function* watchTrack(pending, ctx) {
    const from = findAsset(pending.fromId), to = findAsset(pending.toId), { links } = pending;
    if (!from || !to) { ctx.clearPending?.(); return { kind: "error", text: "The saved swap refers to an asset that is no longer listed.", links }; }
    const chainId = getChain(from.chain).swapkitChainId;
    yield { step: 0, status: "Swapping…" };
    // Allow three times the estimate, and at least ten minutes, counted from when the transaction was sent.
    const deadline = pending.savedAt + Math.max(pending.etaSeconds * 3, 600) * 1000;
    while (now() < deadline) {
      if (ctx.signal?.aborted) return { kind: "pending", text: "Stopped watching. The swap carries on; follow it on the tracker.", links };
      await pause(deps.trackPollMs ?? TRACK_POLL_MS);
      let status;
      // The tracker 404s until it has indexed the transaction; keep polling.
      try { ({ status } = await A.swapkitTrack({ hash: pending.hash, chainId }, deps)); } catch { continue; }
      if (status === "completed") { ctx.clearPending?.(); return { kind: "success", text: `Done. About ${fmtAmount(pending.amountOut, to.decimals)} ${to.symbol} sent to ${getChain(to.chain).name}.`, links }; }
      if (status === "refunded" || status === "partially_refunded") { ctx.clearPending?.(); return { kind: "error", text: `The swap could not complete and ${from.symbol} was refunded to the wallet.`, links }; }
      if (TERMINAL_FAILURES.includes(status)) { ctx.clearPending?.(); return { kind: "error", text: `The swap ended as "${status}". Open the tracker for details.`, links }; }
    }
    ctx.clearPending?.();
    return { kind: "pending", text: "Sent. The swap is still in progress; follow it on the tracker.", links };
  }

  /** Shows the deposit request and follows the channel until the swap settles or the address expires. */
  async function* watchDeposit(pending, ctx) {
    const from = findAsset(pending.fromId), to = findAsset(pending.toId);
    if (!from || !to) { ctx.clearPending?.(); return { kind: "error", text: "The saved swap refers to an asset that is no longer listed.", links: [] }; }
    const amount = BigInt(pending.amount);
    const deposit = { address: pending.depositAddress, amount: fromUnits(amount, from.decimals), symbol: from.symbol, chain: getChain(from.chain).name, expiresAt: pending.expiresAt ?? null,
      uri: `${pending.depositAddress.includes(":") ? "" : `${from.chain}:`}${pending.depositAddress}?amount=${fromUnits(amount, from.decimals)}` };
    let seen = false;
    while (!pending.expiresAt || now() < pending.expiresAt) {
      if (ctx.signal?.aborted) return { kind: "pending", text: seen ? "Stopped watching. Your payment was received and the swap carries on." : "Stopped watching. The deposit address stays open until it expires; do not pay it unless you mean to.", links: [] };
      // Once funds are seen the address must not be paid again, so the request is no longer shown.
      yield seen ? { step: 0, status: `${from.symbol} received. Swapping…` } : { step: 0, status: `Waiting for your ${from.symbol}…`, deposit };
      await pause(deps.depositPollMs ?? DEPOSIT_POLL_MS);
      let track;
      try { track = await A.swapkitTrack({ depositChannelId: pending.ref }, deps); } catch { continue; }
      if (track.status === "completed") { ctx.clearPending?.(); return { kind: "success", text: `Done. About ${fmtAmount(pending.amountOut, to.decimals)} ${to.symbol} sent to ${getChain(to.chain).name}.`, links: [] }; }
      if (track.status === "refunded" || track.status === "partially_refunded") { ctx.clearPending?.(); return { kind: "error", text: `The swap could not complete and ${from.symbol} was refunded to your address.`, links: [] }; }
      if (TERMINAL_FAILURES.includes(track.status)) { ctx.clearPending?.(); return { kind: "error", text: `The swap ended as "${track.status}".`, links: [] }; }
      if (track.status !== "not_started" && track.status !== "unknown") seen = true;
    }
    ctx.clearPending?.();
    return seen ? { kind: "pending", text: `Your ${from.symbol} was received and the swap is still in progress.`, links: [] }
      : { kind: "error", text: "The deposit address expired before a payment was seen. Do not send to it now; get a new quote.", links: [] };
  }

  return {
    id: "swapkit",
    label: "SwapKit",
    paysElsewhere: true,
    supports: (from, to) => !!from.swapkit && !!to.swapkit && from.id !== to.id && getChain(from.chain).signs !== "none",

    async quote(req) {
      const { routes, declined = [] } = await A.swapkitQuote({ sellAsset: req.from.swapkit, buyAsset: req.to.swapkit, sellAmount: fromUnits(req.amount, req.from.decimals), slippagePct: req.slippagePct, feeBips: req.feeBips }, { signal: req.signal, ...deps });
      const signs = getChain(req.from.chain).signs;
      const wallet = signs === "evm" ? { kind: "evm-wallet" } : signs === "cosmos" ? { kind: "cosmos-wallet" } : signs === "solana" ? { kind: "solana-wallet" } : { kind: "source-address" };
      // SwapKit answers 200 with no routes when every provider declined, usually over the amount.
      if (!routes.length) {
        if (declined.some(m => /too small/i.test(m))) throw new Error(`${fromUnits(req.amount, req.from.decimals)} ${req.from.symbol} is too small for this pair. Try a larger amount.`);
        throw new Error(declined.length ? `No route for this amount. ${declined.join(" ")}` : "No routes found for this pair");
      }
      const usable = routes.filter(r => signable(req.from, r));
      if (!usable.length) throw new Error(signs === "deposit"
        ? `The routes for this pair need a memo on the ${req.from.symbol} payment, which a plain send from your wallet cannot carry. Not supported yet.`
        : "SwapKit has routes for this pair, but none the app can sign yet");
      return usable.map(r => {
        const via = [...new Set(r.providers.map(p => PROVIDER_LABEL[p] ?? p))];
        const affiliate = r.fees.find(f => f.type === "affiliate" && Number(f.amount) > 0);
        const feeAsset = affiliate && findAssetBySwapkit(affiliate.asset);
        const outbound = r.fees.find(x => x.type === "outbound" && Number(x.amount) > 0), outboundAsset = outbound && findAssetBySwapkit(outbound.asset);
        return {
          provider: "swapkit", via,
          amountOut: toBase(r.expectedBuyAmount, req.to.decimals),
          steps: [{ label: `${signs === "deposit" ? "Send" : "Swap"} ${req.from.symbol} to ${req.to.symbol} through ${via.join(" + ")}` }],
          ourFee: affiliate && feeAsset ? { amount: toBase(affiliate.amount, feeAsset.decimals), asset: feeAsset, bips: affiliate.amountBps ?? 0 } : undefined,
          // Everything that does not arrive, fees and price impact together, as SwapKit reports it (negative = a loss).
          feePct: typeof r.totalSlippageBps === "number" && r.totalSlippageBps < 0 ? -r.totalSlippageBps / 100 : undefined,
          payoutFee: outbound && outboundAsset ? { amount: toBase(outbound.amount, outboundAsset.decimals), asset: outboundAsset } : undefined,
          etaSeconds: Math.round(r.estimatedTime?.total ?? 60),
          needs: [wallet, { kind: "recipient" }],
          raw: { routeId: r.routeId },
        };
      });
    },

    async *execute(route, req, ctx) {
      const { routeId } = route.raw, links = [];
      const at = status => ({ step: 0, status });
      const chain = getChain(req.from.chain);
      try {
        if (!ctx.destinationAddress) throw new Error(`Enter the ${getChain(req.to.chain).name} address to receive ${req.to.symbol}.`);
        const byDeposit = chain.signs === "deposit";
        const cosmos = chain.signs === "cosmos" ? await ctx.cosmos(chain.key) : null;
        const solana = chain.signs === "solana" ? ctx.solana : null;
        const source = byDeposit ? ctx.sourceAddress : solana ? solana.address : cosmos ? cosmos.address : ctx.evm ? senderAddress(ctx.evm, chain.key) : null;
        if (!source) throw new Error(byDeposit ? `Enter your ${chain.name} address first. Refunds go there.` : "Choose a wallet to pay from first.");

        yield at(byDeposit ? "Opening deposit address…" : "Building transaction…");
        const built = await A.swapkitSwap({ routeId, sourceAddress: source, destinationAddress: ctx.destinationAddress, disableBuildTx: byDeposit }, deps);
        // /v3/swap re-prices the route. Stop if it now pays noticeably less than what was shown.
        const fresh = toBase(built.expectedBuyAmount, req.to.decimals);
        if (fresh * 10_000n < route.amountOut * (10_000n - MAX_REQUOTE_DROP_BPS)) throw new Error(`The price moved: this route now returns ${fmtAmount(fresh, req.to.decimals)} ${req.to.symbol}. Get a new quote and try again. Nothing was sent.`);

        if (byDeposit) {
          if (!built.targetAddress || !built.depositChannelId || !new RegExp(chain.addressPattern).test(built.targetAddress)) throw new Error("SwapKit did not return a usable deposit address for this route.");
          const pending = { kind: "deposit", savedAt: now(), provider: "swapkit", fromId: req.from.id, toId: req.to.id, amount: String(req.amount), amountOut: String(fresh),
            depositAddress: built.targetAddress, expiresAt: built.depositChannelExpiration ? built.depositChannelExpiration * 1000 : undefined, ref: built.depositChannelId };
          ctx.savePending?.(pending);
          return yield* watchDeposit(pending, ctx);
        }

        let hash;
        if (built.txType === "EVM" && chain.kind === "evm" && ctx.evm) {
          const sender = ctx.evm, owner = sender.address, tx = built.tx;
          checkEvmTx(tx, owner);
          if (built.approvalTx) {
            checkEvmTx(built.approvalTx, owner);
            // An approval is a call to approve() on the token being sold, nothing else. The amount is cut to what is sold.
            const token = req.from.evm.address, a = built.approvalTx;
            if (token === NATIVE_TOKEN || a.to.toLowerCase() !== token || !a.data.startsWith(APPROVE_SELECTOR) || a.data.length !== 138) throw new Error("SwapKit returned an unexpected approval transaction. Nothing was signed.");
            yield at(`Allow ${req.from.symbol}…`);
            await sender.send(chain.key, approveRaw(token, "0x" + a.data.slice(34, 74), req.amount, `Allow ${fmtAmount(req.amount, req.from.decimals)} ${req.from.symbol} on ${chain.name}`));
          }
          yield at("Sending…");
          ({ hash } = await sender.send(chain.key, { to: tx.to, data: tx.data || "0x", value: BigInt(tx.value || "0"), gas: tx.gas, label: route.steps[0].label }));
          links.push({ label: "Source transaction", href: txUrl(chain, hash) });
        } else if (built.txType === "COSMOS" && cosmos) {
          const tx = built.tx;
          checkCosmosTx(tx, req.from, req.amount, cosmos.address);
          yield at("Signing…");
          const C = deps.cosmosTx ?? cosmosTx;
          // The memo carries the swap instruction; it must go out exactly as given. The fee is worked out here, not taken from SwapKit.
          const message = { typeUrl: MSG_SEND, value: MsgSend.encode(MsgSend.fromPartial(tx.msgs[0].value)).finish() };
          const est = await C.estimate(cosmos, [message], { memo: tx.memo ?? "" });
          const sent = await C.signAndSend(cosmos, est);
          hash = sent.hash;
          links.push({ label: "Source transaction", href: txUrl(chain, hash) });
          if (sent.confirmed && !sent.ok) throw new Error(`${chain.name} refused the transaction: ${sent.error}`);
        } else if (built.txType === "SERIALIZED_BASE64" && solana) {
          if (typeof built.tx !== "string" || !built.targetAddress) throw new Error("SwapKit did not return a usable Solana transaction. Nothing was signed.");
          // The payment and nothing else: read instruction by instruction, then run read-only as the wallet
          await (deps.checkSolanaTx ?? (await import("../../solana/swap-tx.mjs")).checkSwapTransaction)(built.tx, { owner: solana.address, target: built.targetAddress, mint: req.from.mint, amount: req.amount, decimals: req.from.decimals });
          const S = deps.solanaSend ?? await import("../../solana/send.mjs");
          await S.simulate(built.tx, solana.address, [], deps);
          yield at("Signing…");
          const sent = await solana.send(built.tx, { label: route.steps[0].label });
          hash = sent.signature;
          links.push({ label: "Source transaction", href: txUrl(chain, hash) });
        } else throw new Error(`This route needs a ${built.txType} transaction, which the app cannot sign yet. Nothing was sent.`);

        ctx.record?.({ kind: "swap", chain: chain.key, hash, spent: req.amount, spentToken: req.from, received: route.amountOut, receivedToken: req.to, arrived: false, wallet: (solana ?? ctx.evm ?? cosmos)?.name, via: route.via.join(" + "), to: ctx.destinationAddress });
        links.push({ label: "Track", href: `https://track.swapkit.dev/?hash=${hash}` });
        // From here the swap runs without the wallet, so it can be followed again after a restart.
        const pending = { kind: "track", savedAt: now(), provider: "swapkit", fromId: req.from.id, toId: req.to.id, amount: String(req.amount), amountOut: String(route.amountOut), hash, links, etaSeconds: route.etaSeconds };
        ctx.savePending?.(pending);
        return yield* watchTrack(pending, ctx);
      } catch (e) {
        return { kind: e?.inFlight ? "pending" : "error", text: String(e?.shortMessage ?? e?.message ?? "Swap failed").split("\n")[0], links };
      }
    },

    resume(pending, ctx) {
      if (pending.kind === "deposit") return watchDeposit(pending, ctx);
      if (pending.kind === "track") return watchTrack(pending, ctx);
      throw new Error(`SwapKit cannot resume a "${pending.kind}" swap`);
    },
  };
}
export const swapkitProvider = makeSwapkitProvider();
