/**
 * bitcoin/vault-pay.mjs — a Bitcoin payment with a memo, signed by a Vultisig vault share.
 * The `run` of a vaults.mjs signing job (as swap/senders.mjs rawVaultRun is for EVM).
 *
 * The Vultisig SDK builds the transaction itself (`prepareSendTx` with a memo: its own way of
 * starting a THORChain swap from Bitcoin), so there is no PSBT of ours to compare with afterwards.
 * Instead: before signing, the prepared payment must name the address, the amount and the memo
 * asked for; afterwards the transaction is looked for at the vault's address and must pay that
 * address that amount.
 *
 * A Fast Vault's transaction is sent by this app. A Secure Vault's other device sends it; if it
 * has not appeared after a while the app hands in the same signed transaction (never a second one).
 *
 * NOT RUN WITH A REAL VAULT (2026-12-05). Proven only with stand-ins: what fee the SDK picks,
 * and whether its transaction is laid out as THORChain asks, have not been seen.
 */
import { readFileSync } from "fs";
import * as chain from "./chain.mjs";
import { P2WPKH } from "./address.mjs";

const wait = ms => new Promise(r => setTimeout(r, ms));
const firstLine = e => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 220);
const short = a => (a ? a.slice(0, 8) + "…" + a.slice(-4) : "");

/** The vault's newest transaction that pays `to` exactly `amount` sats, or null. */
export async function findPayment(from, to, amount, deps = {}) {
  const txs = await (deps.chain ?? chain).recentTxs(from, deps);
  return txs.find(t => t.outputs.some(o => o.address === to && BigInt(o.value) === BigInt(amount)))?.txid ?? null;
}

/**
 * payment: { from (the share's bc1q address), to, amount (sats, bigint), memo, minFeeRate? }
 * → { seen: true, txid } | { seen: false, note }
 */
export function bitcoinVaultRun(payment, deps = {}) {
  return async ({ vultPath, password, kind, signal, onQRCodeReady, onDeviceJoined, setStage }) => {
    const fast = kind === "fast_vault", C = deps.chain ?? chain;
    const { from, to, memo } = payment, amount = BigInt(payment.amount);
    if (!P2WPKH.test(from) || !P2WPKH.test(to) || from === to) throw new Error("The payment needs two different native segwit (bc1q) addresses. Nothing was signed.");
    const { Vultisig, MemoryStorage, Chain } = deps.sdk ?? await import("@vultisig/sdk");
    const sdk = new Vultisig({ storage: new MemoryStorage(), onPasswordRequired: password ? async () => password : undefined });
    await sdk.initialize();
    const content = (deps.readFile ?? readFileSync)(vultPath, "utf8");
    const vault = await sdk.importVault(content, sdk.isVaultEncrypted(content) ? password : undefined);
    const me = await vault.address(Chain.Bitcoin);
    if (me !== from) throw new Error(`The share on disk pays from ${short(me)}, not from this wallet's Bitcoin address (${short(from)}). Nothing was signed.`);
    // Already there? Then this is a second attempt at a payment that went out.
    if (await findPayment(from, to, amount, deps).catch(() => null)) throw new Error("A payment of this amount to this address is already on its way from the vault. Nothing was signed.");

    const feeRate = Math.max(await C.getFeeRate(deps), payment.minFeeRate ?? 0);
    if (!(feeRate >= 1 && feeRate <= 500)) throw new Error(`Refusing to pay a fee rate of ${feeRate} sat/vB.`);
    const transaction = await vault.prepareSendTx({ coin: { chain: Chain.Bitcoin, address: me, decimals: 8, ticker: "BTC" }, receiver: to, amount, memo, feeSettings: { byteFee: BigInt(Math.ceil(feeRate)) } });
    // What goes to the other party must be the payment asked for: this address, this amount, this memo.
    if (transaction.toAddress !== to || BigInt(transaction.toAmount || 0) !== amount || (transaction.memo ?? "") !== memo) throw new Error("The prepared payment is not the one that was asked for. Nothing was signed.");
    const messageHashes = await vault.extractMessageHashes(transaction);
    if (!messageHashes.length) throw new Error("The vault prepared nothing to sign.");

    const signature = await vault.sign({ transaction, chain: Chain.Bitcoin, messageHashes }, { signal, onQRCodeReady, onDeviceJoined });
    setStage?.(fast ? "Signed. Sending it to Bitcoin…" : "Signed by both. Waiting for the payment to appear on Bitcoin…");
    let submittedHere = false, sendError = null, sentId = null;
    const submit = async () => { submittedHere = true; try { sentId = await vault.broadcastTx({ chain: Chain.Bitcoin, keysignPayload: transaction, signature }); sendError = null; } catch (e) { sendError = firstLine(e); } };
    if (fast) await submit();
    const started = Date.now(), poll = deps.pollMs ?? 4000;
    while (Date.now() - started < (deps.followMs ?? 150_000)) {
      const txid = await findPayment(from, to, amount, deps).catch(() => null);
      if (txid) return { seen: true, txid };
      if (signal?.aborted) break;
      await wait(poll);
      if (!submittedHere && Date.now() - started > (deps.resubmitAfterMs ?? 40_000)) await submit();
    }
    return { seen: false, txid: typeof sentId === "string" ? sentId : null, note: fast && sendError
      ? `It was signed, but Bitcoin did not take the payment (${sendError}). Check the vault's activity before trying again.`
      : `${fast ? "It was signed and sent" : "Both devices signed"}, but the payment has not appeared at the vault's address yet. Check the vault's activity before trying again: trying again now could pay twice.` };
  };
}
