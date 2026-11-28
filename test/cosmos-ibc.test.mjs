import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { TxRaw, TxBody, AuthInfo, SignDoc } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { MsgTransfer } from "cosmjs-types/ibc/applications/transfer/v1/tx";

const ibc = await import("../cosmos/ibc.mjs");
const tx = await import("../cosmos/tx.mjs");
const { vaultCosmosSigner, toFixedSignature } = await import("../cosmos/vault-signer.mjs");
const { cosmosAddressOfKey } = await import("../cosmos/keys.mjs");
const { cosmosAddressFor } = await import("../cosmos/address.mjs");
const { COSMOS_CHAINS } = await import("../cosmos/chains.mjs");
const chainOf = k => COSMOS_CHAINS.find(c => c.key === k);

// A throwaway key made for this test. It controls nothing.
const KEY = Uint8Array.from(Buffer.from("09".repeat(32), "hex"));
const ADDRESS = await cosmosAddressOfKey(KEY);
const OSMO = cosmosAddressFor(ADDRESS, "osmo");
const PUB = Secp256k1.compressPubkey((await Secp256k1.makeKeypair(KEY)).pubkey);
const keySigner = key => ({
  address: key === "osmosis" ? OSMO : ADDRESS, pubkey: PUB, chain: chainOf(key), name: "Test wallet", signs_with: "key",
  sign: async doc => (await Secp256k1.createSignature(sha256(doc), KEY)).toFixedLength().slice(0, 64),
});

test("amounts are exact", () => {
  assert.equal(ibc.toUnits("1.5", 6), 1500000n);
  assert.equal(ibc.toUnits("0.000001", 6), 1n);
  assert.equal(ibc.toUnits("1,234.5", 6), 1234500000n);
  assert.equal(ibc.toUnits("123456789012.123456", 6), 123456789012123456n);
  assert.throws(() => ibc.toUnits("0.0000001", 6), /6 decimal places/);
  assert.throws(() => ibc.toUnits("-1", 6), /number/);
  assert.throws(() => ibc.toUnits("1e3", 6), /number/);
});

test("routes: to Osmosis or back from it, same account, and nothing else", () => {
  const out = ibc.routeFor("cosmos", "osmosis");
  assert.deepEqual([out.denom, out.arrivesAs, out.symbol], ["uatom", chainOf("cosmos").ibcOnOsmosis, "ATOM"]);
  const back = ibc.routeFor("osmosis", "akash");
  assert.deepEqual([back.denom, back.arrivesAs, back.symbol], [chainOf("akash").ibcOnOsmosis, "uakt", "AKT"]);
  assert.throws(() => ibc.routeFor("cosmos", "akash"), /to Osmosis or back/);
  assert.throws(() => ibc.routeFor("injective", "osmosis"), /derives its accounts differently/);
  assert.throws(() => ibc.routeFor("cosmos", "cosmos"), /different chains/);
});

// A stand-in for the registry, the two chains and Osmosis' prices. Numbers are made up.
function world(over = {}) {
  const o = { channelState: "STATE_OPEN", counterparty: "channel-0", clientChain: "osmosis-1", tracePath: "transfer/channel-0", traceBase: "uatom",
    hubAtom: "5000000", osmoAtom: "0", osmoOsmo: "1000000", arrives: true, preferred: true, ...over };
  const sent = [];
  let osmoAtom = BigInt(o.osmoAtom);
  const HUB_IBC = chainOf("cosmos").ibcOnOsmosis;
  const fetcher = async (url, init) => {
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    const body = init?.body ? JSON.parse(init.body) : null;
    const hub = url.includes("cosmos-rest"), osmo = url.includes("osmosis-rest");
    if (url.includes("_IBC/cosmoshub-osmosis.json")) return ok({
      chain_1: { chain_name: "cosmoshub", chain_id: "cosmoshub-4" }, chain_2: { chain_name: "osmosis", chain_id: "osmosis-1" },
      channels: [{ chain_1: { channel_id: "channel-141", port_id: "transfer" }, chain_2: { channel_id: "channel-0", port_id: "transfer" }, tags: o.preferred ? { preferred: true } : {} },
                 { chain_1: { channel_id: "channel-999", port_id: "transfer" }, chain_2: { channel_id: "channel-888", port_id: "transfer" } }] });
    if (url.includes("chain-registry") && url.endsWith("chain.json")) return ok(url.includes("/osmosis/")
      ? { chain_id: "osmosis-1", fees: { fee_tokens: [{ denom: "uosmo", average_gas_price: 0.1 }] } }
      : { chain_id: "cosmoshub-4", fees: { fee_tokens: [{ denom: "uatom", average_gas_price: 0.025 }] } });
    if (url.includes("sqs.osmosis.zone")) return ok({ [HUB_IBC]: { usdc: "5.0" }, uosmo: { usdc: "0.5" } });
    if (url.endsWith("/client_state")) return ok({ identified_client_state: { client_state: { chain_id: hub ? o.clientChain : "cosmoshub-4" } } });
    if (url.includes("/ibc/core/channel/v1/channels/")) return ok({ channel: { state: o.channelState, counterparty: { port_id: "transfer", channel_id: hub ? o.counterparty : "channel-141" } } });
    if (url.includes("/denom_traces/")) return ok({ denom_trace: { path: o.tracePath, base_denom: o.traceBase } });
    if (url.endsWith("/node_info")) return ok({ default_node_info: { network: hub ? "cosmoshub-4" : "osmosis-1" } });
    if (url.includes("/auth/v1beta1/accounts/")) return ok({ account: { account_number: "77", sequence: "3" } });
    if (url.endsWith("/simulate")) return ok({ gas_info: { gas_used: "100000" } });
    if (url.includes("/by_denom")) {
      const denom = decodeURIComponent(url.split("denom=")[1]);
      if (hub) return ok({ balance: { amount: denom === "uatom" ? o.hubAtom : "0" } });
      if (osmo) return ok({ balance: { amount: denom === HUB_IBC ? String(osmoAtom) : denom === "uosmo" ? o.osmoOsmo : "0" } });
    }
    if (url.endsWith("/cosmos/tx/v1beta1/txs") && body) {
      sent.push({ url, body });
      const moved = BigInt(MsgTransfer.decode(TxBody.decode(TxRaw.decode(Buffer.from(body.tx_bytes, "base64")).bodyBytes).messages[0].value).token.amount);
      if (o.arrives && hub) osmoAtom += moved;
      return ok({ tx_response: { txhash: "IBC1", code: 0 } });
    }
    if (url.includes("/cosmos/tx/v1beta1/txs/IBC1")) return ok({ tx_response: { txhash: "IBC1", code: 0, height: "5", gas_used: "90000" } });
    throw new Error("unexpected request " + url);
  };
  return { fetcher, sent };
}
const fast = { sleep: async () => {}, arriveMs: 40, send: (s, est, o) => tx.signAndSend(s, est, { ...o, sleep: async () => {}, waitMs: 30 }) };
const NOW = Date.UTC(2026, 10, 28);

test("preview: same account on the other chain, the verified channel, the fee; nothing is sent", async () => {
  const w = world();
  const p = await ibc.previewTransfer(keySigner("cosmos"), { to: "osmosis", amount: "1.5" }, { fetcher: w.fetcher, now: NOW });
  assert.deepEqual([p.symbol, p.amount, p.value_usd, p.from, p.to, p.channel, p.sender, p.receiver, p.fee, p.fee_symbol],
    ["ATOM", 1.5, 7.5, "Cosmos Hub", "Osmosis", "channel-141", ADDRESS, OSMO, 0.0035, "ATOM"]);
  assert.equal(w.sent.length, 0);
});

test("Max leaves exactly the fee behind; more than that is refused", async () => {
  const w = world();
  const p = await ibc.previewTransfer(keySigner("cosmos"), { to: "osmosis", amount: "max" }, { fetcher: w.fetcher, now: NOW });
  assert.equal(p.amount, 4.9965);                                   // 5 ATOM less the 0.0035 fee
  assert.match(p.notes[0], /leaves no ATOM on Cosmos Hub/);
  assert.deepEqual((await ibc.previewTransfer(keySigner("cosmos"), { to: "osmosis", amount: "1" }, { fetcher: w.fetcher, now: NOW })).notes, []);
  await assert.rejects(ibc.previewTransfer(keySigner("cosmos"), { to: "osmosis", amount: "5" }, { fetcher: w.fetcher, now: NOW }), /at most 4.9965 ATOM/);
  await assert.rejects(ibc.previewTransfer(keySigner("cosmos"), { to: "osmosis", amount: "6" }, { fetcher: w.fetcher, now: NOW }), /Only 5 ATOM/);
});

test("the transfer that is sent: this channel, this amount, to the same account, with a timeout, signed by this account", async () => {
  const w = world();
  const s = keySigner("cosmos");
  const out = await ibc.transfer(s, { to: "osmosis", amount: "1.5" }, { fetcher: w.fetcher, now: NOW, ...fast });
  assert.deepEqual([out.hash, out.confirmed, out.ok, out.arrived], ["IBC1", true, true, true]);
  assert.equal(w.sent.length, 1);
  assert.ok(w.sent[0].url.startsWith(chainOf("cosmos").rest));
  const raw = TxRaw.decode(Buffer.from(w.sent[0].body.tx_bytes, "base64"));
  const body = TxBody.decode(raw.bodyBytes);
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].typeUrl, "/ibc.applications.transfer.v1.MsgTransfer");
  const m = MsgTransfer.decode(body.messages[0].value);
  assert.deepEqual([m.sourcePort, m.sourceChannel, m.token.denom, m.token.amount, m.sender, m.receiver, m.memo],
    ["transfer", "channel-141", "uatom", "1500000", ADDRESS, OSMO, ""]);
  assert.equal(m.timeoutTimestamp, BigInt(NOW + 10 * 60_000) * 1_000_000n);
  assert.equal(AuthInfo.decode(raw.authInfoBytes).fee.amount[0].amount, "3500");
  const doc = SignDoc.encode({ bodyBytes: raw.bodyBytes, authInfoBytes: raw.authInfoBytes, chainId: "cosmoshub-4", accountNumber: 77n }).finish();
  assert.equal(await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(raw.signatures[0]), sha256(doc), PUB), true);
});

test("sent but not seen at the destination is reported as not arrived", async () => {
  const out = await ibc.transfer(keySigner("cosmos"), { to: "osmosis", amount: "1" }, { fetcher: world({ arrives: false }).fetcher, now: NOW, ...fast });
  assert.deepEqual([out.ok, out.arrived], [true, false]);
});

test("the channel is refused unless the chain itself agrees with the published route", async () => {
  const go = over => ibc.previewTransfer(keySigner("cosmos"), { to: "osmosis", amount: "1" }, { fetcher: world(over).fetcher, now: NOW });
  await assert.rejects(go({ channelState: "STATE_CLOSED" }), /not open/);
  await assert.rejects(go({ counterparty: "channel-7" }), /leads somewhere other/);
  await assert.rejects(go({ clientChain: "evil-1" }), /leads to "evil-1"/);
  await assert.rejects(go({ preferred: false }), /No single preferred transfer channel/);
});

test("going home from Osmosis: the token must have come through this channel, and the fee is paid in OSMO", async () => {
  const go = over => ibc.previewTransfer(keySigner("osmosis"), { to: "cosmos", amount: "max" }, { fetcher: world({ osmoAtom: "2000000", ...over }).fetcher, now: NOW });
  const p = await go({});
  assert.deepEqual([p.amount, p.channel, p.fee_symbol, p.receiver, p.fee], [2, "channel-0", "OSMO", ADDRESS, 0.014]);   // all of it: the fee is a different token
  await assert.rejects(go({ tracePath: "transfer/channel-5" }), /does not show this token as ATOM arriving through channel-0/);
  await assert.rejects(go({ traceBase: "uevil" }), /does not show this token/);
  await assert.rejects(go({ osmoOsmo: "100" }), /paid in OSMO, and the wallet holds too little/);
});

test("what can be moved is read off the wallet's holdings", () => {
  const hub = chainOf("cosmos"), osmo = chainOf("osmosis"), regen = chainOf("regen");
  const portfolio = { chains: [
    { chainId: hub.id, holdings: [{ kind: "native", amount: 2 }, { kind: "staked", amount: 9 }] },
    { chainId: regen.id, holdings: [{ kind: "native", amount: 50 }] },
    { chainId: osmo.id, holdings: [{ kind: "native", amount: 3 }, { kind: "token", amount: 4, id: `${osmo.id}:token:${hub.ibcOnOsmosis}` }, { kind: "token", amount: 1, id: `${osmo.id}:token:ibc/UNKNOWN` }] },
  ] };
  assert.deepEqual(ibc.movable(portfolio).map(m => `${m.amount} ${m.symbol} ${m.from}>${m.to}`), ["2 ATOM cosmos>osmosis", "50 REGEN regen>osmosis", "4 ATOM osmosis>cosmos"]);
  // the vault signs on fewer chains
  assert.deepEqual(ibc.movable(portfolio, { chains: ["cosmos", "osmosis", "akash"] }).map(m => `${m.symbol} ${m.from}>${m.to}`), ["ATOM cosmos>osmosis", "ATOM osmosis>cosmos"]);
});

// ── the vault as a signer ──
function fakeVault({ key = KEY, wrongAddress = false, der = true } = {}) {
  const asked = [];
  const vault = {
    address: async chain => wrongAddress ? "cosmos1somethingelse" : cosmosAddressFor(ADDRESS, { Cosmos: "cosmos", Osmosis: "osmo", Akash: "akash" }[chain]),
    signBytes: async ({ data, chain }) => {
      asked.push({ data, chain });
      const sig = await Secp256k1.createSignature(Uint8Array.from(Buffer.from(data.slice(2), "hex")), key);
      return der ? { signature: Buffer.from(sig.toDer()).toString("hex"), format: "DER" } : { signature: "0x" + Buffer.from(sig.toFixedLength().slice(0, 64)).toString("hex") };
    },
  };
  return { load: async () => ({ vault, Chain: { Cosmos: "Cosmos", Osmosis: "Osmosis", Akash: "Akash" } }), asked };
}
const chainSaysPubkey = has => async url => ({ ok: true, status: 200, json: async () => ({ account: { account_number: "1", sequence: "0", ...(has ? { pub_key: { key: Buffer.from(PUB).toString("base64") } } : {}) } }) });

test("vault signer: the public key comes from the chain when it is there, with no signature asked for", async () => {
  const v = fakeVault();
  const s = await vaultCosmosSigner("osmosis", { load: v.load, expected: ADDRESS, fetcher: chainSaysPubkey(true) });
  assert.deepEqual([s.address, s.signs_with, Buffer.from(s.pubkey).toString("hex")], [OSMO, "vault", Buffer.from(PUB).toString("hex")]);
  assert.equal(v.asked.length, 0);
});

test("vault signer: an account that never sent anything has its key worked out from one signature that is not a transaction", async () => {
  for (const der of [true, false]) {
    const v = fakeVault({ der });
    const s = await vaultCosmosSigner("cosmos", { load: v.load, expected: ADDRESS, fetcher: chainSaysPubkey(false) });
    assert.equal(Buffer.from(s.pubkey).toString("hex"), Buffer.from(PUB).toString("hex"));
    assert.equal(v.asked.length, 1);
    const doc = new Uint8Array([1, 2, 3]);
    const sig = tx.lowS(await s.sign(doc));
    assert.equal(await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(sig), sha256(doc), PUB), true);
    assert.equal(v.asked[1].chain, "Cosmos");
  }
});

test("vault signer refuses: a chain Vultisig has no key for, an address that is not the one on record, a key that is not the vault's", async () => {
  const v = fakeVault();
  await assert.rejects(vaultCosmosSigner("regen", { load: v.load, expected: ADDRESS, fetcher: chainSaysPubkey(true) }), /cannot sign on Regen/);
  await assert.rejects(vaultCosmosSigner("cosmos", { load: fakeVault({ wrongAddress: true }).load, expected: ADDRESS, fetcher: chainSaysPubkey(true) }), /not the one on record/);
  const other = Uint8Array.from(Buffer.from("0a".repeat(32), "hex"));
  await assert.rejects(vaultCosmosSigner("cosmos", { load: fakeVault({ key: other }).load, expected: ADDRESS, fetcher: chainSaysPubkey(false) }), /public key could not be worked out/);
});

test("a vault that signs with the wrong key never gets a transaction sent", async () => {
  const w = world();
  const good = await vaultCosmosSigner("cosmos", { load: fakeVault().load, expected: ADDRESS, fetcher: chainSaysPubkey(true) });
  const other = Uint8Array.from(Buffer.from("0a".repeat(32), "hex"));
  const bad = { ...good, sign: async doc => (await Secp256k1.createSignature(sha256(doc), other)).toFixedLength().slice(0, 64) };
  await assert.rejects(ibc.transfer(bad, { to: "osmosis", amount: "1" }, { fetcher: w.fetcher, now: NOW, ...fast }), /not this account's. Nothing was sent/);
  assert.equal(w.sent.length, 0);
  const out = await ibc.transfer(good, { to: "osmosis", amount: "1" }, { fetcher: w.fetcher, now: NOW, ...fast });
  assert.deepEqual([out.ok, out.arrived, out.signs_with], [true, true, "vault"]);
});

test("signature forms the vault may return", () => {
  const r = "11".repeat(32), s = "22".repeat(32);
  assert.equal(Buffer.from(toFixedSignature({ signatures: [{ r: "0x" + r, s }] })).toString("hex"), r + s);
  assert.equal(Buffer.from(toFixedSignature({ signature: r + s + "01" })).toString("hex"), r + s);
  assert.throws(() => toFixedSignature({ signature: "abcd" }), /form the app does not know/);
});
