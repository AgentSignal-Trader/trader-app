/**
 * solana/send.mjs — signing and sending a Solana transaction, whoever signs, and the read-only
 * run that comes before it.
 *
 * A transaction arrives here unsigned, as base64 (from SwapKit, Jupiter, or built by raydium/).
 * Rules, the same for every signer:
 *   the wallet is the fee payer, and the only signer apart from keys the builder made itself
 *   (`extra`: the new position's mint when a Raydium position is opened)
 *   it is run read-only first (`simulate`), and what it does to the wallet is judged by the caller
 *   a fresh blockhash is put in just before signing, so slow approval does not sign a dead one
 *   a signature is checked against the wallet's public key before anything is sent
 *   "sent, not seen" is InFlight (may still land), never "failed", and never sent twice
 *
 * Who signs:
 *   key wallet     solana/keys.mjs, the key read from the Keychain at that moment
 *   Fast Vault     the share and the password sign the message bytes (`vault.signBytes`); the
 *                  app sends the transaction
 *   Secure Vault   the phone must be shown something, so the transaction travels as the SDK's
 *                  raw-Solana payload (`signSolana`), built here from a payload the SDK prepared.
 *                  The phone sends it; after 40 s the app hands in the same signed bytes.
 * NO VAULT SIGNATURE ON SOLANA HAS BEEN SEEN (2026-12-06): proven with stand-ins only. A
 * signature that does not verify is refused here and nothing is sent.
 */
import { createPublicKey, verify as edVerify } from "crypto";
import { readFileSync } from "fs";
import { rpc, latestBlockhash, sendRaw, confirmSignature, EXPLORER_TX } from "./rpc.mjs";
import { base58Decode, base58Encode } from "./address.mjs";

export class InFlightError extends Error { constructor(message, hash = null) { super(message); this.hash = hash; this.inFlight = true; } }
const wait = ms => new Promise(r => setTimeout(r, ms));
const firstLine = e => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 220);
const web3 = () => import("@solana/web3.js");
export const txUrl = signature => EXPLORER_TX + signature;

/** base64 → { tx, legacy, message bytes, signer addresses }. */
export async function readTx(base64) {
  const { VersionedTransaction } = await web3();
  let tx;
  try { tx = VersionedTransaction.deserialize(Buffer.from(base64, "base64")); }
  catch { throw new Error("The transaction could not be read. Nothing was signed."); }
  const keys = tx.message.staticAccountKeys.map(k => k.toBase58());
  return { tx, signers: keys.slice(0, tx.message.header.numRequiredSignatures), payer: keys[0] };
}
const toBase64 = tx => Buffer.from(tx.serialize()).toString("base64");

/** The wallet pays the fee and nobody signs but the wallet and the keys the builder made. */
export async function checkSigners(base64, owner, extra = []) {
  const { signers, payer } = await readTx(base64);
  const allowed = new Set([owner, ...extra.map(k => k.publicKey.toBase58())]);
  if (payer !== owner || signers.some(s => !allowed.has(s)) || !signers.includes(owner)) throw new Error("The transaction is not signed by this wallet alone. Nothing was signed.");
}

/** Every account a transaction names, those it reaches through lookup tables included. */
export async function accountsOf(base64, deps = {}) {
  const { tx } = await readTx(base64);
  const out = new Set(tx.message.staticAccountKeys.map(k => k.toBase58()));
  const lookups = tx.message.addressTableLookups ?? [];
  if (lookups.length) {
    const { AddressLookupTableAccount } = await web3();
    const tables = (await rpc("getMultipleAccounts", [lookups.map(l => l.accountKey.toBase58()), { encoding: "base64", commitment: "confirmed" }], deps)).value;
    lookups.forEach((l, i) => {
      if (!tables[i]) throw new Error("A lookup table of the transaction could not be read. Nothing was signed.");
      const { addresses } = AddressLookupTableAccount.deserialize(Buffer.from(tables[i].data[0], "base64"));
      for (const index of [...l.writableIndexes, ...l.readonlyIndexes]) { if (!addresses[index]) throw new Error("The transaction names an account its lookup table does not hold. Nothing was signed."); out.add(addresses[index].toBase58()); }
    });
  }
  return out;
}

/**
 * Run a transaction read-only and say what it does to `owner`.
 * `tokenAccounts`: token accounts to watch (base58). → { lamports: Δ, tokens: Map(account → Δ raw), logs, units }
 * Throws when the chain would refuse it.
 */
export async function simulate(base64, owner, tokenAccounts = [], deps = {}) {
  // A transaction can only change accounts it names, so only those of the wallet's are watched
  // (the node also refuses to watch more accounts than the transaction has).
  const named = await accountsOf(base64, deps);
  const watch = [owner, ...new Set(tokenAccounts.filter(a => named.has(a)))];
  const before = (await rpc("getMultipleAccounts", [watch, { encoding: "jsonParsed", commitment: "confirmed" }], deps)).value;
  const sim = (await rpc("simulateTransaction", [base64, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "jsonParsed", addresses: watch } }], deps)).value;
  if (sim.err) {
    const why = (sim.logs ?? []).filter(l => /error|failed|insufficient/i.test(l)).slice(-1)[0] ?? JSON.stringify(sim.err);
    throw new Error(`Solana would refuse this transaction (${String(why).slice(0, 160)}). Nothing was signed.`);
  }
  const amountOf = a => (a?.data?.parsed?.info?.tokenAmount?.amount != null ? BigInt(a.data.parsed.info.tokenAmount.amount) : 0n);
  const tokens = new Map(tokenAccounts.map(a => [a, 0n]));
  watch.slice(1).forEach((account, i) => tokens.set(account, amountOf(sim.accounts?.[i + 1]) - amountOf(before[i + 1])));
  return { lamports: BigInt(sim.accounts?.[0]?.lamports ?? 0) - BigInt(before[0]?.lamports ?? 0), tokens, logs: sim.logs ?? [], units: sim.unitsConsumed ?? null };
}
/**
 * Something that hands another party lasting power over the wallet's tokens. No swap or liquidity action needs one.
 * `ownMint`: opening a position mints its token and then gives up the right to mint more (a SetAuthority on a
 * mint the transaction itself made), which is allowed there and nowhere else.
 */
export const grantsPower = (logs, { ownMint = false } = {}) => logs.some(l => (ownMint ? /Instruction: (Approve|ApproveChecked)\b/ : /Instruction: (Approve|ApproveChecked|SetAuthority)\b/).test(l));

function verifyEd(message, signature, address) {
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(base58Decode(address))]);
  try { return edVerify(null, Buffer.from(message), createPublicKey({ key: der, format: "der", type: "spki" }), Buffer.from(signature)); } catch { return false; }
}
/** A 64-byte signature out of whatever the vault returned, accepted only if it verifies for `address`. */
export function vaultSignature(result, message, address) {
  const hex = String(result?.signature ?? result ?? "").replace(/^0x/, "");
  const tries = [];
  if (/^[0-9a-fA-F]{128}$/.test(hex)) {
    const raw = Buffer.from(hex, "hex");
    // Threshold signers do not agree on byte order; the check below decides which one this is
    tries.push(raw, Buffer.concat([Buffer.from(raw.subarray(0, 32)).reverse(), Buffer.from(raw.subarray(32)).reverse()]));
  }
  if (result?.signatures?.[0]?.r && result.signatures[0].s) tries.push(Buffer.concat([Buffer.from(result.signatures[0].r.padStart(64, "0"), "hex"), Buffer.from(result.signatures[0].s.padStart(64, "0"), "hex")]));
  const good = tries.find(sig => sig.length === 64 && verifyEd(message, sig, address));
  if (!good) throw new Error("The vault's signature does not verify for this wallet. Nothing was sent.");
  return good;
}

/** Put in a fresh blockhash, let the builder's own keys sign, and return the transaction ready for the wallet. */
async function freshen(base64, extra, deps) {
  const { tx } = await readTx(base64);
  const { blockhash, lastValidBlockHeight } = await (deps.latestBlockhash ?? latestBlockhash)(deps);
  tx.message.recentBlockhash = blockhash;
  if (extra.length) tx.sign(extra);
  return { tx, lastValidBlockHeight };
}

async function follow(signature, deps) {
  const seen = await (deps.confirmSignature ?? confirmSignature)(signature, { timeoutMs: deps.followMs ?? 90_000, pollMs: deps.pollMs, ...deps });
  if (seen === "failed") throw new Error("The transaction failed on Solana. Nothing was changed.");
  if (seen !== "confirmed") throw new InFlightError("It was sent but has not been seen on Solana yet. It may still land: check the wallet's activity before trying again.", signature);
  return { signature };
}

/** Sign with a key wallet's key and send. */
export async function sendWithKey(signer, base64, { extra = [] } = {}, deps = {}) {
  await checkSigners(base64, signer.address, extra);
  const { tx } = await freshen(base64, extra, deps);
  tx.sign([signer.keypair()]);
  const signature = await (deps.sendRaw ?? sendRaw)(toBase64(tx), deps);
  return follow(signature, deps);
}

/**
 * The `run` of a vaults.mjs signing job: one Solana transaction signed by a vault share.
 * → { seen: true, signature } | { seen: false, signature, note }
 */
export function solanaVaultRun({ address, base64, extra = [] }, deps = {}) {
  return async ({ vultPath, password, kind, signal, onQRCodeReady, onDeviceJoined, setStage }) => {
    const fast = kind === "fast_vault";
    await checkSigners(base64, address, extra);
    const { Vultisig, MemoryStorage, Chain } = deps.sdk ?? await import("@vultisig/sdk");
    const sdk = new Vultisig({ storage: new MemoryStorage(), onPasswordRequired: password ? async () => password : undefined });
    await sdk.initialize();
    const content = (deps.readFile ?? readFileSync)(vultPath, "utf8");
    const vault = await sdk.importVault(content, sdk.isVaultEncrypted(content) ? password : undefined);
    const me = await vault.address(Chain.Solana);
    if (me !== address) throw new Error(`The share on disk signs for ${me.slice(0, 6)}…, not for this wallet's Solana address. Nothing was signed.`);

    const { tx } = await freshen(base64, extra, deps);
    const message = Buffer.from(tx.message.serialize());
    let result;
    if (fast) {
      result = await vault.signBytes({ data: message, chain: Chain.Solana }, { signal });
    } else {
      // The phone is shown a transaction, so it travels as the SDK's raw-Solana payload. The frame (the vault's
      // coin, its keys) is taken from a payload the SDK prepares for a send that is never signed.
      const frame = await vault.prepareSendTx({ coin: { chain: Chain.Solana, address: me, decimals: 9, ticker: "SOL" }, receiver: me, amount: 1n });
      const transaction = { ...frame, toAddress: "", toAmount: "0", memo: undefined, signData: { case: "signSolana", value: { $typeName: "vultisig.keysign.v1.SignSolana", rawTransactions: [toBase64(tx)] } } };
      const messageHashes = await vault.extractMessageHashes(transaction);
      // What goes to the phone must be this transaction's message and nothing else
      if (messageHashes.length !== 1 || !Buffer.from(String(messageHashes[0]).replace(/^0x/, ""), "hex").equals(message)) throw new Error("The vault prepared something other than this transaction. Nothing was signed.");
      result = await vault.sign({ transaction, chain: Chain.Solana, messageHashes }, { signal, onQRCodeReady, onDeviceJoined });
    }
    const signature = vaultSignature(result, message, address);
    const { PublicKey } = await web3();
    tx.addSignature(new PublicKey(address), signature);
    const id = base58Encode(signature), raw = toBase64(tx);
    setStage?.(fast ? "Signed. Sending it to Solana…" : "Signed by both. Waiting for the transaction to appear on Solana…");

    let sendError = null, submitted = false;
    // The same signed bytes every time: Solana takes a transaction once, by its signature
    const submit = async () => { submitted = true; try { await (deps.sendRaw ?? sendRaw)(raw, deps); sendError = null; } catch (e) { sendError = firstLine(e); } };
    if (fast) await submit();
    const started = Date.now();
    for (;;) {
      const seen = await (deps.confirmSignature ?? confirmSignature)(id, { timeoutMs: deps.stepMs ?? 8000, pollMs: deps.pollMs, ...deps });
      if (seen === "confirmed") return { seen: true, signature: id };
      if (seen === "failed") throw new Error("The transaction failed on Solana. Nothing was changed.");
      if (signal?.aborted || Date.now() - started > (deps.followMs ?? 100_000)) break;
      if (!submitted && Date.now() - started > (deps.resubmitAfterMs ?? 40_000)) await submit();
      await wait(deps.pollMs ?? 500);
    }
    return { seen: false, signature: id, note: sendError
      ? `It was signed, but Solana did not take it (${sendError}).`
      : "It was signed, but has not been seen on Solana yet. It may still land: check the wallet's activity before trying again." };
  };
}

/** Every wallet that can sign on Solana, without any key: [{ id, name, address, kind, encrypted?, remembered?, other?, mine? }]. */
export async function listSolanaSenders(deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const vaults = deps.vaults ?? await import("../vaults.mjs");
  const out = [];
  for (const r of db.listWalletBookRows()) {
    if (r.is_solana_key) out.push({ id: r.id, name: r.name, address: r.address, kind: "key", chains: ["solana"] });
    if (r.is_vault) {
      const info = vaults.shareInfo(r.id);
      if (!info?.file_present || !info.sol_address) continue;
      const others = (info.signers ?? []).filter(x => x !== info.localPartyId);
      out.push({ id: r.id, name: r.name, address: info.sol_address, kind: info.kind, encrypted: !!info.encrypted, remembered: vaults.passwordRemembered?.(r.id) ?? 0, other: others.join(", ") || null, mine: info.localPartyId || null, chains: ["solana"] });
    }
  }
  return out;
}

/**
 * Something that signs and sends for one Solana wallet.
 * → { id, name, address, kind, send(base64, { label, extra }) → { signature } }   throws; InFlightError when it may still land
 */
export async function solanaSender(walletId, ctx = {}, deps = {}) {
  const pick = (await (deps.listSolanaSenders ?? listSolanaSenders)(deps)).find(s => s.id === String(walletId));
  if (!pick) throw new Error("That wallet cannot sign on Solana.");
  const base = { id: pick.id, name: pick.name, address: pick.address, kind: pick.kind };
  if (pick.kind === "key") {
    const signer = await (deps.solanaKeys ?? await import("./keys.mjs")).solanaSigner(pick.id);
    return { ...base, send: (base64, o = {}) => sendWithKey(signer, base64, o, deps) };
  }
  const vaults = deps.vaults ?? await import("../vaults.mjs");
  return {
    ...base,
    async send(base64, { label = "Solana transaction", extra = [] } = {}) {
      const pub = vaults.startSigning({ id: pick.id, password: ctx.password || "", remember: !!ctx.remember, purpose: label, run: solanaVaultRun({ address: pick.address, base64, extra }, deps) });
      ctx.onVaultJob?.(pub.id);
      try {
        for (;;) {
          const j = vaults.getJob(pub.id);
          if (!j) throw new InFlightError("The signing request was lost. Check the vault's activity before trying again.");
          if (j.status === "done") { if (j.result.seen) return { signature: j.result.signature }; throw new InFlightError(j.result.note, j.result.signature ?? null); }
          if (j.status === "failed" || j.status === "cancelled") throw new Error(j.error || (j.status === "cancelled" ? "Cancelled. Nothing was signed." : "The vault did not sign."));
          if (ctx.signal?.aborted && !j.stage) vaults.cancelJob(pub.id);
          await wait(deps.jobPollMs ?? 700);
        }
      } finally { ctx.onVaultJob?.(null); }
    },
  };
}
