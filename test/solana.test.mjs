import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, sign as edSign } from "crypto";
import "./helpers.mjs";

const web3 = await import("@solana/web3.js");
const { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, TransactionInstruction } = web3;
const BN = (await import("bn.js")).default;
const keys = await import("../solana/keys.mjs");
const addr = await import("../solana/address.mjs");
const send = await import("../solana/send.mjs");
const { checkSwapTransaction } = await import("../solana/swap-tx.mjs");
const { fetchSolanaPortfolio } = await import("../solana/portfolio.mjs");
const db = await import("../db.mjs");
const book = await import("../wallet-book.mjs");
const senders = await import("../swap/senders.mjs");
const { makeJupiterProvider } = await import("../swap/providers/jupiter.mjs");
const assets = await import("../swap/assets.mjs");
const ray = await import("../raydium/actions.mjs");
const { raydiumHoldings } = await import("../raydium/positions.mjs");
const { poolsView } = await import("../cosmos/pools-view.mjs");

// The phrase everyone knows; its first Solana account as Phantom derives it
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const FIRST = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
const seed0 = await keys.keyFromPhrase(PHRASE, 0);
const pair0 = Keypair.fromSeed(seed0);
const OTHER = Keypair.fromSeed(await keys.keyFromPhrase(PHRASE, 1)).publicKey.toBase58();
const BLOCKHASH = "11111111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const txOf = (instructions, payer = FIRST) => Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: BLOCKHASH, instructions }).compileToV0Message()).serialize()).toString("base64");
const pay = (lamports, to = OTHER, from = FIRST) => SystemProgram.transfer({ fromPubkey: new PublicKey(from), toPubkey: new PublicKey(to), lamports });
const signRaw = (seed, message) => edSign(null, Buffer.from(message), createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]), format: "der", type: "pkcs8" }));

test("a phrase gives the key Phantom derives; an exported key is read in each of its forms", async () => {
  assert.equal(await keys.solanaAddressOfKey(seed0), FIRST);
  const exported = addr.base58Encode(pair0.secretKey);
  for (const form of [exported, JSON.stringify([...pair0.secretKey]), Buffer.from(seed0).toString("hex")]) assert.equal(Buffer.from(await keys.parseSolanaKey(form)).toString("hex"), Buffer.from(seed0).toString("hex"));
  const mixed = Uint8Array.from([...seed0, ...Keypair.generate().publicKey.toBytes()]);
  await assert.rejects(keys.parseSolanaKey(addr.base58Encode(mixed)), /do not belong together/);
  await assert.rejects(keys.parseSolanaKey("nonsense"), /Not a Solana private key/);
  assert.equal((await keys.previewSolanaKey(PHRASE, { account: 0 })).address, FIRST);
});

test("a Solana address is told from the others, and keeps its case when watched", async () => {
  assert.equal(addr.isSolanaAddress(FIRST), true);
  assert.equal(addr.isSolanaAddress("0x1111111111111111111111111111111111111111"), false);
  // An osmo1 address is valid base58 too: it must stay a Cosmos address
  assert.deepEqual(book.parseAddresses(`osmo1qurswpc8qurswpc8qurswpc8qurswpc8jdknsa and ${OTHER}`).filter(a => !a.startsWith("cosmos1")), [OTHER]);
  const { added } = await book.addWatchAddresses(OTHER, { label: "Sol watch" });
  assert.equal(added[0].kind, "solana");
  const entry = book.walletBook().find(e => e.id === added[0].id);
  assert.deepEqual([entry.address, entry.kind, entry.role, entry.can_sign], [OTHER, "solana", "watch", false]);
});

test("a Solana key wallet lives in the Keychain, is Manual, and is never handed to anything that signs for EVM", async () => {
  const w = await keys.addSolanaKey({ name: "Phantom", key: PHRASE, account: 0, known: [] });
  assert.equal(w.address, FIRST);
  const entry = book.walletBook().find(e => e.id === w.id);
  assert.deepEqual([entry.kind, entry.role, entry.can_sign, entry.key_missing, book.rolesFor(entry)], ["solana_key", "manual", true, false, ["manual"]]);
  assert.equal(db.listWallets().some(x => x.id === w.id), false);
  assert.equal(db.listWalletRowsRaw().some(x => x.id === w.id), false);
  assert.throws(() => db.setTradingWallet(w.id), /cannot be the trading wallet/);
  assert.equal(JSON.stringify(db.listWalletBookRows()).includes(Buffer.from(seed0).toString("hex")), false);
  const list = await senders.listSenders();
  assert.deepEqual(list.solana.map(s => [s.id, s.address, s.kind]), [[w.id, FIRST, "key"]]);
  assert.equal(list.evm.some(s => s.id === w.id), false);
  assert.equal((await keys.solanaSigner(w.id)).keypair().publicKey.toBase58(), FIRST);
});

test("SwapKit's Solana payment is that payment and nothing else", async () => {
  const want = { owner: FIRST, target: OTHER, amount: 5000n, decimals: 9 };
  assert.equal(await checkSwapTransaction(txOf([pay(5000)]), want), true);
  await assert.rejects(checkSwapTransaction(txOf([pay(5001)]), want), /unexpected SOL transfer/);
  await assert.rejects(checkSwapTransaction(txOf([pay(5000), pay(5000)]), want), /pays more than once/);
  await assert.rejects(checkSwapTransaction(txOf([pay(5000, Keypair.generate().publicKey.toBase58())]), want), /unexpected SOL transfer/);
  const stray = new TransactionInstruction({ programId: new PublicKey(USDC), keys: [], data: Buffer.alloc(1) });
  await assert.rejects(checkSwapTransaction(txOf([pay(5000), stray]), want), /unexpected program/);
  await assert.rejects(checkSwapTransaction(txOf([pay(5000)], OTHER), want), /not its only signer/);
});

test("signing: the wallet alone, a fresh blockhash, sent once, and unseen is on its way, not failed", async () => {
  const signer = { address: FIRST, keypair: () => pair0 }, sent = [];
  const deps = { latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }), sendRaw: async raw => { sent.push(raw); return "sig"; }, confirmSignature: async () => "confirmed" };
  assert.deepEqual(await send.sendWithKey(signer, txOf([pay(1)]), {}, deps), { signature: "sig" });
  const tx = VersionedTransaction.deserialize(Buffer.from(sent[0], "base64"));
  assert.notEqual(tx.message.recentBlockhash, BLOCKHASH);
  assert.equal(tx.signatures.length, 1);
  assert.ok(tx.signatures[0].some(b => b !== 0));
  await assert.rejects(send.sendWithKey(signer, txOf([pay(1, FIRST, OTHER)], OTHER), {}, deps), /not signed by this wallet alone/);
  await assert.rejects(send.sendWithKey(signer, txOf([pay(1)]), {}, { ...deps, confirmSignature: async () => "timeout" }), e => e.inFlight === true && e.hash === "sig");
  await assert.rejects(send.sendWithKey(signer, txOf([pay(1)]), {}, { ...deps, confirmSignature: async () => "failed" }), e => !e.inFlight);
  assert.equal(sent.length, 3);
});

test("a vault's signature is used only if it verifies for the wallet, in either byte order", () => {
  const message = Buffer.from("a solana message"), sig = signRaw(seed0, message);
  assert.ok(send.vaultSignature({ signature: sig.toString("hex") }, message, FIRST).equals(sig));
  const turned = Buffer.concat([Buffer.from(sig.subarray(0, 32)).reverse(), Buffer.from(sig.subarray(32)).reverse()]);
  assert.ok(send.vaultSignature({ signature: "0x" + turned.toString("hex") }, message, FIRST).equals(sig));
  assert.throws(() => send.vaultSignature({ signature: sig.toString("hex") }, Buffer.from("another message"), FIRST), /does not verify/);
  assert.throws(() => send.vaultSignature({ signature: sig.toString("hex") }, message, OTHER), /does not verify/);
});

function standInVault({ address = FIRST, hashes = null, signWith = seed0 } = {}) {
  const log = { bytes: 0, payload: 0, sent: [] };
  const vault = {
    address: async () => address,
    signBytes: async ({ data }) => { log.bytes++; return { signature: signRaw(signWith, data).toString("hex"), format: "EdDSA" }; },
    prepareSendTx: async () => ({ coin: { chain: "Solana" }, toAddress: address, toAmount: "1", signData: { case: undefined } }),
    extractMessageHashes: async t => hashes ?? [VersionedTransaction.deserialize(Buffer.from(t.signData.value.rawTransactions[0], "base64")).message.serialize()].map(m => Buffer.from(m).toString("hex")),
    sign: async ({ messageHashes }) => { log.payload++; return { signature: signRaw(signWith, Buffer.from(messageHashes[0], "hex")).toString("hex") }; },
  };
  class Vultisig { async initialize() {} isVaultEncrypted() { return false; } async importVault() { return vault; } }
  let landed = false;
  const deps = { sdk: { Vultisig, MemoryStorage: class {}, Chain: { Solana: "Solana" } }, readFile: () => "share", latestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 1 }),
    sendRaw: async raw => { log.sent.push(raw); landed = true; return "x"; }, confirmSignature: async () => (landed ? "confirmed" : "timeout"), stepMs: 1, pollMs: 1, followMs: 30, resubmitAfterMs: 5 };
  return { log, deps };
}
const jobArgs = kind => ({ vultPath: "x", password: "p", kind, setStage: () => {} });

test("a Fast Vault share signs a Solana transaction and the app sends it; a Secure Vault's is shown to the phone", async () => {
  const fast = standInVault();
  const r = await send.solanaVaultRun({ address: FIRST, base64: txOf([pay(1)]) }, fast.deps)(jobArgs("fast_vault"));
  assert.equal(r.seen, true);
  assert.deepEqual([fast.log.bytes, fast.log.payload, fast.log.sent.length], [1, 0, 1]);
  const sentTx = VersionedTransaction.deserialize(Buffer.from(fast.log.sent[0], "base64"));
  assert.equal(addr.base58Encode(sentTx.signatures[0]), r.signature);

  const secure = standInVault();
  const s = await send.solanaVaultRun({ address: FIRST, base64: txOf([pay(1)]) }, secure.deps)(jobArgs("secure_vault"));
  assert.equal(s.seen, true);                                       // the phone did not send it; the app handed in the same bytes
  assert.deepEqual([secure.log.bytes, secure.log.payload, secure.log.sent.length], [0, 1, 1]);
});

test("a vault signs nothing for another wallet, or when what it prepared is not this transaction; a bad signature is not sent", async () => {
  const wrong = standInVault({ address: OTHER });
  await assert.rejects(send.solanaVaultRun({ address: FIRST, base64: txOf([pay(1)]) }, wrong.deps)(jobArgs("fast_vault")), /Nothing was signed/);
  const swapped = standInVault({ hashes: ["00".repeat(40)] });
  await assert.rejects(send.solanaVaultRun({ address: FIRST, base64: txOf([pay(1)]) }, swapped.deps)(jobArgs("secure_vault")), /something other than this transaction/);
  const forged = standInVault({ signWith: Keypair.generate().secretKey.slice(0, 32) });
  await assert.rejects(send.solanaVaultRun({ address: FIRST, base64: txOf([pay(1)]) }, forged.deps)(jobArgs("fast_vault")), /does not verify/);
  for (const s of [wrong, swapped, forged]) assert.equal(s.log.sent.length, 0);
  assert.equal(wrong.log.bytes + swapped.log.payload, 0);
});

test("the read-only run watches only the wallet's accounts the transaction names", async () => {
  const named = Keypair.generate().publicKey.toBase58(), unnamed = Keypair.generate().publicKey.toBase58();
  const ix = new TransactionInstruction({ programId: SystemProgram.programId, keys: [{ pubkey: new PublicKey(named), isSigner: false, isWritable: true }], data: Buffer.alloc(0) });
  const calls = [];
  const token = amount => ({ lamports: 1, data: { parsed: { info: { tokenAmount: { amount: String(amount) } } } } });
  const fetcher = async (_url, init) => {
    const { method, params } = JSON.parse(init.body); calls.push({ method, params });
    const result = method === "getMultipleAccounts" ? { value: [{ lamports: 1000 }, token(50)] } : { value: { err: null, logs: ["Program log: Instruction: Transfer"], accounts: [{ lamports: 900 }, token(20)] } };
    return { ok: true, status: 200, json: async () => ({ result }) };
  };
  const did = await send.simulate(txOf([ix]), FIRST, [named, unnamed], { fetcher, env: {} });
  assert.deepEqual(calls[0].params[0], [FIRST, named]);
  assert.deepEqual([did.lamports, did.tokens.get(named), did.tokens.get(unnamed)], [-100n, -30n, 0n]);
  assert.equal(send.grantsPower(["Program log: Instruction: Approve"]), true);
  assert.equal(send.grantsPower(["Program log: Instruction: SetAuthority"]), true);
  assert.equal(send.grantsPower(["Program log: Instruction: SetAuthority"], { ownMint: true }), false);
  assert.equal(send.grantsPower(did.logs), false);
});

// ── Jupiter ───────────────────────────────────────────────────────────────────────────

const SOL = assets.findAsset("solana:sol"), USDC_A = assets.findAsset("solana:" + USDC);
function jupiter(sim, quoteOver = {}, feeAccount = null) {
  const quote = { inputMint: "So11111111111111111111111111111111111111112", outputMint: USDC, inAmount: "10000000", outAmount: "600000", otherAmountThreshold: "594000", priceImpactPct: "0", routePlan: [], ...quoteOver };
  const sentTo = [], asked = [];
  const p = makeJupiterProvider({
    feeAccountFor: async () => feeAccount,
    fetcher: async (url, init) => { asked.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200, json: async () => (String(url).includes("/quote") ? quote : { swapTransaction: "AAAA" }) }; },
    solanaSend: { checkSigners: async () => {}, simulate: async (_tx, _owner, watched) => ({ lamports: sim.lamports, logs: sim.logs ?? [], tokens: new Map(watched.map(a => [a, sim.tokens?.[a] ?? 0n])) }), grantsPower: send.grantsPower, txUrl: send.txUrl },
    solanaTokens: { SOL_MINT: quote.inputMint, atasOf: async (_o, mint) => [mint + ":ata"], everyTokenAccount: async () => [{ account: "other", mint: "x" }] },
  });
  const req = { from: SOL, to: USDC_A, amount: 10_000_000n, slippagePct: 1, feeBips: 10 };
  const go = async () => {
    const [route] = await p.quote(req);
    const g = p.execute(route, req, { slippagePct: 1, solana: { address: FIRST, name: "Phantom", send: async tx => { sentTo.push(tx); return { signature: "sig" }; } }, record: () => {} });
    let s; do { s = await g.next(); } while (!s.done);
    return s.value;
  };
  return { go, sentTo, p, asked, req };
}

test("Jupiter: signed only when the read-only run shows the swap and nothing else", async () => {
  const out = USDC + ":ata";
  const good = jupiter({ lamports: -10_005_000n, tokens: { [out]: 598_000n } });
  assert.equal((await good.go()).kind, "success");
  assert.equal(good.sentTo.length, 1);
  assert.equal(good.p.supports(SOL, USDC_A), true);
  assert.equal(good.p.supports(SOL, assets.findAsset("bitcoin:btc")), false);
  for (const [sim, why] of [
    [{ lamports: -40_000_000n, tokens: { [out]: 598_000n } }, /takes more than the amount sold/],
    [{ lamports: -10_005_000n, tokens: { [out]: 500_000n } }, /less than the quote's floor/],
    [{ lamports: -10_005_000n, tokens: { [out]: 598_000n, other: -1n } }, /takes another token/],
    [{ lamports: -10_005_000n, tokens: { [out]: 598_000n }, logs: ["Program log: Instruction: Approve"] }, /power over the wallet's tokens/],
  ]) {
    const bad = jupiter(sim), r = await bad.go();
    assert.equal(r.kind, "error"); assert.match(r.text, why); assert.equal(bad.sentTo.length, 0);
  }
  const moved = jupiter({ lamports: 0n }, {}), [route] = await moved.p.quote({ from: SOL, to: USDC_A, amount: 10_000_000n, slippagePct: 1 });
  assert.equal(route.amountOut, 600_000n);
  assert.equal(route.ourFee, undefined);                              // the fee wallet has no account for either token: no fee
  assert.equal(moved.asked.some(a => a.url.includes("platformFeeBps")), false);
});

test("Jupiter: the fee is asked for only when the fee wallet has an account to take it, and is shown", async () => {
  const out = USDC + ":ata", fee = { account: "FeeTokenAccount", mint: USDC };
  const j = jupiter({ lamports: -10_005_000n, tokens: { [out]: 598_000n } }, { platformFee: { amount: "600", feeBps: 10 } }, fee);
  const [route] = await j.p.quote(j.req);
  assert.deepEqual([route.ourFee.amount, route.ourFee.asset.symbol, route.ourFee.bips], [600n, "USDC", 10]);
  assert.equal((await j.go()).kind, "success");
  assert.ok(j.asked.filter(a => a.url.includes("/quote")).every(a => a.url.includes("platformFeeBps=10")));
  assert.equal(j.asked.find(a => a.url.endsWith("/swap")).body.feeAccount, "FeeTokenAccount");
  // Jupiter answering with another fee than asked for: nothing is signed
  const other = jupiter({ lamports: -10_005_000n, tokens: { [out]: 598_000n } }, { platformFee: { amount: "6000", feeBps: 100 } }, fee), r = await other.go();
  assert.match(r.text, /different fee/); assert.equal(other.sentTo.length, 0);
});

// ── Raydium ───────────────────────────────────────────────────────────────────────────

test("Raydium: prices snap to the pool's ticks; amounts are exact", () => {
  const tick = ray.tickOfPrice(60.5, 9, 6, 1);
  assert.ok(Math.abs(ray.priceOfTick(tick, 9, 6) - 60.5) < 0.01);
  assert.equal(Math.abs(ray.tickOfPrice(60.5, 9, 6, 10) % 10), 0);
  const state = { tickSpacing: 10, tickCurrent: tick }, A = { decimals: 9 }, B = { decimals: 6 };
  const r = ray.rangeFor({ width_pct: 5 }, state, A, B);
  assert.ok(r.tickLower < tick && r.tickUpper > tick && r.tickLower % 10 === 0 && r.tickUpper % 10 === 0);
  const own = ray.rangeFor({ price_lower: "70", price_upper: "80" }, state, A, B);
  assert.ok(own.priceLower >= 69.9 && own.priceUpper <= 80.1 && own.tickLower > tick);
  assert.throws(() => ray.rangeFor({ price_lower: "80", price_upper: "70" }, state, A, B), /above the lower/);
  assert.throws(() => ray.rangeFor({ width_pct: 95 }, state, A, B), /between/);
  assert.equal(ray.toRaw("1.5", 6), 1_500_000n);
  assert.throws(() => ray.toRaw("1.1234567", 6), /decimal places/);
  assert.throws(() => ray.toRaw("-1", 6), /number/);
});

const MINT_A = "So11111111111111111111111111111111111111112";
function judged(sim, allow, { nft = null } = {}) {
  const c = { wallet: { address: FIRST }, mintA: { address: MINT_A, decimals: 9 }, mintB: { address: USDC, decimals: 6 }, symA: "SOL", symB: "USDC", found: null };
  const deps = {
    solanaSend: { checkSigners: async () => {}, grantsPower: send.grantsPower, simulate: async (_t, _o, watched) => ({ lamports: sim.lamports ?? 0n, logs: sim.logs ?? [], tokens: new Map(watched.map(a => [a, sim.tokens?.[a] ?? 0n])) }) },
    solanaTokens: { atasOf: async (_o, mint) => [mint + ":ata"], everyTokenAccount: async () => [{ account: "other", mint: "x" }, { account: USDC + ":ata", mint: USDC }] },
  };
  return ray.judge({ base64: "AAAA", extra: [], allow, expect: { nft } }, c, deps);
}

test("Raydium: a transaction is held to what its action allows", async () => {
  const usdc = USDC + ":ata";
  // An addition of at most 0.1 SOL and 6.5 USDC
  const allow = { minA: -100_000_000n, minB: -6_500_000n, cost: 10_000_000n };
  const ok = await judged({ lamports: -100_500_000n, tokens: { [usdc]: -6_400_000n } }, allow);
  assert.deepEqual([ok.a, ok.b, ok.sol], [null, -6_400_000n, -100_500_000n]);
  await assert.rejects(judged({ lamports: -100_500_000n, tokens: { [usdc]: -7_000_000n } }, allow), /moves more USDC than allowed/);
  await assert.rejects(judged({ lamports: -200_000_000n, tokens: { [usdc]: -1n } }, allow), /costs more SOL than allowed/);
  await assert.rejects(judged({ lamports: -1n, tokens: { other: -5n } }, allow), /takes another token/);
  await assert.rejects(judged({ lamports: -1n, logs: ["Program log: Instruction: SetAuthority"] }, allow), /power over the wallet's tokens/);
  // Opening a position makes its own token and gives up the right to mint more
  await judged({ lamports: -1n, logs: ["Program log: Instruction: SetAuthority"] }, allow, { nft: "new" });
  // A removal must bring in at least its floor
  await assert.rejects(judged({ lamports: 5n, tokens: { [usdc]: 10n } }, { minA: 0n, minB: 900n, cost: 10_000_000n }), /moves more USDC than allowed/);
});

test("Raydium: nothing starts without the confirm word, and nothing is signed in dry-run", async () => {
  await assert.rejects(ray.start({ action: "collect", wallet: "w", nft: "n" }), /Not confirmed/);
  await assert.rejects(ray.start({ action: "burn", confirm: "CONFIRM" }), /Unknown action/);
  process.env.TRADER_DRY_RUN = "1";
  try { await assert.rejects(ray.start({ action: "collect", wallet: "w", nft: "n", confirm: "CONFIRM" }), /dry-run/); }
  finally { delete process.env.TRADER_DRY_RUN; }
  await assert.rejects(ray.preview({ action: "collect", wallet: "nobody", nft: "n" }, { listSolanaSenders: async () => [] }), /Choose a Solana wallet/);
});

const fakePosition = (over = {}) => ({
  position: { nftMint: new PublicKey(OTHER), tickLower: -28500, tickUpper: -27500 },
  pool: { poolInfo: { mintA: { address: MINT_A, decimals: 9, symbol: "" }, mintB: { address: USDC, decimals: 6, symbol: "" }, feeRate: 0.0004 }, state: { tickCurrent: -28000, id: new PublicKey(FIRST) } },
  amountA: new BN("2000000000"), amountB: new BN("50000000"), feeA: new BN("10000000"), feeB: new BN("1500000"), rewards: [], ...over,
});
const prices = async () => new Map([[MINT_A, { price: 60, symbol: "SOL", decimals: 9 }], [USDC, { price: 1, symbol: "usdc", decimals: 6 }]]);

test("Raydium positions become holdings: both sides, uncollected fees, the range, and the value", async () => {
  const [h] = await raydiumHoldings(FIRST, { readPositions: async () => [fakePosition()], prices });
  assert.deepEqual([h.kind, h.symbol, h.venue, h.nftMint, h.range.inRange], ["lp-cl", "SOL/USDC", "raydium", OTHER, true]);
  assert.deepEqual(h.parts.map(p => [p.symbol, p.amount]), [["SOL", 2], ["USDC", 50], ["SOL fees", 0.01], ["USDC fees", 1.5]]);
  assert.equal(h.usdValue, 120 + 50 + 0.6 + 1.5);
  assert.match(h.note, /In range · \$2\.10 uncollected/);
  const [out] = await raydiumHoldings(FIRST, { readPositions: async () => [fakePosition({ pool: { ...fakePosition().pool, state: { tickCurrent: -20000, id: new PublicKey(FIRST) } } })], prices });
  assert.equal(out.range.inRange, false);
  const [unpriced] = await raydiumHoldings(FIRST, { readPositions: async () => [fakePosition()], prices: async () => new Map([[USDC, { price: 1, symbol: "USDC", decimals: 6 }]]) });
  assert.equal(unpriced.usdValue, null);                              // a side with no price: no total, never a low one
});

test("the Yield page lists Raydium positions per Solana wallet; a wallet that cannot be read is said, not shown empty", async () => {
  const entries = [
    { id: "sol-a", name: "Phantom", kind: "solana_key", address: FIRST, show_on_portfolio: true },
    { id: "watch-b", name: "Watched", kind: "solana", address: OTHER, show_on_portfolio: true },
    { id: "vault-c", name: "Vault", kind: "fast_vault", is_vault: true, address: "0x" + "1".repeat(40), sol_address: Keypair.generate().publicKey.toBase58(), show_on_portfolio: true },
  ];
  const quiet = { osmosis: async () => [], thor: async () => ({ chains: [] }), side: async () => ({ chains: [] }), fresh: true };
  const v = await poolsView(entries, { ...quiet, raydium: async a => { if (a === OTHER) throw new Error("node down"); return a === FIRST ? await raydiumHoldings(a, { readPositions: async () => [fakePosition()], prices }) : []; } });
  assert.equal(v.asked.solana, 3);
  assert.deepEqual(v.raydium.map(r => [r.wallet, r.wallet_id, r.can_manage, r.nft]), [["Phantom", "sol-a", true, OTHER]]);
  assert.deepEqual(v.failed.map(f => [f.wallet, f.where]), [["Watched", "Raydium"]]);
  assert.equal(v.can_open_raydium, true);
});

test("the Solana reader: a failed read is an error; without an indexed node it says what it could not check", async () => {
  const down = await fetchSolanaPortfolio(FIRST, { fetcher: async () => { throw new Error("down"); }, env: {}, positions: null });
  assert.ok(down.chains[0].error);
  const fetcher = async (url, init) => {
    if (String(url).includes("llama")) return { ok: true, json: async () => ({ coins: { ["solana:" + MINT_A]: { price: 60, symbol: "SOL", confidence: 0.99 } } }) };
    const { method } = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ result: method === "getBalance" ? { value: 2_000_000_000 } : { value: [] } }) };
  };
  const p = await fetchSolanaPortfolio(FIRST, { fetcher, env: {}, positions: null });
  assert.equal(p.totalUsd, 120);
  assert.match(p.chains[0].warnings[0], /only SOL and the tokens on the Swap page/);
  assert.equal(p.chains[0].chainId, addr.SOL_CHAIN_ID);
});
