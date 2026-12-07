import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress } from "viem";
import "./helpers.mjs";

const assets = await import("../swap/assets.mjs");
const { CHAINS, getChain, validAddress } = await import("../swap/chains.mjs");
const { makeUniswapProvider, approveSpender, checkTx, primaryTypeOf } = await import("../swap/providers/uniswap.mjs");
const { makeSwapkitProvider, checkCosmosTx, toBase } = await import("../swap/providers/swapkit.mjs");
const { makeOsmosisProvider } = await import("../swap/providers/osmosis.mjs");
const { makeThorchainProvider, toThor, fromThor } = await import("../swap/providers/thorchain.mjs");
const { MsgSend } = await import("cosmjs-types/cosmos/bank/v1beta1/tx");
const senders = await import("../swap/senders.mjs");
const engine = await import("../swap/engine.mjs");
const { readFileSync } = await import("fs");

const A = id => assets.findAsset(id);
const OWNER = "0x1111111111111111111111111111111111111111";
const ROUTER = "0x2222222222222222222222222222222222222222";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const USDC_BASE = A("base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"), ETH_BASE = A("base:" + assets.NATIVE_TOKEN), WETH_BASE = A("base:0x4200000000000000000000000000000000000006");
const ETH_MAIN = A("ethereum:" + assets.NATIVE_TOKEN), USDC_MAIN = A("ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"), WBTC_MAIN = A("ethereum:0x2260fac5e5542a773aa44fbcfedf7c193bc2c599");
const BTC = A("bitcoin:btc"), ATOM = A("cosmoshub:uatom"), OSMO = A("osmosis:uosmo"), SOL = A("solana:sol");
const UNLIMITED = "f".repeat(64);

async function run(gen) { const seen = []; for (;;) { const { value, done } = await gen.next(); if (done) return { outcome: value, seen }; seen.push(value); } }
const fakeSender = (over = {}) => {
  const sent = [];
  return { id: "w1", name: "Test wallet", address: OWNER, kind: "key", canSignTyped: true, sent,
    send: async (chain, tx) => { sent.push({ chain, ...tx }); return { hash: "0x" + String(sent.length).padStart(64, "0"), receipt: { status: "success" } }; },
    signTypedData: async typed => { sent.push({ typed }); return "0xsig"; }, ...over };
};

// ── the catalogue ─────────────────────────────────────────────────────────────────────

test("every listed asset sits on a listed chain and is found by its id", () => {
  for (const a of assets.ASSETS) { assert.ok(getChain(a.chain)); assert.equal(assets.findAsset(a.id), a); }
  assert.equal(new Set(assets.ASSETS.map(a => a.id)).size, assets.ASSETS.length);
  assert.equal(assets.SWAP_FEE_BIPS, 25);
});

test("the legs of an EVM trade: one swap, a bridge, or swap-bridge-swap, with the fee on the first swap only", () => {
  const legs = (f, t) => assets.buildSwapLegs(f.evm, t.evm).map(l => `${l.kind}:${l.tokenIn.symbol}@${l.tokenIn.chainId}>${l.tokenOut.symbol}@${l.tokenOut.chainId}${l.fee ? "*" : ""}`);
  assert.deepEqual(legs(USDC_BASE, ETH_BASE), ["swap:USDC@8453>ETH@8453*"]);
  assert.deepEqual(legs(ETH_BASE, ETH_MAIN), ["bridge:ETH@8453>ETH@1"]);                      // a pure bridge carries no fee
  assert.deepEqual(legs(USDC_BASE, ETH_MAIN), ["swap:USDC@8453>ETH@8453*", "bridge:ETH@8453>ETH@1"]);
  assert.deepEqual(legs(WETH_BASE, WBTC_MAIN), ["swap:WETH@8453>USDC@8453*", "bridge:USDC@8453>USDC@1", "swap:USDC@1>WBTC@1"]);
});

test("a token the page names is rebuilt from plain facts, and nonsense is refused", () => {
  const good = assets.cleanAsset({ id: "base:0xACFE6019ED1A7DC6F7B508C02D1B04EC88CC21BF".toLowerCase(), chain: "base", symbol: "VVV", decimals: 18, evm: { chainId: 1, address: "0xdead" }, logoURI: "javascript:alert(1)" });
  assert.equal(good.evm.chainId, 8453);                                   // from the chain, not from what was sent
  assert.equal(good.evm.address, "0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf");
  assert.equal(good.logoURI, undefined);
  assert.equal(assets.cleanAsset({ id: "base:nonsense", chain: "base", symbol: "X", decimals: 18 }), null);
  assert.equal(assets.cleanAsset({ id: "base:0x" + "1".repeat(40), chain: "base", symbol: "X", decimals: 99 }), null);
  assert.equal(assets.cleanAsset({ id: "nowhere:0x" + "1".repeat(40), chain: "nowhere", symbol: "X", decimals: 18 }), null);
  assert.equal(assets.cleanAsset({ id: "bitcoin:fake", chain: "bitcoin", symbol: "BTC", decimals: 8 }), null);
});

test("SwapKit identifiers map to the page's ids", () => {
  assert.equal(assets.assetIdForSwapkit("BASE.USDC-0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), USDC_BASE.id);
  assert.equal(assets.assetIdForSwapkit("ETH.ETH"), ETH_MAIN.id);
  assert.equal(assets.assetIdForSwapkit("BTC.BTC"), "bitcoin:btc");
  assert.equal(assets.assetIdForSwapkit("GAIA.ATOM"), "cosmoshub:uatom");
  assert.equal(assets.assetIdForSwapkit("XRP.XRP"), undefined);
});

test("amounts are exact", () => {
  assert.equal(assets.toUnits("1.5", 6), 1_500_000n);
  assert.equal(assets.toUnits("0.000001", 6), 1n);
  assert.equal(assets.fromUnits(1_500_000n, 6), "1.5");
  assert.equal(toBase("0.123456789", 6), 123456n);
  assert.throws(() => assets.toUnits("1.0000001", 6));
  assert.throws(() => assets.toUnits("1e6", 6));
  assert.throws(() => assets.toUnits("-1", 6));
});

test("addresses are checked per chain", () => {
  assert.ok(validAddress("base", OWNER));
  assert.ok(validAddress("bitcoin", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"));
  assert.ok(!validAddress("bitcoin", OWNER));
  assert.ok(!validAddress("osmosis", "cosmos1vj0h76hp378ufnypjv2234m23q2g7pj98r7dgq"));
  assert.equal(CHAINS.find(c => c.key === "solana").signs, "solana");
});

// ── Uniswap provider ──────────────────────────────────────────────────────────────────

function fakeTradeApi({ permit = true, allowanceGiven = false } = {}) {
  const calls = [];
  const approveData = spender => "0x095ea7b3" + spender.slice(2).toLowerCase().padStart(64, "0") + UNLIMITED;
  const permitData = () => ({ domain: { name: "Permit2", chainId: 8453, verifyingContract: PERMIT2 }, types: { EIP712Domain: [], PermitSingle: [{ name: "details", type: "PermitDetails" }, { name: "spender", type: "address" }], PermitDetails: [{ name: "token", type: "address" }] }, values: { details: { token: USDC_BASE.evm.address }, spender: ROUTER } });
  let onChainPermit = false;
  return {
    calls, givePermit: () => { onChainPermit = true; },
    uniswapQuote: async q => { calls.push(["quote", q]); return { routing: "CLASSIC", quote: { output: { amount: "990" }, gasFee: "1000", gasFeeUSD: "0.02", priceImpact: 0.1 }, permitData: permit && !onChainPermit && q.tokenIn !== assets.NATIVE_TOKEN ? permitData() : null, amountOut: 990n, feeAmount: q.feeBips > 0 ? 1n : 0n }; },
    uniswapApproval: async a => { calls.push(["approval", a]); return { approval: allowanceGiven ? null : { to: a.token, from: a.walletAddress, data: approveData(PERMIT2), value: "0", chainId: a.chainId }, cancel: null }; },
    uniswapSwapTx: async b => { calls.push(["swap", b]); return { to: ROUTER, from: OWNER, data: "0xabcdef", value: "0", chainId: 8453 }; },
  };
}
const uniReq = (from, to, amount) => ({ from, to, amount, slippagePct: 1, feeBips: 10, evmAddress: OWNER });
const balances = start => { let n = start; return { balanceOf: async () => n, bump: by => { n += by; } }; };

test("Uniswap: the allowance is for the exact amount, never the unlimited one the API hands back", async () => {
  const api = fakeTradeApi(), sender = fakeSender(), bal = balances(0n), rows = [];
  const p = makeUniswapProvider({ apis: api, balanceOf: async () => { const v = await bal.balanceOf(); bal.bump(990n); return v; }, arrivalPollMs: 1 });
  const [route] = await p.quote(uniReq(USDC_BASE, WETH_BASE, 1_000_000n));
  assert.equal(route.amountOut, 990n);
  assert.equal(route.ourFee.bips, 10);
  const { outcome } = await run(p.execute(route, uniReq(USDC_BASE, WETH_BASE, 1_000_000n), { evm: sender, record: r => rows.push(r) }));
  assert.equal(outcome.kind, "success", outcome.text);
  const approve = sender.sent[0];
  assert.equal(approve.to, USDC_BASE.evm.address);
  assert.ok(!approve.data.includes(UNLIMITED));
  assert.equal(BigInt("0x" + approve.data.slice(74)), 1_000_000n);
  assert.equal(getAddress("0x" + approve.data.slice(34, 74)), getAddress(PERMIT2));
  assert.ok(sender.sent[1].typed, "a wallet that can sign a permit signs it");
  assert.equal(sender.sent[1].typed.primaryType, "PermitSingle");
  assert.ok(!("EIP712Domain" in sender.sent[1].typed.types));
  assert.equal(api.calls.find(c => c[0] === "swap")[1].signature, "0xsig");
  assert.equal(sender.sent[2].to, ROUTER);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].spent, 1_000_000n);
});

test("Uniswap: a Secure Vault cannot sign a permit, so Permit2 is allowed on chain for the exact amount", async () => {
  const api = fakeTradeApi({ allowanceGiven: true }), bal = balances(0n);
  const sender = fakeSender({ kind: "secure_vault", canSignTyped: false, signTypedData: async () => { throw new Error("must not be asked"); } });
  const realSend = sender.send;
  sender.send = async (chain, tx) => { if (tx.to.toLowerCase() === PERMIT2.toLowerCase()) api.givePermit(); return realSend(chain, tx); };
  const p = makeUniswapProvider({ apis: api, balanceOf: async () => { const v = await bal.balanceOf(); bal.bump(990n); return v; }, arrivalPollMs: 1 });
  const [route] = await p.quote(uniReq(USDC_BASE, WETH_BASE, 1_000_000n));
  const { outcome } = await run(p.execute(route, uniReq(USDC_BASE, WETH_BASE, 1_000_000n), { evm: sender }));
  assert.equal(outcome.kind, "success", outcome.text);
  const onChain = sender.sent[0];
  assert.equal(getAddress(onChain.to), getAddress(PERMIT2));
  const { args } = decodeFunctionData({ abi: [{ type: "function", name: "approve", inputs: [{ type: "address" }, { type: "address" }, { type: "uint160" }, { type: "uint48" }], outputs: [] }], data: onChain.data });
  assert.equal(args[0].toLowerCase(), USDC_BASE.evm.address);
  assert.equal(getAddress(args[1]), getAddress(ROUTER));
  assert.equal(args[2], 1_000_000n);
  assert.ok(Number(args[3]) - Date.now() / 1000 <= 30 * 60 + 5);
  assert.equal(api.calls.find(c => c[0] === "swap")[1].signature, undefined);
});

test("Uniswap: a transaction for another wallet, another chain, or a strange approval is refused", () => {
  const tx = { to: ROUTER, from: OWNER, data: "0xabcdef", value: "0", chainId: 8453 };
  checkTx(tx, 8453, OWNER);
  assert.throws(() => checkTx({ ...tx, from: ROUTER }, 8453, OWNER));
  assert.throws(() => checkTx({ ...tx, chainId: 1 }, 8453, OWNER));
  assert.throws(() => checkTx({ ...tx, data: "" }, 8453, OWNER));
  const good = { to: USDC_BASE.evm.address, data: "0x095ea7b3" + PERMIT2.slice(2).toLowerCase().padStart(64, "0") + UNLIMITED };
  assert.equal(approveSpender(good, USDC_BASE.evm.address), getAddress(PERMIT2));
  assert.throws(() => approveSpender({ ...good, to: ROUTER }, USDC_BASE.evm.address));                       // approve on some other contract
  assert.throws(() => approveSpender({ ...good, data: "0xa9059cbb" + good.data.slice(10) }, USDC_BASE.evm.address));   // a transfer dressed as an approval
  assert.equal(primaryTypeOf({ EIP712Domain: [], A: [{ name: "b", type: "B" }], B: [] }), "A");
});

test("Uniswap: a failure after the first leg says what the wallet holds now and keeps it for later", async () => {
  const api = fakeTradeApi({ permit: false, allowanceGiven: true });
  let n = 0n, calls = 0, saved = null;
  const sender = fakeSender();
  const realSend = sender.send;
  sender.send = async (chain, tx) => { if (++calls === 2) throw new Error("The chain would reject this now"); return realSend(chain, tx); };
  const p = makeUniswapProvider({ apis: { ...api, uniswapQuote: async q => ({ ...(await api.uniswapQuote(q)), routing: q.tokenInChainId === q.tokenOutChainId ? "CLASSIC" : "BRIDGE" }) }, balanceOf: async () => { const v = n; n += 990n; return v; }, arrivalPollMs: 1 });
  const req = uniReq(USDC_BASE, ETH_MAIN, 1_000_000n);
  const [route] = await p.quote(req);
  assert.equal(route.steps.length, 2);
  const { outcome } = await run(p.execute(route, req, { evm: sender, savePending: r => { saved = r; }, clearPending: () => { saved = null; } }));
  assert.equal(outcome.kind, "error");
  assert.match(outcome.text, /Step 2 of 2/);
  assert.match(outcome.text, /now holds/);
  assert.equal(saved.kind, "continue");
  assert.equal(saved.heldId, ETH_BASE.id);
  assert.equal(saved.arriving, false);
});

// ── SwapKit provider ──────────────────────────────────────────────────────────────────

test("SwapKit: Bitcoin is paid by deposit, only on routes a plain send can carry", async () => {
  const route = hint => ({ routeId: "r1", providers: ["NEAR"], expectedBuyAmount: "0.5", fees: [], estimatedTime: { total: 600 }, txHint: hint });
  let status = "not_started", saved = null, cleared = false;
  const api = {
    swapkitQuote: async () => ({ routes: [route("simpleTransfer"), { ...route("transferWithMemo"), routeId: "memo" }], declined: [] }),
    swapkitSwap: async b => { assert.equal(b.disableBuildTx, true); return { txType: "PSBT", tx: null, expectedBuyAmount: "0.5", targetAddress: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", depositChannelId: "chan-1" }; },
    swapkitTrack: async b => { assert.deepEqual(b, { depositChannelId: "chan-1" }); const s = status; status = status === "not_started" ? "swapping" : "completed"; return { status: s }; },
  };
  const p = makeSwapkitProvider({ apis: api, sleep: async () => {} });
  const req = { from: BTC, to: ETH_MAIN, amount: 1_000_000n, slippagePct: 1, feeBips: 10 };
  const routes = await p.quote(req);
  assert.equal(routes.length, 1, "the memo route is left out");
  assert.deepEqual(routes[0].needs.map(n => n.kind), ["source-address", "recipient"]);
  const { outcome, seen } = await run(p.execute(routes[0], req, { destinationAddress: OWNER, sourceAddress: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", savePending: r => { saved = r; }, clearPending: () => { cleared = true; } }));
  assert.equal(outcome.kind, "success", outcome.text);
  assert.equal(saved.kind, "deposit");
  assert.ok(cleared);
  const asked = seen.find(x => x.deposit);
  assert.equal(asked.deposit.amount, "0.01");
  assert.match(asked.deposit.uri, /^bitcoin:bc1q.*\?amount=0\.01$/);
  assert.ok(seen.some(x => /received/.test(x.status) && !x.deposit), "once funds are seen the address is no longer shown");
});

test("SwapKit: the price moving more than 1% between quote and build stops the swap", async () => {
  const api = { swapkitQuote: async () => ({ routes: [{ routeId: "r", providers: ["CHAINFLIP"], expectedBuyAmount: "1", fees: [], txHint: "contractCall" }], declined: [] }), swapkitSwap: async () => ({ txType: "EVM", tx: { from: OWNER, to: ROUTER, data: "0x" }, expectedBuyAmount: "0.98" }) };
  const p = makeSwapkitProvider({ apis: api });
  const req = { from: ETH_MAIN, to: SOL, amount: 10n ** 18n, slippagePct: 1, feeBips: 10 };
  const [route] = await p.quote(req);
  const sender = fakeSender();
  const { outcome } = await run(p.execute(route, req, { evm: sender, destinationAddress: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU" }));
  assert.equal(outcome.kind, "error");
  assert.match(outcome.text, /price moved/);
  assert.equal(sender.sent.length, 0);
});

test("SwapKit: an EVM allowance is cut to the amount sold, and a transaction for another wallet is refused", async () => {
  const mk = from => ({ swapkitQuote: async () => ({ routes: [{ routeId: "r", providers: ["ONEINCH"], expectedBuyAmount: "1", fees: [], txHint: "contractCall" }], declined: [] }),
    swapkitSwap: async () => ({ txType: "EVM", tx: { from, to: ROUTER, data: "0x1234", value: "0" }, approvalTx: { from, to: USDC_MAIN.evm.address, data: "0x095ea7b3" + ROUTER.slice(2).padStart(64, "0") + UNLIMITED }, expectedBuyAmount: "1" }),
    swapkitTrack: async () => ({ status: "completed" }) });
  const req = { from: USDC_MAIN, to: SOL, amount: 5_000_000n, slippagePct: 1, feeBips: 10 };
  const ctx = s => ({ evm: s, destinationAddress: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU" });
  const good = makeSwapkitProvider({ apis: mk(OWNER), sleep: async () => {} }), sender = fakeSender();
  const { outcome } = await run(good.execute((await good.quote(req))[0], req, ctx(sender)));
  assert.equal(outcome.kind, "success", outcome.text);
  assert.equal(BigInt("0x" + sender.sent[0].data.slice(74)), 5_000_000n);
  assert.equal(sender.sent[1].to, ROUTER);
  const bad = makeSwapkitProvider({ apis: mk(ROUTER) }), other = fakeSender();
  const r = await run(bad.execute((await bad.quote(req))[0], req, ctx(other)));
  assert.equal(r.outcome.kind, "error");
  assert.equal(other.sent.length, 0);
});

test("SwapKit: a Cosmos route must be exactly one send of the quoted amount from this wallet", () => {
  const me = "cosmos1vj0h76hp378ufnypjv2234m23q2g7pj98r7dgq";
  const tx = { chainId: "cosmoshub-4", memo: "=:ETH.ETH:0x…", msgs: [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: me, toAddress: "cosmos1xyz", amount: [{ denom: "uatom", amount: "1000000" }] } }] };
  checkCosmosTx(tx, ATOM, 1_000_000n, me);
  assert.throws(() => checkCosmosTx(tx, ATOM, 999_999n, me));
  assert.throws(() => checkCosmosTx({ ...tx, chainId: "osmosis-1" }, ATOM, 1_000_000n, me));
  assert.throws(() => checkCosmosTx({ ...tx, msgs: [...tx.msgs, tx.msgs[0]] }, ATOM, 1_000_000n, me));
  assert.throws(() => checkCosmosTx({ ...tx, msgs: [{ ...tx.msgs[0], typeUrl: "/cosmos.staking.v1beta1.MsgDelegate" }] }, ATOM, 1_000_000n, me));
  assert.throws(() => checkCosmosTx(tx, ATOM, 1_000_000n, "cosmos1someoneelse"));
});

test("SwapKit: Solana can be received and paid from", () => {
  const p = makeSwapkitProvider({});
  assert.equal(p.supports(SOL, ETH_MAIN), true);
  assert.equal(p.supports(ETH_MAIN, SOL), true);
  assert.equal(p.supports(OSMO, ETH_MAIN), false);        // Osmosis tokens carry no SwapKit id
});

// ── Osmosis provider ──────────────────────────────────────────────────────────────────

test("Osmosis: the fee is a send in the same transaction, the floor follows the limit, the page's quote is not signed", async () => {
  const USDC_OSMO = A("osmosis:ibc/498A0751C798A0D9A389AA3691123DADA57DAA4FE165D5C75894505B876BA6E4");
  let quoted = 0, sentMessages = null;
  const fetcher = async url => { quoted++; assert.match(String(url), /tokenIn=999000uosmo/); return { ok: true, json: async () => ({ amount_out: quoted === 1 ? "500000" : "480000", price_impact: "-0.001", route: [{ pools: [{ id: 1464, token_out_denom: USDC_OSMO.denom }] }] }) }; };
  const signer = { address: "osmo1vj0h76hp378ufnypjv2234m23q2g7pj90cda7j", name: "Keplr", chain: {}, pubkey: new Uint8Array(33) };
  const held = { uosmo: 5_000_000n, [USDC_OSMO.denom]: 0n };
  const p = makeOsmosisProvider({ fetcher, balanceOf: async a => held[a.denom],
    cosmosTx: { estimate: async (_s, messages) => { sentMessages = messages; return { feeUnits: 2500, fee: 0.0025 }; }, signAndSend: async () => { held[USDC_OSMO.denom] = 481_000n; return { hash: "ABC", confirmed: true, ok: true }; } } });
  const req = { from: OSMO, to: USDC_OSMO, amount: 1_000_000n, slippagePct: 1, feeBips: 10 };
  const [route] = await p.quote(req);
  assert.equal(route.amountOut, 500_000n);
  assert.equal(route.ourFee.amount, 1000n);
  const rows = [];
  const { outcome } = await run(p.execute(route, req, { cosmos: async () => signer, record: r => rows.push(r) }));
  assert.equal(outcome.kind, "success", outcome.text);
  assert.equal(quoted, 2, "priced again at signing");
  assert.deepEqual(sentMessages.map(m => m.typeUrl), ["/osmosis.poolmanager.v1beta1.MsgSwapExactAmountIn", "/cosmos.bank.v1beta1.MsgSend"]);
  assert.ok(Buffer.from(sentMessages[0].value).includes(Buffer.from("475200")), "floor = the fresh quote (480000) less 1%");
  assert.equal(rows[0].received, 481_000n, "what arrived is read from the wallet");
  assert.match(outcome.text, /0\.481/);
});

// ── the engine ────────────────────────────────────────────────────────────────────────

const fakeProvider = (id, out, over = {}) => ({ id, label: id, supports: () => true, quote: async () => [{ provider: id, via: [id], amountOut: out, steps: [{ label: `via ${id}` }], etaSeconds: 5, needs: [{ kind: "evm-wallet" }], raw: {} }],
  async *execute(_r, _q, ctx) { yield { step: 0, status: "Working…" }; over.ran?.(ctx); return { kind: "success", text: "Done.", links: [] }; }, ...over });
const engineDeps = (providers, extra = {}) => ({ providers, listSenders: async () => ({ evm: [{ id: "w1", name: "Test wallet", address: OWNER, kind: "key", chains: ["base", "ethereum"] }], cosmos: [] }),
  evmSender: async () => fakeSender(), balanceOf: async () => 10n ** 30n, pendingStore: { load: () => null, save: () => {}, clear: () => {} }, ...extra });
const settle = async (id, deps) => { for (let i = 0; i < 200; i++) { const j = engine.getJob(id, deps); if (j.status === "done") return j; await new Promise(r => setTimeout(r, 5)); } throw new Error("job did not finish"); };

test("engine: routes are ranked by what is received, and a backend that fails does not block the rest", async () => {
  engine._reset();
  const deps = engineDeps([fakeProvider("a", 100n), fakeProvider("b", 300n), { ...fakeProvider("c", 0n), quote: async () => { throw new Error("no liquidity"); } }]);
  const q = await engine.quote({ from: USDC_BASE.id, to: WETH_BASE.id, amount: "1", wallet: "w1" }, deps);
  assert.deepEqual(q.routes.map(r => r.provider), ["b", "a"]);
  assert.deepEqual(q.errors, [{ provider: "c", message: "no liquidity" }]);
  assert.ok(q.routes.every(r => !("raw" in r)), "the provider's own payload never goes to the page");
});

test("engine: a swap needs the owner's confirmation, a live quote, and is spent once", async () => {
  engine._reset();
  let ran = 0;
  const deps = engineDeps([fakeProvider("a", 100n, { ran: () => ran++ })]);
  const q = await engine.quote({ from: USDC_BASE.id, to: WETH_BASE.id, amount: "1", wallet: "w1" }, deps);
  await assert.rejects(engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1" }, deps), /Not confirmed/);
  await assert.rejects(engine.start({ quote_id: "nope", index: 0, wallet: "w1", confirm: "SWAP" }, deps), /five minutes/);
  await assert.rejects(engine.start({ quote_id: q.quote_id, index: 3, wallet: "w1", confirm: "SWAP" }, deps), /not in the quote/);
  await assert.rejects(engine.start({ quote_id: q.quote_id, index: 0, wallet: "other", confirm: "SWAP" }, deps), /Choose a wallet/);
  const job = await engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", confirm: "SWAP" }, deps);
  const done = await settle(job.id, deps);
  assert.equal(done.outcome.kind, "success");
  assert.equal(ran, 1);
  await assert.rejects(engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", confirm: "SWAP" }, deps), /five minutes/);
});

test("engine: only SwapKit and THORChain pay an address other than the wallet that sends", async () => {
  engine._reset();
  const elsewhere = "0x3333333333333333333333333333333333333333";
  let dest = null;
  const deps = engineDeps([fakeProvider("uniswap", 100n)]);
  const q = await engine.quote({ from: USDC_BASE.id, to: WETH_BASE.id, amount: "1", wallet: "w1" }, deps);
  await assert.rejects(engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", destination: elsewhere, confirm: "SWAP" }, deps), /pays the wallet that sends/);
  await assert.rejects(engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", destination: "not-an-address", confirm: "SWAP" }, deps), /not a Base address/);
  const sk = engineDeps([fakeProvider("swapkit", 100n, { paysElsewhere: true, ran: ctx => { dest = ctx.destinationAddress; } })]);
  const q2 = await engine.quote({ from: USDC_BASE.id, to: WETH_BASE.id, amount: "1", wallet: "w1" }, sk);
  await settle((await engine.start({ quote_id: q2.quote_id, index: 0, wallet: "w1", destination: elsewhere, confirm: "SWAP" }, sk)).id, sk);
  assert.equal(dest, elsewhere);
});

test("engine: a swap that loses 30% or more to fees needs the owner's tick; the share is shown from the quote", async () => {
  engine._reset();
  const heavy = { ...fakeProvider("a", 100n), quote: async () => [{ provider: "a", via: ["a"], amountOut: 100n, steps: [{ label: "x" }], etaSeconds: 5, needs: [{ kind: "evm-wallet" }], raw: {}, feePct: 48.26, payoutFee: { amount: 2100n, asset: BTC } }] };
  const deps = engineDeps([heavy]);
  const q = await engine.quote({ from: USDC_BASE.id, to: WETH_BASE.id, amount: "1", wallet: "w1" }, deps);
  assert.equal(q.routes[0].fee_pct, 48.3);
  assert.match(q.routes[0].payout_fee, /0\.000021 BTC/);
  await assert.rejects(engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", confirm: "SWAP" }, deps), /Fees take about 48%/);
  const job = await settle((await engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", fee_ok: true, confirm: "SWAP" }, deps)).id, deps);
  assert.equal(job.outcome.kind, "success");
});

// ── THORChain direct ──────────────────────────────────────────────────────────────────

const VAULT = "cosmos1" + "q".repeat(38), ME_ATOM = "cosmos1" + "z".repeat(38), BTC_DEST = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const thorAnswer = (over = {}) => ({ expectedAmountOut: "5000", affiliateFee: "10", slippageBps: 20, etaSeconds: 600, totalFees: "5000", outboundFee: "2100", minAmountIn: "1000", ...over });

test("THORChain: ATOM and Bitcoin are the sources; amounts go in 1e8 units; the fee share comes from the fees, not a reported figure", async () => {
  let asked = null;
  const p = makeThorchainProvider({ apis: { thorQuote: async ask => { asked = ask; return thorAnswer(); } } });
  assert.equal(p.supports(ATOM, BTC), true);
  assert.equal(p.supports(BTC, ATOM), true);           // paid by a Bitcoin wallet in the app, with the memo
  assert.equal(p.supports(ETH_MAIN, BTC), false);      // EVM sources need THORChain's router
  assert.equal(p.supports(ATOM, OSMO), false);
  const [r] = await p.quote({ from: ATOM, to: BTC, amount: 2_000_000n, slippagePct: 1, feeBips: 10 });
  assert.deepEqual([asked.fromAsset, asked.toAsset, asked.amount, asked.feeBips, "destination" in asked], ["GAIA.ATOM", "BTC.BTC", "200000000", 10, false]);
  assert.equal(r.amountOut, 5000n);
  assert.equal(r.feePct, 50);
  assert.equal(r.payoutFee.amount, 2100n);
  assert.equal(toThor(1n, 18), 0n);
  assert.equal(fromThor(toThor(1_234_567n, 6), 6), 1_234_567n);
  await assert.rejects(makeThorchainProvider({ apis: { thorQuote: async () => thorAnswer({ minAmountIn: "999999999" }) } }).quote({ from: ATOM, to: BTC, amount: 2_000_000n, slippagePct: 1, feeBips: 10 }), /no less than/);
});

test("THORChain: the payment is one send of the amount to an active vault with THORChain's memo, checked first", async () => {
  const memo = `=:b:${BTC_DEST}:4900/1/0:WRK:10`;
  const run = async (answer, extra = {}) => {
    const sent = [];
    const p = makeThorchainProvider({
      apis: { thorQuote: async ask => (ask.destination ? { ...thorAnswer(), inboundAddress: VAULT, memo, expiry: Math.floor(Date.now() / 1000) + 900, ...answer } : thorAnswer()), thorTrack: async () => ({ status: "completed", observed: true }) },
      isActiveVault: async (address, code) => { assert.equal(code, "GAIA"); return address === VAULT; },
      cosmosTx: { estimate: async (_s, messages, o) => ({ messages, memo: o.memo }), signAndSend: async (_s, est) => { sent.push(est); return { hash: "ABC", confirmed: true, ok: true }; } },
      sleep: async () => {}, ...extra,
    });
    const req = { from: ATOM, to: BTC, amount: 2_000_000n, slippagePct: 1, feeBips: 10 };
    const [route] = await p.quote(req);
    const rows = [], g = p.execute(route, req, { destinationAddress: BTC_DEST, slippagePct: 1, cosmos: async () => ({ address: ME_ATOM, name: "Keplr" }), record: r => rows.push(r), savePending: () => {}, clearPending: () => {} });
    let step; do { step = await g.next(); } while (!step.done);
    return { outcome: step.value, sent, rows };
  };
  const good = await run({});
  assert.equal(good.outcome.kind, "success");
  assert.equal(good.sent.length, 1);
  assert.equal(good.sent[0].memo, memo);
  const msg = MsgSend.decode(good.sent[0].messages[0].value);
  assert.deepEqual([msg.fromAddress, msg.toAddress, msg.amount.length, msg.amount[0].denom, msg.amount[0].amount], [ME_ATOM, VAULT, 1, "uatom", "2000000"]);
  assert.match(good.outcome.links.map(l => l.href).join(" "), /thorchain\.net\/tx\/ABC/);
  assert.equal(good.rows.length, 1);

  for (const [bad, why] of [
    [{ inboundAddress: "cosmos1" + "x".repeat(38) }, /not one of THORChain's active vaults/],
    [{ inboundAddress: ME_ATOM }, /do not match/],
    [{ inboundAddress: BTC_DEST }, /do not match/],
    [{ memo: "=:b:bc1qsomeoneelse:1" }, /do not match/],
    [{ memo: `+:b:${BTC_DEST}` }, /do not match/],
    [{ expiry: Math.floor(Date.now() / 1000) + 30 }, /about to change/],
    [{ expectedAmountOut: "4000" }, /price moved/],
  ]) {
    const r = await run(bad);
    assert.equal(r.outcome.kind, "error");
    assert.match(r.outcome.text, why);
    assert.equal(r.sent.length, 0, "nothing may be signed");
  }
  const blind = await run({}, { isActiveVault: async () => { throw new Error("HTTP 503"); } });
  assert.match(blind.outcome.text, /could not be checked/);
  assert.equal(blind.sent.length, 0);
  const refunded = await run({}, { apis: { thorQuote: async ask => (ask.destination ? { ...thorAnswer(), inboundAddress: VAULT, memo, expiry: Math.floor(Date.now() / 1000) + 900 } : thorAnswer()), thorTrack: async () => ({ status: "refunded", observed: true }) } });
  assert.match(refunded.outcome.text, /refunded/);
});

test("engine: more than the wallet holds is refused before anything is signed; dry-run signs nothing", async () => {
  engine._reset();
  const deps = engineDeps([fakeProvider("a", 100n)], { balanceOf: async () => 5n });
  const q = await engine.quote({ from: USDC_BASE.id, to: WETH_BASE.id, amount: "1", wallet: "w1" }, deps);
  await assert.rejects(engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", confirm: "SWAP" }, deps), /less than this swap needs/);
  process.env.TRADER_DRY_RUN = "1";
  try { await assert.rejects(engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", confirm: "SWAP" }, deps), /dry-run/); }
  finally { delete process.env.TRADER_DRY_RUN; }
});

test("engine: a history row is written from what a provider reports, priced only against a dollar token", async () => {
  engine._reset();
  const rows = [];
  const deps = engineDeps([fakeProvider("a", 100n, { ran: ctx => ctx.record({ kind: "swap", chain: "base", hash: "0xabc", spent: 2_000_000n, spentToken: USDC_BASE, received: 10n ** 15n, receivedToken: WETH_BASE, arrived: true, wallet: "Test wallet", via: "Uniswap" }) })], { db: { insertTrade: r => rows.push(r) } });
  const q = await engine.quote({ from: USDC_BASE.id, to: WETH_BASE.id, amount: "2", wallet: "w1" }, deps);
  await settle((await engine.start({ quote_id: q.quote_id, index: 0, wallet: "w1", confirm: "SWAP" }, deps)).id, deps);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "SWAP");
  assert.equal(rows[0].asset, "WETH");
  assert.equal(rows[0].size, 0.001);
  assert.equal(rows[0].price, 2000);
  assert.equal(rows[0].result.hash, "0xabc");
});

// ── signing with a vault ──────────────────────────────────────────────────────────────

test("a vault signs a raw transaction: run read-only first, sent to the contract asked for, found by the vault's own transaction number", async () => {
  const me = getAddress(OWNER), order = [];
  let nonce = 7, broadcasts = 0;
  const client = {
    call: async c => { order.push("dry-run"); assert.equal(c.to, ROUTER); },
    getBlockNumber: async () => 100n,
    getTransactionCount: async () => nonce,
    getBlock: async ({ blockNumber }) => ({ transactions: blockNumber === 100n ? [{ from: me, nonce: 7, hash: "0xfeed" }, { from: ROUTER, nonce: 7, hash: "0xother" }] : [] }),
    waitForTransactionReceipt: async ({ hash }) => ({ status: "success", transactionHash: hash }),
  };
  const vault = {
    address: async () => me,
    prepareRawEvmTx: async ({ tx, senderAddress }) => { order.push("prepare"); assert.equal(senderAddress, me); return { toAddress: tx.to, toAmount: String(tx.value), data: tx.data }; },
    extractMessageHashes: async () => ["ab".repeat(32)],
    sign: async () => { order.push("sign"); return { signature: "sig" }; },
    broadcastTx: async () => { broadcasts++; nonce = 8; return "0xfeed"; },
  };
  const sdk = { Vultisig: class { async initialize() {} isVaultEncrypted() { return false; } async importVault() { return vault; } }, MemoryStorage: class {}, Chain: { Base: "Base" } };
  const deps = { client, sdk, readFile: () => "share", account: { toCheckedEvmSignature: async () => "0xsig" }, pollMs: 1 };
  const runFast = senders.rawVaultRun("base", { to: ROUTER, data: "0x1234", value: 0n, label: "Swap" }, deps);
  const r = await runFast({ vultPath: "x", address: OWNER, kind: "fast_vault", setStage: () => {} });
  assert.deepEqual(order, ["dry-run", "prepare", "sign"]);
  assert.deepEqual({ seen: r.seen, hash: r.hash }, { seen: true, hash: "0xfeed" });
  assert.equal(broadcasts, 1, "a Fast Vault's transaction is sent by this app, once");

  // A Secure Vault: the other device sends. This app does not broadcast when the transaction shows up by itself.
  nonce = 7; broadcasts = 0;
  let polls = 0;
  const phone = { ...client, getTransactionCount: async () => (++polls > 2 ? 8 : 7) };
  const r2 = await senders.rawVaultRun("base", { to: ROUTER, data: "0x1234", value: 0n, label: "Swap" }, { ...deps, client: phone })({ vultPath: "x", address: OWNER, kind: "secure_vault", setStage: () => {} });
  assert.equal(r2.seen, true);
  assert.equal(broadcasts, 0);

  // The share on disk belongs to someone else: nothing is signed.
  order.length = 0;
  await assert.rejects(runFast({ vultPath: "x", address: ROUTER, kind: "fast_vault" }), /belongs to/);
  assert.deepEqual(order, []);
  // A prepared transaction that goes somewhere else: nothing is signed.
  const wrong = { ...vault, prepareRawEvmTx: async () => ({ toAddress: OWNER, toAmount: "0" }) };
  const sdk2 = { ...sdk, Vultisig: class { async initialize() {} isVaultEncrypted() { return false; } async importVault() { return wrong; } } };
  order.length = 0;
  await assert.rejects(senders.rawVaultRun("base", { to: ROUTER, data: "0x1234", value: 0n, label: "Swap" }, { ...deps, sdk: sdk2 })({ vultPath: "x", address: OWNER, kind: "fast_vault" }), /not the one that was asked for/);
  assert.ok(!order.includes("sign"));
});

test("nothing in swap/ sends funds anywhere but through a provider's checked transaction, and the page keeps no backend logic", () => {
  const page = readFileSync(new URL("../swap-page.mjs", import.meta.url), "utf8");
  for (const word of ["trade-api.gateway", "api.swapkit.dev", "sqs.osmosis", "privateKey"]) assert.ok(!page.includes(word), `swap-page.mjs mentions ${word}`);
  const eng = readFileSync(new URL("../swap/engine.mjs", import.meta.url), "utf8");
  assert.ok(!/setInterval\(/.test(eng), "the engine runs nothing on a timer");
});

// ── SwapKit through the owner's site ──────────────────────────────────────────────────

test("SwapKit calls go to the toknwrks site with no key; a key set here goes straight to SwapKit instead", async () => {
  const apis = await import("../swap/apis.mjs");
  const calls = [];
  const fetcher = async (url, init) => { calls.push({ url: String(url), init }); return { ok: true, status: 200, json: async () => (String(url).includes("/tokens") ? { tokens: [{ identifier: "BASE.VVV-0xacfE6019Ed1A7Dc6f7B508C02d1b04ec88cC21bf", ticker: "VVV", decimals: 18 }] } : String(url).endsWith("/track") ? { status: "completed" } : String(url).endsWith("/swap") ? { txType: "EVM", tx: { to: ROUTER }, expectedBuyAmount: "1", depositChannelId: "c1" } : { routes: [{ routeId: "r" }], declined: [], providerErrors: [] }) }; };
  const ask = { sellAsset: "ETH.ETH", buyAsset: "BTC.BTC", sellAmount: "0.05", slippagePct: 1, feeBips: 10 };

  const viaSite = await apis.swapkitQuote(ask, { fetcher, env: {} });
  assert.equal(calls[0].url, "https://www.toknwrks.com/api/swap/swapkit/quote");
  assert.deepEqual(JSON.parse(calls[0].init.body), { sellAsset: "ETH.ETH", buyAsset: "BTC.BTC", sellAmount: "0.05", slippage: 1, affiliateFee: 10 });
  assert.ok(!("x-api-key" in calls[0].init.headers), "no key leaves this app");
  assert.equal(calls[0].init.redirect, "error", "a redirect is never followed with a swap request");
  assert.equal(viaSite.routes[0].routeId, "r");
  const built = await apis.swapkitSwap({ routeId: "r", sourceAddress: OWNER, destinationAddress: OWNER }, { fetcher, env: {} });
  assert.equal(calls[1].url, "https://www.toknwrks.com/api/swap/swapkit/swap");
  assert.equal(built.depositChannelId, "c1");
  await apis.swapkitTrack({ depositChannelId: "c1" }, { fetcher, env: {} });
  assert.equal(calls[2].url, "https://www.toknwrks.com/api/swap/swapkit/track");
  assert.deepEqual((await apis.siteTokens("base", "vvv", { fetcher, env: {} })).map(t => t.ticker), ["VVV"]);
  assert.equal(calls[3].url, "https://www.toknwrks.com/api/swap/tokens?chain=base&q=vvv");

  calls.length = 0;
  await apis.swapkitQuote(ask, { fetcher, env: { SWAPKIT_API_KEY: "own-key" } });
  assert.equal(calls[0].url, "https://api.swapkit.dev/v3/quote");
  assert.equal(calls[0].init.headers["x-api-key"], "own-key");
  await apis.swapkitQuote(ask, { fetcher, env: { SWAP_SERVICE_URL: "http://localhost:3000/" } });
  assert.equal(calls[1].url, "http://localhost:3000/api/swap/swapkit/quote");

  // Uniswap's Trading API the same way: the site holds the key and says who is paid the fee.
  const uni = [];
  const uniFetch = async (url, init) => { uni.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers }); return { ok: true, status: 200, json: async () => (String(url).endsWith("/quote") ? { routing: "CLASSIC", quote: { output: { amount: "1000" } }, permitData: null, amountOut: "999", feeAmount: "1" } : String(url).endsWith("/approval") ? { approval: null, cancel: null } : { swap: { to: ROUTER, from: OWNER, data: "0x12", value: "0", chainId: 8453 } }) }; };
  const q = await apis.uniswapQuote({ tokenIn: USDC_BASE.evm.address, tokenOut: assets.NATIVE_TOKEN, tokenInChainId: 8453, tokenOutChainId: 8453, amount: 20_000_000n, swapper: OWNER, slippagePct: 1, feeBips: 10 }, { fetcher: uniFetch, env: {} });
  assert.equal(uni[0].url, "https://agentsignal.app/api/uniswap/trade/quote");
  assert.deepEqual(uni[0].body, { tokenIn: USDC_BASE.evm.address, tokenOut: assets.NATIVE_TOKEN, tokenInChainId: 8453, tokenOutChainId: 8453, amount: "20000000", swapper: OWNER, slippage: 1, feeBips: 10 });
  assert.ok(!("x-api-key" in uni[0].headers) && !("integratorFees" in uni[0].body), "no key, and the fee's recipient is the site's to set");
  assert.deepEqual([q.amountOut, q.feeAmount], [999n, 1n]);
  await apis.uniswapApproval({ walletAddress: OWNER, token: USDC_BASE.evm.address, amount: 5n, chainId: 8453, tokenOut: assets.NATIVE_TOKEN, tokenOutChainId: 8453 }, { fetcher: uniFetch, env: {} });
  assert.equal(uni[1].url, "https://agentsignal.app/api/uniswap/trade/approval");
  const tx = await apis.uniswapSwapTx({ quote: q.quote }, { fetcher: uniFetch, env: {} });
  assert.equal(uni[2].url, "https://agentsignal.app/api/uniswap/trade/swap");
  assert.deepEqual(uni[2].body, { quote: q.quote });
  assert.equal(tx.to, ROUTER);
  // The toknwrks site is not asked for a Uniswap route, even when agentsignal.app is down
  uni.length = 0;
  const gone = async url => { uni.push({ url: String(url) }); return { ok: false, status: 404, json: async () => null }; };
  await assert.rejects(apis.uniswapQuote({ tokenIn: USDC_BASE.evm.address, tokenOut: assets.NATIVE_TOKEN, tokenInChainId: 8453, tokenOutChainId: 8453, amount: 1n, slippagePct: 1, feeBips: 25 }, { fetcher: gone, env: {} }), /responded 404/);
  assert.deepEqual(uni.map(u => u.url), ["https://agentsignal.app/api/uniswap/trade/quote"]);
  const limited = async () => ({ ok: false, status: 429, json: async () => ({ error: "Too many swap requests. Wait a minute and try again." }) });
  await assert.rejects(apis.uniswapQuote({ tokenIn: USDC_BASE.evm.address, tokenOut: assets.NATIVE_TOKEN, tokenInChainId: 8453, tokenOutChainId: 8453, amount: 1n, slippagePct: 1, feeBips: 25 }, { fetcher: limited, env: {} }), /Too many swap requests/);
  assert.equal(apis.uniswapService({ AGENT_SIGNAL_URL: "http://localhost:3001/" }), "http://localhost:3001");
  uni.length = 0;
  await apis.uniswapQuote({ tokenIn: USDC_BASE.evm.address, tokenOut: assets.NATIVE_TOKEN, tokenInChainId: 8453, tokenOutChainId: 8453, amount: 1n, slippagePct: 1, feeBips: 10 }, { fetcher: uniFetch, env: { UNISWAP_API_KEY: "own" } });
  assert.match(uni[0].url, /^https:\/\/trade-api\.gateway\.uniswap\.org\/v1\/quote$/);
  assert.equal(uni[0].headers["x-api-key"], "own");

  const down = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
  await assert.rejects(apis.swapkitQuote(ask, { fetcher: down, env: {} }), /swap service \(www\.toknwrks\.com\) could not be reached/);
  const refused = async () => ({ ok: false, status: 451, json: async () => ({ error: "Not available in your region" }) });
  await assert.rejects(apis.swapkitQuote(ask, { fetcher: refused, env: {} }), /Not available in your region/);
});

test("token search asks the site, and a token the owner added by hand there is not offered to SwapKit", async () => {
  const { searchTokens } = await import("../swap/tokens.mjs");
  const siteTokens = async (chain, q) => { assert.equal(chain, "base"); assert.equal(q, "x"); return [
    { identifier: "BASE.XYZ-0x4444444444444444444444444444444444444444", ticker: "XYZ", decimals: 18 },
    { identifier: "BASE.HANDX-0x5555555555555555555555555555555555555555", ticker: "HANDX", decimals: 6, unlisted: true },
    { identifier: "XRP.XRP", ticker: "XRP", decimals: 6 } ]; };
  const { tokens, note } = await searchTokens("base", "x", { siteTokens, env: {} });
  assert.equal(note, null);
  assert.deepEqual(tokens.map(t => [t.symbol, t.swapkit ?? null]), [["XYZ", "BASE.XYZ-0x4444444444444444444444444444444444444444"], ["HANDX", null]]);
  const failed = await searchTokens("base", "usdc", { siteTokens: async () => { throw new Error("down"); }, env: {} });
  assert.ok(failed.tokens.some(t => t.symbol === "USDC"), "the short list still answers");
  assert.match(failed.note, /could not be read/);
});

test("engine: SwapKit is the fallback: left out, with its messages, when THORChain quotes the pair", async () => {
  const route = (provider, out, needs = []) => ({ provider, via: [provider], amountOut: out, steps: [{ label: "x" }], needs });
  const P = (id, quote) => ({ id, label: id === "swapkit" ? "SwapKit" : "THORChain", supports: () => true, quote });
  const ask = (providers, list = { evm: [], cosmos: [], bitcoin: [] }) => engine.quote({ from: ATOM.id, to: BTC.id, amount: "2" }, { providers, listSenders: async () => list });
  const both = await ask([P("swapkit", async () => [route("swapkit", 9000n)]), P("thorchain", async () => [route("thorchain", 5000n)])]);
  assert.deepEqual(both.routes.map(r => r.provider), ["thorchain"]);
  const capped = await ask([P("swapkit", async () => { throw new Error("over the $1,000 limit"); }), P("thorchain", async () => [route("thorchain", 5000n)])]);
  assert.deepEqual([capped.routes.length, capped.errors.length], [1, 0]);
  const halted = await ask([P("swapkit", async () => [route("swapkit", 9000n)]), P("thorchain", async () => { throw new Error("THORChain has paused BTC trading"); })]);
  assert.deepEqual([halted.routes.map(r => r.provider), halted.errors.length], [["swapkit"], 0]);
  const neither = await ask([P("swapkit", async () => { throw new Error("cap"); }), P("thorchain", async () => { throw new Error("halted"); })]);
  assert.equal(neither.errors.length, 2);
  // From Bitcoin with no Bitcoin wallet in the app, only SwapKit's deposit route can be paid
  const btcRoute = () => [route("thorchain", 5000n, [{ kind: "bitcoin-wallet" }])];
  const noWallet = await ask([P("swapkit", async () => [route("swapkit", 4000n)]), P("thorchain", async () => btcRoute())]);
  assert.deepEqual(noWallet.routes.map(r => r.provider), ["swapkit"]);
  const withWallet = await ask([P("swapkit", async () => [route("swapkit", 4000n)]), P("thorchain", async () => btcRoute())], { evm: [], cosmos: [], bitcoin: [{ id: "b" }] });
  assert.deepEqual(withWallet.routes.map(r => r.provider), ["thorchain"]);
});
