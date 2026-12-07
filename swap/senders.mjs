/**
 * swap/senders.mjs — which of the app's wallets can pay for a swap, and getting one
 * transaction from such a wallet on chain.
 *
 * EVM wallets:
 *   key           a wallet whose key the app holds (not a Hyperliquid trading-only key).
 *                 The app signs, sends and waits for the receipt.
 *   fast_vault    a Fast Vault share from Settings → Wallets: signed with Vultisig's server
 *                 and the vault password, then sent by this app.
 *   secure_vault  a Secure Vault share: the owner's other device shows the transaction,
 *                 co-signs it and SENDS it (see vaults.mjs). One approval per transaction.
 * Bitcoin wallets (2026-12-05): Bitcoin key wallets (bitcoin/keys.mjs) and vault shares that have a Bitcoin
 * address. They pay a THORChain swap: one payment with the memo (bitcoin/memo-payment.mjs, bitcoin/vault-pay.mjs).
 * Solana wallets (2026-12-06): Solana key wallets and vault shares that have a Solana address (solana/send.mjs).
 * Cosmos wallets: Keplr-key wallets, and the older Vultisig vault (id "vultisig") on the
 * chains its SDK derives a key for. Vault shares do not sign on Cosmos here.
 *
 * A swap service hands back a transaction as { to, data, value }, not as a contract call
 * with an ABI, so the vault path here uses the SDK's `prepareRawEvmTx` and recognises the
 * transaction on chain by the vault's own transaction number (nonce), not by an event.
 * Same rules as lp/send.mjs otherwise: run read-only as the owner first; "sent, not seen"
 * is never reported as failed and never sent a second time.
 *
 * NOT YET RUN FOR REAL (2026-12-03): the raw vault path. Proven only with stand-ins.
 */

import { readFileSync } from "fs";
import { createWalletClient, http, getAddress, hashTypedData, encodeFunctionData, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getChain, evmClient, evmRpc, CHAINS } from "./chains.mjs";
import { cosmosAddressFor } from "../cosmos/address.mjs";

const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
const wait = ms => new Promise(r => setTimeout(r, ms));
const firstLine = e => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 220);
export const ERC20 = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);

/** A transaction that was sent (or signed by both devices) and has not been seen on chain in time. It may still land. */
export class InFlightError extends Error { constructor(message, hash = null) { super(message); this.hash = hash; this.inFlight = true; } }

/**
 * Every wallet that can pay, without any key.
 * → { evm: [{ id, name, address, kind, encrypted?, remembered?, other?, mine?, chains }], cosmos: [{ id, name, address, kind, chains }] }
 */
export async function listSenders(deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const vaults = deps.vaults ?? await import("../vaults.mjs");
  const env = deps.env ?? process.env;
  const evmKeys = CHAINS.filter(c => c.kind === "evm").map(c => c.key);
  const evm = [], cosmos = [], bitcoin = [];
  for (const w of db.listWallets()) {
    if (w.hl_account || !w.key) continue;                              // a Hyperliquid trading-only key holds nothing on chain
    try { evm.push({ id: w.id, name: w.name, address: privateKeyToAccount(w.key).address.toLowerCase(), kind: "key", chains: evmKeys }); } catch { /* not an EVM key */ }
  }
  for (const r of db.listWalletBookRows()) {
    if (r.is_vault) {
      const info = vaults.shareInfo(r.id);
      if (!info || !info.file_present) continue;
      evm.push({
        id: r.id, name: r.name, address: r.address, kind: info.kind === "fast_vault" ? "fast_vault" : "secure_vault",
        encrypted: !!info.encrypted, remembered: vaults.passwordRemembered?.(r.id) ?? 0,
        mine: info.localPartyId ?? "", other: (info.signers ?? []).filter(s => s !== info.localPartyId).join(", "),
        chains: CHAINS.filter(c => c.kind === "evm" && c.vault).map(c => c.key),
      });
      if (info.btc_address) bitcoin.push({ ...evm[evm.length - 1], address: info.btc_address, chains: ["bitcoin"] });
    }
    if (r.is_bitcoin_key) bitcoin.push({ id: r.id, name: r.name, address: r.address, kind: "key", chains: ["bitcoin"] });
    if (r.is_cosmos_key) cosmos.push({ id: r.id, name: r.name, address: r.address, kind: "key", chains: ["cosmoshub", "osmosis"] });
  }
  if (env.VAULT_COSMOS_ADDRESS && env.VULT_FILE_PATH) cosmos.push({ id: "vultisig", name: "Vultisig vault", address: env.VAULT_COSMOS_ADDRESS, kind: "vault", chains: ["cosmoshub", "osmosis"] });
  const solana = await (deps.listSolanaSenders ?? (await import("../solana/send.mjs")).listSolanaSenders)({ ...deps, db, vaults });
  return { evm, cosmos, bitcoin, solana };
}

/** The address a sender pays from on a chain (a Cosmos account has one per chain). */
export function senderAddress(sender, chainKey) {
  const chain = getChain(chainKey);
  if (chain.kind === "evm") return sender.address;
  if (chain.kind === "cosmos") return cosmosAddressFor(sender.address, chain.key === "cosmoshub" ? "cosmos" : "osmo");
  if (chain.key === "bitcoin" || chain.kind === "solana") return sender.address;
  return null;
}

/** Run a raw transaction read-only as `from`. Throws with the chain's reason if it would fail now. */
export async function dryRunRaw(chainKey, tx, from, deps = {}) {
  const client = deps.client ?? evmClient(chainKey);
  try { await client.call({ account: from, to: tx.to, data: tx.data || "0x", value: BigInt(tx.value ?? 0) }); }
  catch (e) { throw new Error(`The chain would reject this now (${tx.label ?? "transaction"}): ${firstLine(e)}`); }
}

async function sendRawWithKey(chainKey, tx, key, deps = {}) {
  const client = deps.client ?? evmClient(chainKey);
  const account = privateKeyToAccount(key);
  const wallet = deps.wallet ?? createWalletClient({ account, chain: client.chain, transport: http(evmRpc(chainKey)) });
  await dryRunRaw(chainKey, tx, account.address, deps);
  let hash;
  try { hash = await wallet.sendTransaction({ account, to: tx.to, data: tx.data || "0x", value: BigInt(tx.value ?? 0), ...(tx.gas ? { gas: BigInt(tx.gas) } : {}) }); }
  catch (e) { throw new Error(`Nothing was sent (${tx.label}): ${firstLine(e)}`); }
  let receipt = null;
  try { receipt = await client.waitForTransactionReceipt({ hash, timeout: deps.receiptMs ?? 180_000 }); } catch { /* not seen in time */ }
  if (!receipt) throw new InFlightError(`It was sent (${tx.label}) and has not been seen on ${getChain(chainKey).name} yet. It may still land: check ${hash} before trying again.`, hash);
  if (receipt.status !== "success") { const e = new Error(`The transaction was sent and failed on chain (${tx.label}). Nothing changed but the network fee.`); e.hash = hash; throw e; }
  return { hash, receipt };
}

/** The vault's transaction with number `nonce`, looked for backwards from the newest block. */
async function findByNonce(client, me, nonce, fromBlock, deps = {}) {
  const latest = await client.getBlockNumber();
  const floor = latest - BigInt(deps.scanBlocks ?? 600) > fromBlock ? latest - BigInt(deps.scanBlocks ?? 600) : fromBlock;
  for (let n = latest; n >= floor; n--) {
    const block = await client.getBlock({ blockNumber: n, includeTransactions: true }).catch(() => null);
    const hit = block?.transactions?.find(t => t.from?.toLowerCase() === me && Number(t.nonce) === nonce);
    if (hit) return hit.hash;
  }
  return null;
}

/**
 * The `run` of a vaults.mjs signing job for one raw transaction.
 * → { seen: true, hash, receipt } | { seen: false, failed?: true, note }
 */
export function rawVaultRun(chainKey, tx, deps = {}) {
  return async ({ vultPath, password, address, kind, signal, onQRCodeReady, onDeviceJoined, setStage }) => {
    const fast = kind === "fast_vault";
    const chain = getChain(chainKey), client = deps.client ?? evmClient(chainKey);
    const { Vultisig, MemoryStorage, Chain } = deps.sdk ?? await import("@vultisig/sdk");
    const sdk = new Vultisig({ storage: new MemoryStorage(), onPasswordRequired: password ? async () => password : undefined });
    await sdk.initialize();
    const content = (deps.readFile ?? readFileSync)(vultPath, "utf8");
    const vault = await sdk.importVault(content, sdk.isVaultEncrypted(content) ? password : undefined);
    const vaultChain = Chain[chain.vault];
    if (!vaultChain) throw new Error(`This copy of the Vultisig SDK does not know ${chain.name}. Nothing was signed.`);
    const me = getAddress(await vault.address(vaultChain));
    if (me.toLowerCase() !== address) throw new Error(`The share on disk belongs to ${short(me)}, not to this entry (${short(address)}).`);

    await dryRunRaw(chainKey, tx, me, deps);
    const [fromBlock, nonceBefore] = await Promise.all([client.getBlockNumber(), client.getTransactionCount({ address: me })]);
    const value = BigInt(tx.value ?? 0);
    const transaction = await vault.prepareRawEvmTx({ chain: vaultChain, senderAddress: me, tx: { to: getAddress(tx.to), value, data: tx.data || "0x", ...(tx.gas ? { gasLimit: BigInt(tx.gas) } : {}) } });
    // Belt and braces: what goes to the other device goes to the contract asked for, carrying the ETH asked for and no more.
    if (transaction.toAddress && getAddress(transaction.toAddress) !== getAddress(tx.to)) throw new Error("The prepared transaction is not the one that was asked for. Nothing was signed.");
    if (transaction.toAmount != null && BigInt(transaction.toAmount || 0) !== value) throw new Error("The prepared transaction carries a different amount than was asked for. Nothing was signed.");
    const messageHashes = await vault.extractMessageHashes(transaction);
    if (messageHashes.length !== 1) throw new Error(`Expected one thing to sign, got ${messageHashes.length}.`);

    const signature = await vault.sign({ transaction, chain: vaultChain, messageHashes }, { signal, onQRCodeReady, onDeviceJoined });
    const { toCheckedEvmSignature } = deps.account ?? await import("../vultisig-account.mjs");
    await toCheckedEvmSignature(signature, "0x" + String(messageHashes[0]).replace(/^0x/, ""), address);

    setStage?.(fast ? `Signed. Sending it to ${chain.name}…` : `Signed by both. Waiting for the transaction to appear on ${chain.name}…`);
    let submittedHere = false, sendError = null;
    const submit = async () => { submittedHere = true; try { await vault.broadcastTx({ chain: vaultChain, keysignPayload: transaction, signature }); sendError = null; } catch (e) { sendError = firstLine(e); } };
    if (fast) { await submit(); if (!sendError) setStage?.(`Sent. Waiting for it to appear on ${chain.name}…`); }
    const started = Date.now(), poll = deps.pollMs ?? 3000;
    let used = false;
    while (Date.now() - started < (deps.followMs ?? 150_000)) {
      if (signal?.aborted) throw new Error("Stopped watching. The transaction was already signed and may still be sent.");
      await wait(poll);
      used = (await client.getTransactionCount({ address: me }).catch(() => nonceBefore)) > nonceBefore;
      if (used) break;
      // A Secure Vault's other device sends. If nothing has appeared after a while, hand in the same signed bytes (same nonce: never a second one).
      if (!submittedHere && Date.now() - started > (deps.resubmitAfterMs ?? 40_000)) await submit();
      else if (fast && sendError && Date.now() - started < poll * 3) await submit();
    }
    if (!used) return { seen: false, note: fast && sendError ? `It was signed, but ${chain.name} did not take the transaction (${sendError}). Nothing changed. Check the vault's activity before trying again.` : `${fast ? "It was signed and sent" : "Both devices signed"}, but the transaction has not appeared on ${chain.name} yet. Check the vault's activity in a few minutes before trying again: trying again now would be a second attempt.` };
    const hash = await findByNonce(client, me.toLowerCase(), nonceBefore, fromBlock, deps);
    if (!hash) return { seen: false, note: `The vault's transaction went out on ${chain.name}, but the app could not find it to read what it did. Check the vault's activity before trying again.` };
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
    if (receipt && receipt.status !== "success") return { seen: false, failed: true, hash, note: `The transaction was sent and failed on ${chain.name}. Nothing changed but the network fee.` };
    return { seen: true, hash, receipt };
  };
}

/**
 * Something that pays from one EVM wallet.
 *   ctx: { password, remember, onVaultJob(id | null), signal }
 * → { id, name, address, kind, canSignTyped,
 *     send(chainKey, { to, data, value, gas?, label }) → { hash, receipt }     throws; InFlightError when it may still land
 *     signTypedData({ domain, types, primaryType, message }) → 0x signature }
 */
export async function evmSender(walletId, ctx = {}, deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const w = db.getWallet(String(walletId));
  if (!w) throw new Error("That wallet is not in the app.");
  if (w.vault) {
    const vaults = deps.vaults ?? await import("../vaults.mjs");
    const info = vaults.shareInfo(w.id);
    if (!info) throw new Error("The record of this vault share is missing. Remove the entry in Settings and add the share again.");
    const fast = info.kind === "fast_vault", address = String(w.address).toLowerCase();
    const follow = async pub => {
      ctx.onVaultJob?.(pub.id);
      try {
        for (;;) {
          const j = vaults.getJob(pub.id);
          if (!j) throw new Error("The signing request was lost. Check the vault's activity before trying again.");
          if (j.status === "done") return j.result;
          if (j.status === "failed" || j.status === "cancelled") throw new Error(j.error || (j.status === "cancelled" ? "Cancelled. Nothing was signed." : "The vault did not sign."));
          if (ctx.signal?.aborted && !j.stage) vaults.cancelJob(pub.id);
          await wait(deps.pollMs ?? 700);
        }
      } finally { ctx.onVaultJob?.(null); }
    };
    let first = true;
    const start = extra => { const pub = vaults.startSigning({ id: w.id, password: ctx.password || "", remember: !!ctx.remember && first, ...extra }); first = false; return follow(pub); };
    return {
      id: w.id, name: w.name, address, kind: fast ? "fast_vault" : "secure_vault", canSignTyped: fast,
      async send(chainKey, tx) {
        if (!getChain(chainKey).vault) throw new Error(`Vultisig cannot sign on ${getChain(chainKey).name}. Use a wallet the app holds the key for.`);
        const r = await start({ purpose: tx.label, run: (deps.rawVaultRun ?? rawVaultRun)(chainKey, tx, deps) });
        if (r.seen) return { hash: r.hash, receipt: r.receipt };
        if (r.failed) { const e = new Error(r.note); e.hash = r.hash ?? null; throw e; }
        throw new InFlightError(r.note);
      },
      async signTypedData(typed) {
        // The other device of a Secure Vault can only be shown a transaction, never a bare message (vaults.mjs).
        if (!fast) throw new Error("A Secure Vault cannot sign a permit. The swap uses an on-chain approval instead.");
        const r = await start({ purpose: "Sign a Permit2 permit for this swap", digest: hashTypedData(typed) });
        return r.signature;
      },
    };
  }
  if (!w.key) throw new Error("The app holds no key for that wallet.");
  if (w.hl_account) throw new Error(`${w.name} is a Hyperliquid trading-only key and holds nothing on chain.`);
  const account = privateKeyToAccount(w.key);
  return {
    id: w.id, name: w.name, address: account.address.toLowerCase(), kind: "key", canSignTyped: true,
    send: (chainKey, tx) => (deps.sendRawWithKey ?? sendRawWithKey)(chainKey, tx, w.key, deps),
    signTypedData: typed => account.signTypedData(typed),
  };
}

/**
 * Something that pays from one Bitcoin wallet.
 * → { id, name, address, kind, pay({ to, amount (sats), memo, minFeeRate, label }) → { txid } }   throws; InFlightError when it may still land
 */
export async function bitcoinSender(walletId, ctx = {}, deps = {}) {
  const pick = (await (deps.listSenders ?? listSenders)(deps)).bitcoin.find(s => s.id === String(walletId));
  if (!pick) throw new Error("That wallet cannot pay on Bitcoin.");
  const base = { id: pick.id, name: pick.name, address: pick.address, kind: pick.kind };
  if (pick.kind === "key") {
    const signer = await (deps.bitcoinKeys ?? await import("../bitcoin/keys.mjs")).bitcoinSigner(pick.id);
    const { payWithMemo } = deps.memoPayment ?? await import("../bitcoin/memo-payment.mjs");
    return { ...base, pay: async p => ({ txid: (await payWithMemo({ from: signer.address, to: p.to, amount: p.amount, memo: p.memo, minFeeRate: p.minFeeRate }, signer.signPsbt, deps)).txid }) };
  }
  const vaults = deps.vaults ?? await import("../vaults.mjs");
  const { bitcoinVaultRun } = deps.vaultPay ?? await import("../bitcoin/vault-pay.mjs");
  return {
    ...base,
    async pay(p) {
      const pub = vaults.startSigning({ id: pick.id, password: ctx.password || "", remember: !!ctx.remember, purpose: p.label, run: bitcoinVaultRun({ from: pick.address, to: p.to, amount: p.amount, memo: p.memo, minFeeRate: p.minFeeRate }, deps) });
      ctx.onVaultJob?.(pub.id);
      try {
        for (;;) {
          const j = vaults.getJob(pub.id);
          if (!j) throw new InFlightError("The signing request was lost. Check the vault's activity before trying again.");
          if (j.status === "done") { if (j.result.seen) return { txid: j.result.txid }; throw new InFlightError(j.result.note, j.result.txid ?? null); }
          if (j.status === "failed" || j.status === "cancelled") throw new Error(j.error || (j.status === "cancelled" ? "Cancelled. Nothing was signed." : "The vault did not sign."));
          if (ctx.signal?.aborted && !j.stage) vaults.cancelJob(pub.id);
          await wait(deps.pollMs ?? 700);
        }
      } finally { ctx.onVaultJob?.(null); }
    },
  };
}

/** A Cosmos signer (cosmos/tx.mjs shape) for a wallet on Cosmos Hub or Osmosis. */
export async function cosmosSender(walletId, chainKey, deps = {}) {
  const key = getChain(chainKey).cosmosKey;
  if (!key) throw new Error("Not a Cosmos chain the app signs on.");
  if (walletId !== "vultisig") return (deps.keys ?? await import("../cosmos/keys.mjs")).cosmosSigner(String(walletId), key);
  const env = deps.env ?? process.env;
  if (!env.VAULT_COSMOS_ADDRESS) throw new Error("The vault has no Cosmos address on record.");
  const { vaultCosmosSigner } = await import("../cosmos/vault-signer.mjs");
  const load = async () => {
    const { loadVultisigAccount } = await import("../vultisig-account.mjs");
    const { vaultPassword } = await import("../key-migration.mjs");
    const { Chain } = await import("@vultisig/sdk");
    const acct = await loadVultisigAccount({ vultPath: env.VULT_FILE_PATH, password: vaultPassword() });
    return { vault: acct.vault, Chain };
  };
  return vaultCosmosSigner(key, { load, expected: env.VAULT_COSMOS_ADDRESS });
}

/** approve(spender, amount) on a token, as a raw transaction. */
export const approveRaw = (token, spender, amount, label) => ({ to: token, value: 0n, label, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [getAddress(spender), BigInt(amount)] }) });

/** Balance of an asset for an address. EVM and Cosmos only; null where the app has no reader (Solana, Bitcoin…). */
export async function balanceOf(asset, owner, deps = {}) {
  const chain = getChain(asset.chain);
  if (chain.kind === "solana") return (deps.solanaTokens ?? await import("../solana/tokens.mjs")).solanaBalance(owner, asset.mint ?? null, deps);
  if (chain.key === "bitcoin") return BigInt((await (deps.bitcoinChain ?? await import("../bitcoin/chain.mjs")).getBalance(owner, deps)).confirmed);
  if (chain.kind === "evm") {
    const client = deps.client ?? evmClient(chain.key);
    return asset.evm.address === "0x0000000000000000000000000000000000000000" ? client.getBalance({ address: owner }) : client.readContract({ address: asset.evm.address, abi: ERC20, functionName: "balanceOf", args: [owner] });
  }
  if (chain.kind === "cosmos") {
    const r = await (deps.fetcher ?? fetch)(`${chain.rest}/cosmos/bank/v1beta1/balances/${owner}/by_denom?denom=${encodeURIComponent(asset.denom)}`, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`Balance lookup failed (${r.status})`);
    return BigInt((await r.json()).balance?.amount ?? "0");
  }
  return null;
}
