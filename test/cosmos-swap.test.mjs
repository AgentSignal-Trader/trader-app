import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { BinaryReader } from "cosmjs-types/binary";
import { TxRaw, TxBody, AuthInfo, SignDoc } from "cosmjs-types/cosmos/tx/v1beta1/tx";

const swap = await import("../cosmos/swap.mjs");
const tx = await import("../cosmos/tx.mjs");
const { cosmosAddressOfKey } = await import("../cosmos/keys.mjs");
const { cosmosAddressFor } = await import("../cosmos/address.mjs");
const { COSMOS_CHAINS, OSMOSIS } = await import("../cosmos/chains.mjs");

// A throwaway key made for this test. It controls nothing.
const KEY = Uint8Array.from(Buffer.from("0b".repeat(32), "hex"));
const OSMO = cosmosAddressFor(await cosmosAddressOfKey(KEY), "osmo");
const PUB = Secp256k1.compressPubkey((await Secp256k1.makeKeypair(KEY)).pubkey);
const signer = (chain = OSMOSIS) => ({
  address: OSMO, pubkey: PUB, chain, name: "Test wallet", signs_with: "key",
  sign: async doc => (await Secp256k1.createSignature(sha256(doc), KEY)).toFixedLength().slice(0, 64),
});
const ATOM = COSMOS_CHAINS.find(c => c.key === "cosmos").ibcOnOsmosis;

// Read the swap message back, field by field, the way the chain would
function readSwap(bytes) {
  const r = new BinaryReader(bytes), out = { routes: [] };
  while (r.pos < r.len) {
    const tag = r.uint32();
    if (tag === 10) out.sender = r.string();
    else if (tag === 18) { const p = new BinaryReader(r.bytes()), route = {}; while (p.pos < p.len) { const t = p.uint32(); if (t === 8) route.poolId = p.uint64(); else if (t === 18) route.tokenOutDenom = p.string(); } out.routes.push(route); }
    else if (tag === 26) { const c = new BinaryReader(r.bytes()); out.tokenIn = {}; while (c.pos < c.len) { const t = c.uint32(); if (t === 10) out.tokenIn.denom = c.string(); else if (t === 18) out.tokenIn.amount = c.string(); } }
    else if (tag === 34) out.minOut = r.string();
    else throw new Error("unexpected field " + tag);
  }
  return out;
}

test("the swap message carries the sender, the pools in order, the amount and the floor", () => {
  const m = swap.swapMessage({ sender: OSMO, pools: [{ poolId: 3505, tokenOutDenom: "mid" }, { poolId: 3497, tokenOutDenom: swap.USDC.denom }], tokenIn: { denom: ATOM, amount: 1500000n }, minOut: 1740000n });
  assert.equal(m.typeUrl, "/osmosis.poolmanager.v1beta1.MsgSwapExactAmountIn");
  assert.deepEqual(readSwap(m.value), {
    sender: OSMO, routes: [{ poolId: 3505n, tokenOutDenom: "mid" }, { poolId: 3497n, tokenOutDenom: swap.USDC.denom }],
    tokenIn: { denom: ATOM, amount: "1500000" }, minOut: "1740000",
  });
});

// Osmosis' node, its router and its asset list, stood in for. 1 ATOM = 1.2 USDC here; numbers are made up.
function osmosis(over = {}) {
  const o = { atom: "5000000", osmo: "1000000", usdc: "0", tracePath: "transfer/channel-750", traceBase: "uusdc", usdcHome: "noble-1",
    impact: "-0.002", feeToken: true, routeEnd: swap.USDC.denom, fills: true, gotRatio: 1, ...over };
  const sent = [], quoted = [];
  let usdc = BigInt(o.usdc);
  const fetcher = async (url, init) => {
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url.includes("/denom_traces/")) return ok({ denom_trace: { path: o.tracePath, base_denom: o.traceBase } });
    if (url.endsWith("/client_state")) return ok({ identified_client_state: { client_state: { chain_id: o.usdcHome } } });
    if (url.includes("assetlist.json")) return ok({ assets: [{ coinMinimalDenom: ATOM, symbol: "ATOM", decimals: 6 }, { coinMinimalDenom: "ibc/EIGHTEEN", symbol: "BIG", decimals: 18 }] });
    if (url.includes("/tokens/prices")) return ok({ [ATOM]: { u: "1.2" }, uosmo: { u: "0.03" } });
    if (url.includes("/router/quote")) {
      const m = /tokenIn=(\d+)(.+?)&/.exec(decodeURIComponent(url));
      quoted.push(m[1]);
      if (o.noRoute) return { ok: false, status: 404, json: async () => ({ message: "no routes were provided" }) };
      const out = BigInt(m[1]) * 12n / 10n;
      return ok({ amount_out: String(out), price_impact: o.impact, route: [{ pools: [{ id: 3505, token_out_denom: "mid" }, { id: 3497, token_out_denom: o.routeEnd }] }] });
    }
    if (url.includes("chain-registry")) return ok({ chain_id: "osmosis-1", fees: { fee_tokens: [{ denom: "uosmo", average_gas_price: 0.1 }] } });
    if (url.endsWith("/fee_tokens")) return ok({ fee_tokens: o.feeToken ? [{ denom: ATOM, poolID: "1" }] : [] });
    if (url.endsWith("/cur_eip_base_fee")) return ok({ base_fee: "0.03" });
    if (url.includes("/spot_price_by_denom")) return ok({ poolID: "1", spot_price: "40.0" });
    if (url.endsWith("/node_info")) return ok({ default_node_info: { network: "osmosis-1" } });
    if (url.includes("/auth/v1beta1/accounts/")) return ok({ account: { account_number: "9", sequence: "2" } });
    if (url.endsWith("/simulate")) return ok({ gas_info: { gas_used: "200000" } });
    if (url.includes("/by_denom")) {
      const denom = decodeURIComponent(url.split("denom=")[1]);
      return ok({ balance: { amount: denom === ATOM ? o.atom : denom === "uosmo" ? o.osmo : denom === swap.USDC.denom ? String(usdc) : denom === "ibc/EIGHTEEN" ? "5" : "0" } });
    }
    if (url.endsWith("/cosmos/tx/v1beta1/txs") && body) {
      sent.push(body);
      const m = readSwap(TxBody.decode(TxRaw.decode(Buffer.from(body.tx_bytes, "base64")).bodyBytes).messages[0].value);
      if (o.fills) usdc += BigInt(Math.floor(Number(m.tokenIn.amount) * 1.2 * o.gotRatio));
      return ok({ tx_response: { txhash: "SW1", code: 0 } });
    }
    if (url.includes("/cosmos/tx/v1beta1/txs/SW1")) return ok({ tx_response: o.fills ? { txhash: "SW1", code: 0, height: "8", gas_used: "180000" } : { txhash: "SW1", code: 7, raw_log: "token amount calculated is lesser than min amount", height: "8" } });
    throw new Error("unexpected request " + url);
  };
  return { fetcher, sent, quoted };
}
const send = (s, est, o) => tx.signAndSend(s, est, { ...o, sleep: async () => {}, waitMs: 30 });

test("preview: what is sold, about what comes back, the floor, the rate and the fee; nothing is sent", async () => {
  const w = osmosis();
  const p = await swap.previewSwap(signer(), { denom: ATOM, amount: "2" }, { fetcher: w.fetcher });
  assert.deepEqual([p.symbol, p.amount, p.receive, p.receive_min, p.rate, p.price_impact, p.fee, p.fee_symbol, p.pools],
    ["ATOM", 2, 2.4, 2.376, 1.2, 0.002, 0.028, "OSMO", [3505, 3497]]);          // 280000 gas × 0.1 uosmo
  assert.deepEqual(p.notes, []);
  assert.equal(w.sent.length, 0);
});

test("the swap that is sent: this route, this amount, a floor one percent under the quote, signed by this account", async () => {
  const w = osmosis();
  const s = signer();
  const out = await swap.swapToUsdc(s, { denom: ATOM, amount: "max" }, { fetcher: w.fetcher, send });
  assert.deepEqual([out.hash, out.confirmed, out.ok, out.amount, out.received], ["SW1", true, true, 5, 6]);
  const raw = TxRaw.decode(Buffer.from(w.sent[0].tx_bytes, "base64"));
  const body = TxBody.decode(raw.bodyBytes);
  assert.equal(body.messages.length, 1);
  const m = readSwap(body.messages[0].value);
  assert.deepEqual(m, { sender: OSMO, routes: [{ poolId: 3505n, tokenOutDenom: "mid" }, { poolId: 3497n, tokenOutDenom: swap.USDC.denom }], tokenIn: { denom: ATOM, amount: "5000000" }, minOut: "5940000" });
  const auth = AuthInfo.decode(raw.authInfoBytes);
  assert.deepEqual([auth.fee.amount[0].denom, auth.fee.amount[0].amount], ["uosmo", "28000"]);
  const doc = SignDoc.encode({ bodyBytes: raw.bodyBytes, authInfoBytes: raw.authInfoBytes, chainId: "osmosis-1", accountNumber: 9n }).finish();
  assert.equal(await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(raw.signatures[0]), sha256(doc), PUB), true);
});

test("no OSMO in the wallet: the fee comes out of the token being sold, and Max leaves room for it", async () => {
  const w = osmosis({ osmo: "0" });
  const p = await swap.previewSwap(signer(), { denom: ATOM, amount: "max" }, { fetcher: w.fetcher });
  // 280000 gas × (0.03 × 2 ÷ 40) = 420 units of ATOM
  assert.deepEqual([p.fee_symbol, p.fee, p.amount], ["ATOM", 0.00042, 4.99958]);
  assert.match(p.notes[0], /fee is taken from the ATOM/);
  const out = await swap.swapToUsdc(signer(), { denom: ATOM, amount: "max" }, { fetcher: w.fetcher, send });
  const raw = TxRaw.decode(Buffer.from(w.sent[0].tx_bytes, "base64"));
  assert.deepEqual([AuthInfo.decode(raw.authInfoBytes).fee.amount[0].denom, AuthInfo.decode(raw.authInfoBytes).fee.amount[0].amount], [ATOM, "420"]);
  assert.equal(readSwap(TxBody.decode(raw.bodyBytes).messages[0].value).tokenIn.amount, "4999580");
  assert.equal(out.ok, true);
  await assert.rejects(swap.previewSwap(signer(), { denom: ATOM, amount: "5" }, { fetcher: w.fetcher }), /at most 4.99958 ATOM/);
  await assert.rejects(swap.previewSwap(signer(), { denom: ATOM, amount: "1" }, { fetcher: osmosis({ osmo: "0", feeToken: false }).fetcher }), /Osmosis does not take fees in ATOM, so some OSMO is needed/);
});

test("selling OSMO itself leaves the fee behind", async () => {
  const p = await swap.previewSwap(signer(), { denom: "uosmo", amount: "max" }, { fetcher: osmosis().fetcher });
  assert.deepEqual([p.symbol, p.amount, p.fee_symbol], ["OSMO", 0.972, "OSMO"]);
});

test("refusals before anything is signed", async () => {
  const go = (over, ask = { denom: ATOM, amount: "1" }, s = signer()) => swap.previewSwap(s, ask, { fetcher: osmosis(over).fetcher });
  await assert.rejects(go({ traceBase: "uusdx" }), /does not show the USDC token as Noble USDC/);
  await assert.rejects(go({ tracePath: "transfer/channel-1/transfer/channel-2" }), /does not show the USDC token as Noble USDC/);
  await assert.rejects(go({ usdcHome: "other-1" }), /does not come from the Noble chain/);
  await assert.rejects(go({ impact: "-0.08" }), /move the price by 8.0%, above the 3% limit/);
  await assert.rejects(go({ routeEnd: "ibc/SOMETHINGELSE" }), /does not end in USDC/);
  await assert.rejects(go({ noRoute: true }), /no route from this token to USDC/);
  await assert.rejects(go({}, { denom: swap.USDC.denom, amount: "1" }), /already USDC/);
  await assert.rejects(go({}, { denom: "ibc/NOTLISTED", amount: "1" }), /not on Osmosis' list/);
  await assert.rejects(go({}, { denom: ATOM, amount: "9" }), /Only 5 ATOM/);
  await assert.rejects(go({}, { denom: ATOM, amount: "1" }, signer(COSMOS_CHAINS.find(c => c.key === "cosmos"))), /Swaps happen on Osmosis/);
});

test("a swap the chain refuses for falling under the floor is reported as refused, with nothing received", async () => {
  const w = osmosis({ fills: false });
  const out = await swap.swapToUsdc(signer(), { denom: ATOM, amount: "1" }, { fetcher: w.fetcher, send });
  assert.deepEqual([out.confirmed, out.ok, out.received], [true, false, null]);
  assert.match(out.error, /lesser than min amount/);
});

test("what was received is read from the wallet, not taken from the quote", async () => {
  const out = await swap.swapToUsdc(signer(), { denom: ATOM, amount: "1" }, { fetcher: osmosis({ gotRatio: 0.995 }).fetcher, send });
  assert.deepEqual([out.receive, out.received], [1.2, 1.194]);
});

test("swap buttons are offered for what sits on Osmosis, except USDC itself", () => {
  const portfolio = { chains: [
    { chainId: 118000, holdings: [{ kind: "native", amount: 2, symbol: "ATOM" }] },
    { chainId: OSMOSIS.id, holdings: [
      { kind: "native", amount: 3, symbol: "OSMO", usdValue: 0.09 },
      { kind: "token", amount: 4, symbol: "ATOM", usdValue: 4.8, id: `${OSMOSIS.id}:token:${ATOM}` },
      { kind: "token", amount: 10, symbol: "USDC", id: `${OSMOSIS.id}:token:${swap.USDC.denom}` },
      { kind: "staked", amount: 7, symbol: "OSMO" },
    ] },
  ] };
  assert.deepEqual(swap.swappable(portfolio).map(x => `${x.symbol}:${x.denom}`), ["OSMO:uosmo", `ATOM:${ATOM}`]);
});
