/**
 * lp/send.mjs — who signs for a position's owner, and getting one transaction on chain.
 *
 * Two ways to sign:
 *   key    a wallet whose key the app holds. The app sends and waits for the receipt.
 *   vault  a vault share (vaults.mjs). The Vultisig SDK builds the transaction, the
 *          other device shows it, co-signs and SENDS it. The app recognises it on
 *          chain by the event in `tx.watch`. If it has not appeared after a while
 *          the app hands in the same signed bytes (same nonce: never a second one).
 *          A Fast Vault's other party is Vultisig's server, which signs and sends
 *          nothing: there the app sends the signed transaction at once.
 *          Same rules as vault-actions.mjs, which this follows step for step.
 *
 * Nothing here decides what to sign. Callers pass a transaction from calls.mjs.
 */

import { readFileSync } from "fs";
import { createWalletClient, http, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { lpChain, lpClient } from "./chains.mjs";
import { ERC20_ABI } from "./positions.mjs";
import { callData } from "./calls.mjs";

const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
const wait = ms => new Promise(r => setTimeout(r, ms));
const firstLine = e => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 220);

/**
 * How the app can sign for `owner` on a chain.
 * → { kind: "key", name, key } | { kind: "vault", name, share } | { kind: null, reason }
 */
export async function signerFor(owner, chainKey, deps = {}) {
  const me = String(owner ?? "").toLowerCase(), chain = lpChain(chainKey);
  const db = deps.db ?? await import("../db.mjs");
  const keys = db.listWallets().map(w => ({ name: w.name, key: w.key }));
  if (process.env.AGENT_PRIVATE_KEY) keys.push({ name: "Trading wallet", key: process.env.AGENT_PRIVATE_KEY });   // an install whose keys are still in files
  for (const w of keys) {
    try { if (w.key && privateKeyToAccount(w.key).address.toLowerCase() === me) return { kind: "key", name: w.name, key: w.key }; } catch { /* not an EVM key */ }
  }
  const row = db.listWalletBookRows().find(r => r.is_vault && r.address === me);
  if (row) {
    if (!chain.vault) return { kind: null, name: row.name, reason: `${row.name} is a vault, and Vultisig cannot sign on ${chain.name}. This position can only be changed from a wallet that holds it by key.` };
    const { shareInfo, passwordRemembered } = deps.vaults ?? await import("../vaults.mjs");
    const info = shareInfo(row.id);
    if (!info) return { kind: null, name: row.name, reason: "The record of this vault share is missing. Remove the entry in Settings and add the share again." };
    return { kind: "vault", name: row.name, share: { id: row.id, name: row.name, kind: info.kind, encrypted: !!info.encrypted, mine: info.localPartyId ?? "", other: (info.signers ?? []).filter(s => s !== info.localPartyId).join(", "), remembered: passwordRemembered?.(row.id) ?? 0 } };
  }
  if (me && me === String(process.env.VAULT_ADDRESS ?? "").toLowerCase()) return { kind: null, name: "Vultisig vault", reason: "This is the older vault from Settings. Changing a position with it is not built; add the vault as a share in Settings → Wallets to sign with its other device." };
  return { kind: null, name: short(owner), reason: "This position belongs to an address the app only watches. It holds no key for it." };
}

/** What the signer may be shown of to the page: never the key. */
export const publicSigner = s => ({ kind: s.kind, name: s.name ?? null, reason: s.reason ?? null, share: s.share ?? null });

/**
 * Run a transaction read-only as `from`. Throws with the contract's reason if it would fail.
 * A pass means the chain accepts it at this moment; it is not a promise about the next block.
 */
export async function dryRun(chainKey, tx, from, deps = {}) {
  const client = deps.client ?? lpClient(chainKey);
  try { await client.call({ account: from, to: tx.to, data: callData(tx), value: tx.value ?? 0n }); }
  catch (e) { throw new Error(`The chain would reject this now (${tx.label}): ${firstLine(e)}`); }
}

/** The network fee of a transaction at the present gas price, in wei, or null when it cannot be estimated. */
export async function networkFee(chainKey, tx, from, deps = {}) {
  const client = deps.client ?? lpClient(chainKey);
  try {
    const [gas, price] = await Promise.all([client.estimateGas({ account: from, to: tx.to, data: callData(tx), value: tx.value ?? 0n }), client.getGasPrice()]);
    return gas * price;
  } catch { return null; }
}

/**
 * Sign with a key the app holds, send, wait for the receipt.
 * → { hash, receipt, confirmed }. A revert throws. "Sent but no receipt yet" is confirmed: false, never an error:
 * the transaction may still land, and trying again would be a second one.
 */
export async function sendWithKey(chainKey, tx, key, deps = {}) {
  const chain = lpChain(chainKey), client = deps.client ?? lpClient(chainKey);
  const account = privateKeyToAccount(key);
  const wallet = deps.wallet ?? createWalletClient({ account, chain: client.chain, transport: http(chain.rpc()) });
  let hash;
  try { hash = await wallet.writeContract({ account, address: tx.to, abi: tx.abi, functionName: tx.functionName, args: tx.args, value: tx.value ?? 0n }); }
  catch (e) { throw new Error(`Nothing was sent (${tx.label}): ${firstLine(e)}`); }
  let receipt = null;
  try { receipt = await client.waitForTransactionReceipt({ hash, timeout: deps.receiptMs ?? 180_000 }); } catch { /* not seen in time */ }
  if (receipt && receipt.status !== "success") { const e = new Error(`The transaction was sent and failed on chain (${tx.label}). Nothing changed but the network fee.`); e.hash = hash; throw e; }
  return { hash, receipt, confirmed: !!receipt };
}

async function findLog(client, watch, fromBlock) {
  const logs = await client.getLogs({ address: watch.address, event: watch.event, args: watch.args, fromBlock });
  const mine = watch.salt == null ? logs : logs.filter(l => BigInt(l.args.salt) === watch.salt);
  return mine.at(-1) ?? null;
}

/**
 * The `run` of a vaults.mjs signing job for one transaction. Resolves to
 *   { seen: true, hash, receipt, sent_by } | { seen: false, failed?: true, note }
 */
export function vaultRun(chainKey, tx, deps = {}) {
  return async ({ vultPath, password, address, kind, signal, onQRCodeReady, onDeviceJoined, setStage }) => {
    const fast = kind === "fast_vault";
    const chain = lpChain(chainKey), client = deps.client ?? lpClient(chainKey);
    const { Vultisig, MemoryStorage, Chain } = await import("@vultisig/sdk");
    const sdk = new Vultisig({ storage: new MemoryStorage(), onPasswordRequired: password ? async () => password : undefined });
    await sdk.initialize();
    const content = readFileSync(vultPath, "utf8");
    const vault = await sdk.importVault(content, sdk.isVaultEncrypted(content) ? password : undefined);
    const vaultChain = Chain[chain.vault];
    if (!vaultChain) throw new Error(`This copy of the Vultisig SDK does not know ${chain.name}. Nothing was signed.`);
    const me = getAddress(await vault.address(vaultChain));
    if (me.toLowerCase() !== address) throw new Error(`The share on disk belongs to ${short(me)}, not to this entry (${short(address)}).`);

    const [fromBlock, nonceBefore] = await Promise.all([client.getBlockNumber(), client.getTransactionCount({ address: me })]);
    const transaction = await vault.prepareContractCallTx({ chain: vaultChain, contractAddress: tx.to, abi: tx.abi, functionName: tx.functionName, args: tx.args, value: tx.value ?? 0n, senderAddress: me });
    // Belt and braces: what goes to the other device is a call to the contract asked for, carrying the ETH asked for and no more.
    if (getAddress(transaction.toAddress) !== getAddress(tx.to) || BigInt(transaction.toAmount ?? 0) !== (tx.value ?? 0n)) throw new Error("The prepared transaction is not the one that was asked for. Nothing was signed.");
    const messageHashes = await vault.extractMessageHashes(transaction);
    if (messageHashes.length !== 1) throw new Error(`Expected one thing to sign, got ${messageHashes.length}.`);

    const signature = await vault.sign({ transaction, chain: vaultChain, messageHashes }, { signal, onQRCodeReady, onDeviceJoined });
    const { toCheckedEvmSignature } = await import("../vultisig-account.mjs");
    await toCheckedEvmSignature(signature, "0x" + String(messageHashes[0]).replace(/^0x/, ""), address);

    setStage?.(fast ? `Signed. Sending it to ${chain.name}…` : `Signed by both. Waiting for the transaction to appear on ${chain.name}…`);
    let log = null, submittedHere = false, used = false, sendError = null;
    if (fast) {
      // Nobody else will send it. If this fails, the loop below tries the same bytes once more.
      try { await vault.broadcastTx({ chain: vaultChain, keysignPayload: transaction, signature }); submittedHere = true; setStage?.(`Sent. Waiting for it to appear on ${chain.name}…`); }
      catch (e) { sendError = firstLine(e); }
    }
    const started = Date.now();
    while (!log && Date.now() - started < (deps.followMs ?? 150_000)) {
      if (signal?.aborted) throw new Error(fast ? "Stopped watching. The transaction was already signed and sent; it may still appear." : "Stopped watching. The transaction was already signed and may still be sent by the other device.");
      await wait(deps.pollMs ?? 3000);
      log = await findLog(client, tx.watch, fromBlock).catch(() => null);
      if (log) break;
      // The vault's next transaction number was used and the event is not there: it was mined and did nothing.
      if (used) return { seen: false, failed: true, note: `The transaction was sent and failed on ${chain.name}. Nothing changed but the network fee. The usual cause is the price moving past the limit; start again for a fresh quote.` };
      used = (await client.getTransactionCount({ address: me }).catch(() => nonceBefore)) > nonceBefore;
      if (!used && !submittedHere && Date.now() - started > (fast ? (deps.pollMs ?? 3000) * 2 : deps.resubmitAfterMs ?? 40_000)) {
        submittedHere = true;
        try { await vault.broadcastTx({ chain: vaultChain, keysignPayload: transaction, signature }); sendError = null; } catch (e) { if (fast) sendError = firstLine(e); /* else: already known, or the other device got there first */ }
      }
    }
    if (!log && fast && sendError) return { seen: false, note: `It was signed, but ${chain.name} did not take the transaction (${sendError}). Nothing changed. Check the vault's activity before trying again.` };
    if (!log) return { seen: false, note: `${fast ? "It was signed and sent" : "Both devices signed"}, but the transaction has not appeared on ${chain.name} yet. Check the vault's activity in a few minutes before trying again: trying again now would be a second attempt.` };
    const receipt = await client.getTransactionReceipt({ hash: log.transactionHash }).catch(() => null);
    return { seen: true, hash: log.transactionHash, receipt, sent_by: fast ? "this app" : submittedHere ? "this app or the other device" : "the other device" };
  };
}

/**
 * What a mined transaction did to `owner`'s holdings of the given tokens: received less sent,
 * in the token's smallest unit. An ERC-20 is read from the receipt's Transfer events. ETH leaves
 * no event, so it is the change in balance across the block with the network fee added back;
 * null when that cannot be read.
 */
export async function netChanges(chainKey, receipt, owner, tokens, deps = {}) {
  const client = deps.client ?? lpClient(chainKey), me = owner.toLowerCase();
  const topic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const who = t => "0x" + String(t ?? "").slice(-40).toLowerCase();
  const out = [];
  for (const t of tokens) {
    if (t.native) {
      try {
        const [after, before] = await Promise.all([client.getBalance({ address: owner, blockNumber: receipt.blockNumber }), client.getBalance({ address: owner, blockNumber: receipt.blockNumber - 1n })]);
        const paid = String(receipt.from).toLowerCase() === me ? receipt.gasUsed * receipt.effectiveGasPrice + BigInt(receipt.l1Fee ?? 0) : 0n;
        out.push(after - before + paid);
      } catch { out.push(null); }
      continue;
    }
    let net = 0n;
    for (const l of receipt.logs) {
      if (l.address.toLowerCase() !== t.address.toLowerCase() || l.topics[0] !== topic || l.topics.length !== 3) continue;
      const v = BigInt(l.data === "0x" ? 0 : l.data);
      if (who(l.topics[2]) === me) net += v;
      if (who(l.topics[1]) === me) net -= v;
    }
    out.push(net);
  }
  return out;
}

/** Allowance `owner` has given `spender` for a token. */
export const allowanceOf = (client, token, owner, spender) => client.readContract({ address: token.address, abi: ERC20_ABI, functionName: "allowance", args: [owner, spender] });
