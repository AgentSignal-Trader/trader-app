import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";

const btc = await import("bitcoinjs-lib");
const keys = await import("../bitcoin/keys.mjs");
const memoPay = await import("../bitcoin/memo-payment.mjs");
const { isSegwitAddress, isBitcoinAddress, BTC_CHAIN_ID } = await import("../bitcoin/address.mjs");
const { bitcoinVaultRun, findPayment } = await import("../bitcoin/vault-pay.mjs");
const { fetchBitcoinPortfolio } = await import("../bitcoin/portfolio.mjs");
const db = await import("../db.mjs");
const book = await import("../wallet-book.mjs");
const senders = await import("../swap/senders.mjs");
const { makeThorchainProvider } = await import("../swap/providers/thorchain.mjs");
const assets = await import("../swap/assets.mjs");

// The BIP84 test vector: the phrase everyone knows, its first native segwit address and key
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const FIRST = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu", FIRST_WIF = "KyZpNDKnfs94vbrwhJneDi77V6jF64PWPF8x5cdJb8ifgg2DUc9d";
const MEMO = "=:g:cosmos1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq:44460910177/1/0:WRK:10";
const UTXOS = [
  { txid: "aa".repeat(32), vout: 1, value: 60000, confirmed: true },
  { txid: "bb".repeat(32), vout: 0, value: 50000, confirmed: true },
  { txid: "cc".repeat(32), vout: 0, value: 900000, confirmed: false },
];
const key0 = await keys.keyFromPhrase(PHRASE, 0);
const addr = async n => keys.bitcoinAddressOfKey(await keys.keyFromPhrase(PHRASE, n));
const VAULT = await addr(1);

test("a phrase gives the native segwit key Keplr derives; a WIF key is read the same", async () => {
  assert.equal(await keys.bitcoinAddressOfKey(key0), FIRST);
  assert.equal(Buffer.from(keys.parseBitcoinKey(FIRST_WIF)).toString("hex"), Buffer.from(key0).toString("hex"));
  const p = await keys.previewBitcoinKey(PHRASE, { account: 0 });
  assert.equal(p.address, FIRST);
  assert.equal(p.from, "phrase");
  assert.equal(isSegwitAddress(FIRST), true);
  assert.equal(isBitcoinAddress("bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyv"), false);   // checksum
  await assert.rejects(async () => keys.previewBitcoinKey("not a key"), Error);
});

test("a memo payment: vault first, change second, memo last; confirmed coins only; the higher fee rate", async () => {
  const { psbtHex, plan } = memoPay.buildMemoPsbt({ from: FIRST, to: VAULT, amount: 80000n, memo: MEMO, minFeeRate: 9 }, UTXOS, 5);
  assert.equal(plan.inputs.length, 2);                             // the unconfirmed coin is not spent
  const { hex, txid } = memoPay.finishMemoPayment(psbtHex, await keys.signPsbtWithKey(psbtHex, key0));
  const tx = btc.Transaction.fromHex(hex);
  assert.equal(tx.getId(), txid);
  assert.deepEqual(tx.outs.map(o => Number(o.value)), [80000, plan.change, 0]);
  assert.equal(btc.address.fromOutputScript(tx.outs[0].script), VAULT);
  assert.equal(btc.address.fromOutputScript(tx.outs[1].script), FIRST);
  assert.equal(Buffer.from(btc.script.decompile(tx.outs[2].script)[1]).toString(), MEMO);
  assert.ok(plan.fee / tx.virtualSize() >= 9, "THORChain's minimum rate wins over the network's");
  assert.equal(110000 - 80000 - plan.change, plan.fee);
  for (const i of tx.ins) assert.equal(i.sequence, 0xffffffff);
});

test("a memo payment is refused: too little, a memo too long, a wild fee rate, a non-segwit address", () => {
  const pay = { from: FIRST, to: VAULT, amount: 80000n, memo: MEMO };
  assert.throws(() => memoPay.buildMemoPsbt({ ...pay, amount: 200000n }, UTXOS, 5), Error);
  assert.throws(() => memoPay.buildMemoPsbt({ ...pay, memo: "x".repeat(81) }, UTXOS, 5), Error);
  assert.throws(() => memoPay.buildMemoPsbt(pay, UTXOS, 501), Error);
  assert.throws(() => memoPay.buildMemoPsbt({ ...pay, to: "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2" }, UTXOS, 5), Error);
});

test("a signer that returns another transaction, or signs with another key, is caught before anything is sent", async () => {
  const { psbtHex } = memoPay.buildMemoPsbt({ from: FIRST, to: VAULT, amount: 80000n, memo: MEMO }, UTXOS, 5);
  const other = memoPay.buildMemoPsbt({ from: FIRST, to: await addr(2), amount: 80000n, memo: MEMO }, UTXOS, 5);
  const sent = [];
  const chain = { getUtxos: async () => UTXOS, getFeeRate: async () => 5, broadcast: async hex => { sent.push(hex); return btc.Transaction.fromHex(hex).getId(); } };
  await assert.rejects(memoPay.payWithMemo({ from: FIRST, to: VAULT, amount: 80000n, memo: MEMO }, async () => keys.signPsbtWithKey(other.psbtHex, key0), { chain }), /different transaction/);
  await assert.rejects(keys.signPsbtWithKey(psbtHex, await keys.keyFromPhrase(PHRASE, 3)), Error);
  assert.equal(sent.length, 0);
  const done = await memoPay.payWithMemo({ from: FIRST, to: VAULT, amount: 80000n, memo: MEMO }, hex => keys.signPsbtWithKey(hex, key0), { chain });
  assert.equal(sent.length, 1);
  assert.equal(done.txid.length, 64);
});

test("a Bitcoin key wallet lives in the Keychain, is Manual, and is never handed to anything that signs for EVM", async () => {
  const w = await keys.addBitcoinKey({ name: "Keplr BTC", key: PHRASE, account: 0, known: [] });
  assert.equal(w.address, FIRST);
  await assert.rejects(keys.addBitcoinKey({ name: "again", key: FIRST_WIF, known: [FIRST] }), Error);
  const entry = book.walletBook().find(e => e.id === w.id);
  assert.deepEqual([entry.kind, entry.role, entry.can_sign, entry.key_missing], ["bitcoin_key", "manual", true, false]);
  assert.deepEqual(book.rolesFor(entry), ["manual"]);
  assert.equal(db.listWallets().some(x => x.id === w.id), false);
  assert.equal(db.listWalletRowsRaw().some(x => x.id === w.id), false);
  assert.notEqual(db.getTradingWallet()?.id, w.id);
  assert.throws(() => db.setTradingWallet(w.id), Error);
  assert.equal(JSON.stringify(db.listWalletBookRows()).includes(Buffer.from(key0).toString("hex")), false);
  const list = await senders.listSenders();
  assert.deepEqual(list.bitcoin.map(s => [s.id, s.address, s.kind]), [[w.id, FIRST, "key"]]);
  assert.equal(list.evm.some(s => s.id === w.id), false);
  const signer = await keys.bitcoinSigner(w.id);
  assert.equal(signer.address, FIRST);
});

test("a bc1 address can be watched, and is read by the Bitcoin reader", async () => {
  assert.deepEqual(book.parseAddresses(`x ${VAULT} y`), [VAULT]);
  const fetcher = async url => ({ ok: true, status: 200, json: async () => (String(url).includes("coingecko") ? { bitcoin: { usd: 100000 } } : { chain_stats: { funded_txo_sum: 150000, spent_txo_sum: 50000 }, mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0 } }) });
  const p = await fetchBitcoinPortfolio(VAULT, { fetcher });
  assert.equal(p.chains[0].chainId, BTC_CHAIN_ID);
  assert.equal(p.chains[0].holdings[0].amount, 0.001);
  assert.equal(p.totalUsd, 100);
  const failed = await fetchBitcoinPortfolio(VAULT, { fetcher: async () => { throw new Error("down"); } });
  assert.ok(failed.chains[0].error, "a failed read is an error, not an empty balance");
});

// ── A vault share paying on Bitcoin (stand-in SDK) ──────────────────────────────────────

function standIn({ address = FIRST, prepared = {}, onChainAfterSign = true } = {}) {
  const log = { signed: 0, broadcast: 0 };
  let landed = false;
  const vault = {
    address: async () => address,
    prepareSendTx: async o => { log.asked = o; return { toAddress: o.receiver, toAmount: String(o.amount), memo: o.memo, ...prepared }; },
    extractMessageHashes: async () => ["11".repeat(32)],
    sign: async () => { log.signed++; return { signature: "sig" }; },
    broadcastTx: async () => { log.broadcast++; landed = onChainAfterSign; return "ee".repeat(32); },
  };
  class Vultisig { async initialize() {} isVaultEncrypted() { return false; } async importVault() { return vault; } }
  const chain = { getFeeRate: async () => 4, recentTxs: async () => (landed ? [{ txid: "ee".repeat(32), outputs: [{ address: VAULT, value: 80000 }] }] : []) };
  return { log, land: () => { landed = true; }, deps: { sdk: { Vultisig, MemoryStorage: class {}, Chain: { Bitcoin: "Bitcoin" } }, chain, readFile: () => "share", pollMs: 1, followMs: 60, resubmitAfterMs: 20 } };
}
const PAY = { from: FIRST, to: VAULT, amount: 80000n, memo: MEMO, minFeeRate: 9 };
const job = (kind = "fast_vault") => ({ vultPath: "x", password: "p", kind, setStage: () => {} });

test("a Fast Vault share pays with the memo: checked before signing, sent once, found at the vault's address", async () => {
  const s = standIn();
  const r = await bitcoinVaultRun(PAY, s.deps)(job());
  assert.deepEqual(r, { seen: true, txid: "ee".repeat(32) });
  assert.deepEqual([s.log.signed, s.log.broadcast], [1, 1]);
  assert.equal(s.log.asked.memo, MEMO);
  assert.equal(s.log.asked.feeSettings.byteFee, 9n);               // THORChain's minimum over the network's 4
  assert.equal(await findPayment(FIRST, VAULT, 80000n, s.deps), "ee".repeat(32));
});

test("a vault share signs nothing when the share is another vault's, the prepared payment differs, or one is already on its way", async () => {
  const wrong = standIn({ address: await addr(4) });
  await assert.rejects(bitcoinVaultRun(PAY, wrong.deps)(job()), /Nothing was signed/);
  const changed = standIn({ prepared: { toAddress: await addr(5) } });
  await assert.rejects(bitcoinVaultRun(PAY, changed.deps)(job()), /not the one that was asked for/);
  const noMemo = standIn({ prepared: { memo: "" } });
  await assert.rejects(bitcoinVaultRun(PAY, noMemo.deps)(job()), /not the one that was asked for/);
  const twice = standIn(); twice.land();
  await assert.rejects(bitcoinVaultRun(PAY, twice.deps)(job()), /already on its way/);
  for (const s of [wrong, changed, noMemo, twice]) assert.equal(s.log.signed, 0);
});

test("a Secure Vault's phone sends; signed and not seen is reported as possibly on its way, never as failed", async () => {
  const s = standIn({ onChainAfterSign: false });
  const r = await bitcoinVaultRun(PAY, s.deps)(job("secure_vault"));
  assert.equal(r.seen, false);
  assert.match(r.note, /could pay twice/);
  assert.equal(s.log.signed, 1);
});

// ── THORChain with Bitcoin as the source ────────────────────────────────────────────────

test("THORChain from Bitcoin: one payment of the amount, to an active vault, with THORChain's memo and fee floor", async () => {
  const BTC = assets.findAsset("bitcoin:btc"), ATOM = assets.findAsset("cosmoshub:uatom");
  const DEST = "cosmos1" + "z".repeat(38), memo = `=:g:${DEST}:4900/1/0:WRK:10`;
  const answer = { expectedAmountOut: "500000000", affiliateFee: "10", slippageBps: 20, etaSeconds: 600, totalFees: "5000", outboundFee: "2100", minAmountIn: "1000" };
  const run = async (over = {}, active = true) => {
    const paid = [];
    const p = makeThorchainProvider({
      apis: { thorQuote: async ask => (ask.destination ? { ...answer, inboundAddress: VAULT, memo, expiry: Math.floor(Date.now() / 1000) + 900, minFeeRate: 9, ...over } : answer), thorTrack: async () => ({ status: "completed", observed: true }) },
      isActiveVault: async (address, code) => { assert.equal(code, "BTC"); return active && address === VAULT; },
      sleep: async () => {},
    });
    const req = { from: BTC, to: ATOM, amount: 80000n, slippagePct: 1, feeBips: 10 };
    const [route] = await p.quote(req);
    assert.deepEqual(route.needs.map(n => n.kind), ["bitcoin-wallet", "recipient"]);
    const g = p.execute(route, req, { destinationAddress: DEST, slippagePct: 1, bitcoin: { address: FIRST, name: "Keplr BTC", pay: async x => { paid.push(x); return { txid: "ab".repeat(32) }; } }, record: () => {}, savePending: () => {}, clearPending: () => {} });
    let step; do { step = await g.next(); } while (!step.done);
    return { outcome: step.value, paid };
  };
  const good = await run();
  assert.equal(good.outcome.kind, "success");
  assert.equal(good.paid.length, 1);
  assert.deepEqual([good.paid[0].to, good.paid[0].amount, good.paid[0].memo, good.paid[0].minFeeRate], [VAULT, 80000n, memo, 9]);
  for (const bad of [await run({}, false), await run({ memo: "=:g:" + DEST + ":" + "9".repeat(90) }), await run({ inboundAddress: FIRST })]) {
    assert.notEqual(bad.outcome.kind, "success");
    assert.equal(bad.paid.length, 0);
  }
});
