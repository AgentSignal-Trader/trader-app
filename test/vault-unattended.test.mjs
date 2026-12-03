import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadEngine } from "./helpers.mjs";

const { db, engine } = await loadEngine();
const vaults = await import("../vaults.mjs");
const { walletBook, setRole, setDailyBuyLimit } = await import("../wallet-book.mjs");
const { hasSecret, getSecret, vaultSecret } = await import("../secrets.mjs");
const swap = await import("../lp/swap.mjs");
const tousd = await import("../lp/tousd.mjs");
const { UniswapExchange, uniswapExchangeFor, KNOWN_TOKENS } = await import("../exchanges/uniswap.mjs");

/** Stands in for a share file: the "vault" is an ordinary key, and "the server" signs only for the right password. */
function fakeVault(type) {
  const key = generatePrivateKey(), acct = privateKeyToAccount(key), address = acct.address.toLowerCase();
  const content = `vult:${acct.address}:${type}`;
  const inspect = async () => ({ name: type === "fast" ? "Bot vault" : "Family vault", type, localPartyId: "MacBook-1A2B", signers: ["MacBook-1A2B", type === "fast" ? "Server-9" : "iPhone-7C"], threshold: 2, encrypted: false, address });
  const signed = [];
  const loadAccount = async ({ password }) => ({ address: acct.address, signDigest: async digest => { if (password !== "right") throw new Error("The vault's server refused to sign: wrong password."); signed.push(digest); return "0xsig"; } });
  return { content, inspect, loadAccount, address, signed };
}
const add = async v => (await vaults.addShare({ content: v.content, name: "" }, { inspect: v.inspect })).id;
const entry = id => walletBook().find(e => e.id === id);

test("a Fast Vault is Manual until the owner allows unattended signing; the password is proved before it is kept", async () => {
  const fast = fakeVault("fast"), id = await add(fast);
  assert.equal(entry(id).kind, "fast_vault"); assert.deepEqual(entry(id).roles, ["manual"]); assert.equal(entry(id).unattended, false);
  assert.throws(() => setRole(id, "automated"), /can be Automated once you allow unattended signing/);
  await assert.rejects(vaults.storePassword({ id, password: "" }, fast), /Enter the vault password/);
  await assert.rejects(vaults.storePassword({ id, password: "wrong" }, fast), /refused to sign: wrong password/);
  assert.equal(hasSecret(vaultSecret(id)), false, "a password that did not sign is not kept");
  assert.deepEqual(await vaults.storePassword({ id, password: "right" }, fast), { id, name: "Bot vault", stored: true });
  assert.equal(fast.signed.length, 1, "one harmless message was signed to prove it");
  assert.equal(getSecret(vaultSecret(id)), "right"); assert.equal(vaults.passwordStored(id), true);
  assert.deepEqual(entry(id).roles, ["manual", "automated"]); assert.equal(entry(id).role, "manual", "allowed is not the same as switched on");
  setRole(id, "automated");
  assert.equal(entry(id).role, "automated");
  assert.equal(vaults.listShares().find(s => s.id === id).unattended, true);
  assert.deepEqual(setDailyBuyLimit(id, 300), { id, daily_buy_limit_usd: 300 });
});

test("stopping it deletes the password and the vault is Manual again; so does losing the password some other way", async () => {
  const fast = fakeVault("fast"), id = await add(fast);
  await vaults.storePassword({ id, password: "right" }, fast); setRole(id, "automated");
  assert.deepEqual(vaults.removeStoredPassword(id), { id, name: "Bot vault", stored: false });
  assert.equal(hasSecret(vaultSecret(id)), false); assert.equal(entry(id).role, "manual"); assert.deepEqual(entry(id).roles, ["manual"]);
  await assert.rejects(vaults.signUnattended(id, async () => "signed"), /Unattended signing is not allowed for Bot vault: its password is not stored/);
  // Allowed again, then the Keychain item goes missing: the list puts it back to Manual by itself.
  await vaults.storePassword({ id, password: "right" }, fast); setRole(id, "automated");
  (await import("../secrets.mjs")).deleteSecret(vaultSecret(id));
  assert.equal(entry(id).role, "manual");
  // Removing the share takes the password with it.
  await vaults.storePassword({ id, password: "right" }, fast);
  vaults.removeShare(id);
  assert.equal(hasSecret(vaultSecret(id)), false);
});

test("a Secure Vault can never sign unattended", async () => {
  const secure = fakeVault("secure"), id = await add(secure);
  await assert.rejects(vaults.storePassword({ id, password: "right" }, secure), /is a Secure Vault: every signature needs its other device/);
  assert.deepEqual(entry(id).roles, ["manual"]);
  await assert.rejects(vaults.signUnattended(id, async () => "signed"), /Secure Vault and cannot sign unattended/);
  await assert.rejects(uniswapExchangeFor({ id: "s", name: "ETH", symbol: "ETH-USD", exchange: "uniswap", leverage: 1, wallet_id: id }), /Secure Vault: every signature needs its other device/);
});

test("signing unattended hands the run the share, the stored password and the vault's address, and shows no QR code", async () => {
  const fast = fakeVault("fast"), id = await add(fast);
  await vaults.storePassword({ id, password: "right" }, fast);
  let got = null;
  const out = await vaults.signUnattended(id, async a => { got = a; return { seen: true, hash: "0xabc" }; });
  assert.deepEqual(out, { seen: true, hash: "0xabc" });
  assert.equal(got.password, "right"); assert.equal(got.address, fast.address); assert.equal(got.kind, "fast_vault");
  assert.match(got.vultPath, /vaults\/vault-.*\.vult$/); assert.equal(got.onQRCodeReady, undefined);
});

// ── The Uniswap venue with a vault ───────────────────────────────────────────
const WETH = { ...KNOWN_TOKENS.base.ETH }, USDC = tousd.usdToken("base");
const POOL = getAddress("0x" + "b1".repeat(20));
const route = { hops: [{ pool: POOL, fee: 500, sqrtPriceX96: BigInt(Math.round(Math.sqrt(2000 * 1e-12) * 2 ** 48)) << 48n, sell: WETH.address, buy: USDC.address, zeroForOne: BigInt(WETH.address) < BigInt(USDC.address), depth: 10n ** 12n }], usd: USDC, native: false };

test("a strategy gets the venue with a Fast Vault only once unattended signing is allowed and the vault is Automated", async () => {
  const fast = fakeVault("fast"), id = await add(fast);
  const s = { id: "vs-1", name: "ETH on Base", symbol: "ETH-USD", exchange: "uniswap", leverage: 1, wallet_id: id };
  await assert.rejects(uniswapExchangeFor(s), /Fast Vault that may not sign unattended yet\. Allow it on the vault's row/);
  await vaults.storePassword({ id, password: "right" }, fast);
  await assert.rejects(uniswapExchangeFor(s), /not set to Automated/);
  setRole(id, "automated"); setDailyBuyLimit(id, 250);
  const x = await uniswapExchangeFor(s);
  assert.equal(x.owner, getAddress(fast.address)); assert.equal(x.key, null); assert.equal(x.sender.vaultId, id); assert.equal(x.dailyLimitUsd, 250);
});

test("a swap through a vault: the vault sends the allowance and the swap; no key is involved", async () => {
  const owner = getAddress("0x" + "c7".repeat(20)), sent = [];
  const sender = { owner, send: async (_c, tx) => { sent.push(tx.functionName); return { hash: "0x" + String(sent.length).padStart(64, "d"), receipt: { status: "success", logs: [] }, confirmed: true }; } };
  const deps = { findRoute: async () => route, balanceOf: async () => 10n ** 30n, allowanceOf: async () => 0n, dryRun: async () => {}, networkFee: async () => 10n ** 13n,
    client: { readContract: async () => 10n ** 30n, getBalance: async () => 10n ** 16n, getBlockNumber: async () => 5000n, getTransactionCount: async () => 7 },
    netChanges: async () => [-20_000_000n, 9_990_000_000_000_000n] };
  const r = await swap.runSwap("base", { token: WETH, side: "buy", amountIn: 20_000_000n, sender }, deps);
  assert.deepEqual(sent, ["approve", "exactInputSingle"]);
  assert.equal(r.confirmed, true); assert.equal(r.spent, 20_000_000n); assert.equal(r.received, 9_990_000_000_000_000n);
});

test("a vault's swap that was signed and not seen has no hash: the strategy is blocked, then it is found on chain by its Swap event", async () => {
  const owner = getAddress("0x" + "c8".repeat(20));
  const sender = { owner, send: async (_c, tx) => (tx.functionName === "approve" ? { hash: "0xa", receipt: {}, confirmed: true } : { hash: null, receipt: null, confirmed: false }) };
  let logs = [], nonce = 7, t = Date.parse("2026-12-03T12:00:00Z");
  const deps = { now: () => t, findRoute: async () => route, balanceOf: async () => 10n ** 30n, allowanceOf: async () => 0n, dryRun: async () => {}, networkFee: async () => 10n ** 13n,
    poolPriceUsd: async () => 2000, marketPrice: async () => ({ price: 2000, ageS: 30, fresh: true }),
    client: { readContract: async () => 10n ** 30n, getBalance: async () => 10n ** 16n, getBlockNumber: async () => 5000n, getTransactionCount: async () => nonce,
      getLogs: async q => { assert.equal(q.address, POOL); assert.equal(q.args.recipient, owner); assert.equal(q.fromBlock, 5000n); return logs; },
      getTransactionReceipt: async ({ hash }) => ({ status: "success", hash, logs: [], blockNumber: 5003n }), getTransaction: async () => null },
    netChanges: async () => [-20_000_000n, 10n ** 16n] };
  const x = new UniswapExchange({ strategyId: "vs-late", chain: "base", token: WETH, sender, db, deps });
  await assert.rejects(x.buyUsd("ETH", 20), /The swap was sent \(signed by the vault\) and has not been seen on Base yet/);
  const pending = JSON.parse(db.getSwapHolding("vs-late").pending);
  assert.equal(pending.hash, null); assert.deepEqual(pending.find, { pool: POOL, fromBlock: "5000", nonce: 7 });
  await assert.rejects(x.getPosition(), /A swap sent earlier \(signed by the vault\) has not been seen/);
  // It lands: found by the pool's Swap to the vault, written to the ledger and the history once.
  logs = [{ transactionHash: "0x" + "ee".repeat(32) }];
  assert.deepEqual(await x.getPosition(), { szi: "0.01", entryPx: "2000", coin: "WETH" });
  assert.match(db.getTradeHistory("vs-late")[0].action, /ENTERED LONG 0\.01 WETH .*seen late/);
  assert.equal(db.getSwapHolding("vs-late").pending, null);

  // One that was mined and did nothing (the count moved on, no Swap), and one never sent at all.
  const y = new UniswapExchange({ strategyId: "vs-failed", chain: "base", token: WETH, sender, db, deps });
  logs = []; await assert.rejects(y.buyUsd("ETH", 20));
  nonce = 8;
  assert.equal(await y.getPosition(), null, "failed on chain: forgotten, no position");
  const z = new UniswapExchange({ strategyId: "vs-dropped", chain: "base", token: WETH, sender, db, deps });
  await assert.rejects(z.buyUsd("ETH", 20));
  await assert.rejects(z.getPosition(), /has not been seen/);
  t += 31 * 60_000;
  assert.equal(await z.getPosition(), null, "half an hour unseen and the count unchanged: it was never sent");
});
