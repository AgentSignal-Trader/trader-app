/**
 * vault-actions.mjs — real transactions signed with a vault share and its other device.
 *
 * Everything here follows the rules learned on 2026-11-27 (see vaults.mjs):
 *   - the transaction is built by the Vultisig SDK, so the other device can show it;
 *   - the other device sends it once both have signed. This app waits to see it
 *     on chain. If it has not appeared after a while the app submits THE SAME
 *     signed transaction (same nonce, same bytes: it cannot become a second one).
 *
 * So far: collecting the fees of a Uniswap V3 position on Base.
 */

import { readFileSync } from "fs";
import { createPublicClient, http, getAddress, parseAbi, parseAbiItem, formatUnits } from "viem";
import { base } from "viem/chains";
import { startSigning, shareInfo } from "./vaults.mjs";
import { listWalletBookRows, insertTrade } from "./db.mjs";

const BASE_V3_POSITION_MANAGER = getAddress("0x03a520b32c04bf3beef7beb72e919cf822ed34f1");
const MAX_UINT128 = (2n ** 128n) - 1n;
const COLLECT_ABI = [{
  name: "collect", type: "function", stateMutability: "payable",
  inputs: [{ name: "params", type: "tuple", components: [
    { name: "tokenId", type: "uint256" }, { name: "recipient", type: "address" },
    { name: "amount0Max", type: "uint128" }, { name: "amount1Max", type: "uint128" },
  ] }],
  outputs: [{ name: "amount0", type: "uint256" }, { name: "amount1", type: "uint256" }],
}];
const COLLECT_EVENT = parseAbiItem("event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)");
const OWNER_ABI = parseAbi(["function ownerOf(uint256) view returns (address)"]);

const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
const amount = n => String(+Number(n).toPrecision(4));
const wait = ms => new Promise(r => setTimeout(r, ms));

function baseClient() {
  const key = process.env.ALCHEMY_API_KEY;
  return createPublicClient({ chain: base, transport: http(key ? `https://base-mainnet.g.alchemy.com/v2/${key}` : undefined) });
}

/** The vault share that owns `address`, or an error saying why there is none to sign with. */
export function shareForAddress(address) {
  const row = listWalletBookRows().find(r => r.is_vault && r.address === String(address ?? "").toLowerCase());
  if (!row) throw new Error("No vault share in the app owns this position.");
  const info = shareInfo(row.id);
  if (!info) throw new Error("The record of this vault share is missing. Remove the entry in Settings and add the share again.");
  return { id: row.id, name: row.name, address: row.address, ...info };
}

/**
 * What collecting would do, read from the chain. Nothing is signed.
 * `token0`/`token1` are { address, symbol, decimals } as the Yield page has them.
 */
export async function previewCollect({ walletAddress, tokenId, token0, token1 }, deps = {}) {
  const share = shareForAddress(walletAddress);
  const client = deps.client ?? baseClient();
  const id = BigInt(tokenId);
  const me = getAddress(share.address);
  const owner = await client.readContract({ address: BASE_V3_POSITION_MANAGER, abi: OWNER_ABI, functionName: "ownerOf", args: [id] });
  if (getAddress(owner) !== me) throw new Error(`Position #${tokenId} belongs to ${short(owner)}, not to ${share.name}.`);
  const sim = await client.simulateContract({ address: BASE_V3_POSITION_MANAGER, abi: COLLECT_ABI, functionName: "collect", account: me, args: [{ tokenId: id, recipient: me, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }] });
  const [raw0, raw1] = sim.result;
  const amount0 = parseFloat(formatUnits(raw0, token0?.decimals ?? 18)), amount1 = parseFloat(formatUnits(raw1, token1?.decimals ?? 18));
  if (raw0 === 0n && raw1 === 0n) throw new Error("There are no fees to collect on this position right now.");
  const sym0 = token0?.symbol ?? "token0", sym1 = token1?.symbol ?? "token1";
  return {
    share: { id: share.id, name: share.name, kind: share.kind, encrypted: !!share.encrypted, mine: share.localPartyId ?? "", other: (share.signers ?? []).filter(s => s !== share.localPartyId).join(", ") },
    token_id: String(tokenId), pool: `${sym0}/${sym1}`, amount0, amount1, sym0, sym1,
    recipient: share.address, contract: BASE_V3_POSITION_MANAGER, chain: "Base",
    summary: `Collect ${[[amount0, sym0], [amount1, sym1]].filter(x => x[0] > 0).map(x => amount(x[0]) + " " + x[1]).join(" + ")} in fees from ${sym0}/${sym1} position #${tokenId} on Base, to ${share.name}`,
  };
}

/**
 * Collect the fees of a V3 position on Base that a vault owns. Returns a job
 * at once (vaults.mjs `getJob`); the other device shows the transaction,
 * co-signs and sends it, and the job ends when it is seen on chain.
 */
export async function startCollectFees({ walletAddress, tokenId, token0, token1, password }, deps = {}) {
  const preview = await (deps.preview ?? previewCollect)({ walletAddress, tokenId, token0, token1 }, deps);
  const run = deps.run ?? (ctx => signAndFollowCollect({ ...ctx, tokenId, token0, token1, preview }, deps));
  return startSigning({
    id: preview.share.id, password, purpose: "collect_fees", message: preview.summary,
    run: async ctx => {
      const out = await run(ctx);
      // In the trade history, like a collection made with a key wallet. Only once it is seen on chain:
      // a collection that was signed but has not landed is not recorded as made.
      if (out.seen) try {
        insertTrade({
          strategy_id: "uniswap", action: "COLLECT FEES", asset: preview.pool, size: out.value_usd ?? 0, price: 1, leverage: 1, pnl: out.value_usd ?? null,
          result: { tokenId: String(tokenId), collectHash: out.tx_hash, collected0: out.collected0, collected1: out.collected1, sym0: preview.sym0, sym1: preview.sym1, valueUsd: out.value_usd ?? null, unpriced: out.unpriced ?? [], wallet: preview.share.name, signedWith: "vault and its other device" },
        });
      } catch (e) { console.error("[vault] could not record the collection:", e.message); }
      return out;
    },
  }, deps);
}

async function signAndFollowCollect({ vultPath, password, address, signal, onQRCodeReady, onDeviceJoined, setStage, tokenId, token0, token1, preview }, deps) {
  const client = deps.client ?? baseClient();
  const { Vultisig, MemoryStorage, Chain } = await import("@vultisig/sdk");
  const sdk = new Vultisig({ storage: new MemoryStorage(), onPasswordRequired: password ? async () => password : undefined });
  await sdk.initialize();
  const content = readFileSync(vultPath, "utf8");
  const vault = await sdk.importVault(content, sdk.isVaultEncrypted(content) ? password : undefined);
  const me = getAddress(await vault.address(Chain.Base));
  if (me.toLowerCase() !== address) throw new Error(`The share on disk belongs to ${short(me)}, not to this entry (${short(address)}).`);

  const id = BigInt(tokenId);
  const fromBlock = await client.getBlockNumber();
  const transaction = await vault.prepareContractCallTx({
    chain: Chain.Base, contractAddress: BASE_V3_POSITION_MANAGER, abi: COLLECT_ABI, functionName: "collect",
    args: [{ tokenId: id, recipient: me, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }], senderAddress: me,
  });
  // Belt and braces: what goes to the other device is a call to the position manager that moves no ETH.
  if (getAddress(transaction.toAddress) !== BASE_V3_POSITION_MANAGER || BigInt(transaction.toAmount ?? 0) !== 0n) throw new Error("The prepared transaction is not the fee collection that was asked for. Nothing was signed.");
  const messageHashes = await vault.extractMessageHashes(transaction);
  if (messageHashes.length !== 1) throw new Error(`Expected one thing to sign, got ${messageHashes.length}.`);

  const signature = await vault.sign({ transaction, chain: Chain.Base, messageHashes }, { signal, onQRCodeReady, onDeviceJoined });
  const { toCheckedEvmSignature } = await import("./vultisig-account.mjs");
  await toCheckedEvmSignature(signature, "0x" + String(messageHashes[0]).replace(/^0x/, ""), address);

  // The other device sends it. Watch for the position's Collect event.
  setStage?.("Signed by both. Waiting for the transaction to appear on Base…");
  const seen = async () => (await client.getLogs({ address: BASE_V3_POSITION_MANAGER, event: COLLECT_EVENT, args: { tokenId: id }, fromBlock })).at(-1) ?? null;
  let log = null, submittedHere = false;
  const started = Date.now();
  while (!log && Date.now() - started < (deps.followMs ?? 150_000)) {
    if (signal?.aborted) throw new Error("Stopped watching. The transaction was already signed and may still be sent by the other device.");
    await wait(deps.pollMs ?? 3000);
    log = await seen().catch(() => null);
    // Not there after a while: hand in the very same signed transaction ourselves. Same nonce, same bytes.
    if (!log && !submittedHere && Date.now() - started > (deps.resubmitAfterMs ?? 40_000)) {
      submittedHere = true;
      try { await vault.broadcastTx({ chain: Chain.Base, keysignPayload: transaction, signature }); } catch { /* already known, or the other device got there first */ }
    }
  }
  if (!log) return { tx_hash: null, seen: false, note: "Both devices signed, but the transaction has not appeared on Base yet. Check the vault's activity in a few minutes before trying again: trying again now would be a second collection attempt.", collected0: null, collected1: null, value_usd: null };

  const collected0 = parseFloat(formatUnits(log.args.amount0, token0?.decimals ?? 18)), collected1 = parseFloat(formatUnits(log.args.amount1, token1?.decimals ?? 18));
  let value_usd = null, unpriced = [];
  try {
    const { collectionValue, getDeFiLlamaPrices } = await import("./uniswap-api.mjs");
    const prices = await getDeFiLlamaPrices([token0?.address, token1?.address].filter(Boolean));
    ({ valueUsd: value_usd, unpriced } = collectionValue({ collected0, collected1, addr0: token0?.address, addr1: token1?.address, sym0: preview.sym0, sym1: preview.sym1, prices }));
  } catch { /* the amounts are still reported */ }
  return { tx_hash: log.transactionHash, seen: true, sent_by: submittedHere ? "this app or the other device" : "the other device", collected0, collected1, sym0: preview.sym0, sym1: preview.sym1, value_usd, unpriced };
}
