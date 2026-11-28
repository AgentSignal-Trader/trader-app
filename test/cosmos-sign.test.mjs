import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { TxRaw, TxBody, AuthInfo, SignDoc } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { MsgWithdrawDelegatorReward } from "cosmjs-types/cosmos/distribution/v1beta1/tx";

const db = await import("../db.mjs");
const secrets = await import("../secrets.mjs");
const keys = await import("../cosmos/keys.mjs");
const tx = await import("../cosmos/tx.mjs");
const actions = await import("../cosmos/actions.mjs");
const wb = await import("../wallet-book.mjs");
const { COSMOS_CHAINS } = await import("../cosmos/chains.mjs");

// A throwaway key made for this test. It controls nothing.
const KEY = "05".repeat(32);
const ADDRESS = "cosmos1n454ga9rqwkx6ax309knw5hs0z2erz7j5frdmq";
const HUB = COSMOS_CHAINS.find(c => c.key === "cosmos");

test("a pasted key: the address is shown first, bad input is refused, a phrase is recognised", async () => {
  assert.deepEqual(await keys.previewCosmosKey(" 0x" + KEY + "\n"), { address: ADDRESS, from: "key", account: null });
  await assert.rejects(keys.previewCosmosKey("abc"), /Not a private key/);
  await assert.rejects(keys.previewCosmosKey("00".repeat(32)), /Not a private key/);
  await assert.rejects(keys.previewCosmosKey(Array(12).fill("notaword").join(" ")), /Not a valid recovery phrase/);
});

test("a recovery phrase gives the same account Keplr derives, per account number, and only a key comes out", async () => {
  // The public BIP-39 test phrase. Never fund it.
  const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  const { DirectSecp256k1HdWallet } = await import("@cosmjs/proto-signing");
  const { makeCosmoshubPath } = await import("@cosmjs/amino");
  for (const n of [0, 1, 7]) {
    const lib = await DirectSecp256k1HdWallet.fromMnemonic(PHRASE, { prefix: "cosmos", hdPaths: [makeCosmoshubPath(n)] });
    const p = await keys.previewCosmosKey("  " + PHRASE.toUpperCase().replace(/ /g, "  ") + "\n", { account: n });
    assert.deepEqual(p, { address: (await lib.getAccounts())[0].address, from: "phrase", account: n });
  }
  assert.equal((await keys.previewCosmosKey(PHRASE)).address, "cosmos19rl4cm2hmr8afy4kldpxz3fka4jguq0auqdal4");
  assert.equal((await keys.keyFromPhrase(PHRASE, 0)).length, 32);
  await assert.rejects(keys.keyFromPhrase(PHRASE.replace("about", "above"), 0), /Not a valid recovery phrase/);    // checksum
  await assert.rejects(keys.keyFromPhrase(PHRASE + " abandon", 0), /this has 13/);
  await assert.rejects(keys.keyFromPhrase(PHRASE, 100), /between 0 and 99/);
  await assert.rejects(keys.keyFromPhrase(PHRASE, 1.5), /between 0 and 99/);

  // saved from a phrase: the Keychain holds the derived key, and the phrase is nowhere
  const added = await keys.addCosmosKey({ name: "From phrase", key: PHRASE, account: 1 });
  const stored = secrets.getSecret(secrets.cosmosSecret(added.id));
  assert.match(stored, /^[0-9a-f]{64}$/);
  assert.equal(stored, Buffer.from(await keys.keyFromPhrase(PHRASE, 1)).toString("hex"));
  assert.ok(!JSON.stringify(db.listWalletBookRows()).includes("abandon"));
  db.deleteWallet(added.id);
});

test("saving a key: Keychain only, never in the database, and invisible to everything that signs for EVM", async () => {
  const added = await keys.addCosmosKey({ name: "  Keplr  main ", key: KEY });
  assert.deepEqual(added, { id: "cosmos-" + ADDRESS.slice(-12), name: "Keplr main", address: ADDRESS });
  assert.equal(secrets.getSecret(secrets.cosmosSecret(added.id)), KEY);

  // the database file holds a marker, not the key
  const raw = db.listWalletBookRows().find(r => r.id === added.id);
  assert.equal(raw.is_cosmos_key, 1);
  assert.equal(raw.has_key, 0);
  assert.ok(!JSON.stringify(raw).includes(KEY));
  // nothing that hands out EVM keys returns it
  assert.ok(!db.listWallets().some(w => w.id === added.id));
  assert.ok(!db.listWalletRowsRaw().some(w => w.id === added.id));
  assert.equal(db.getWallet(added.id)?.key ?? null, null);
  assert.throws(() => db.setTradingWallet(added.id));

  const entry = wb.walletBook().find(e => e.id === added.id);
  assert.deepEqual([entry.kind, entry.role, entry.can_sign, entry.signs_with, entry.key_missing], ["cosmos_key", "manual", true, "key", false]);
  assert.deepEqual(wb.rolesFor(entry), ["manual"]);
  assert.throws(() => wb.removeWatched(added.id), /Only a watched address/);

  await assert.rejects(keys.addCosmosKey({ name: "again", key: KEY }), /already saved/);
  await assert.rejects(keys.addCosmosKey({ name: "", key: "06".repeat(32) }), /needs a name/);
});

test("a watched Cosmos address keeps its kind", async () => {
  const other = (await import("../cosmos/address.mjs")).bech32Encode("cosmos", Array(20).fill(9));
  await wb.addWatchAddresses(other, { label: "Cold" });
  const e = wb.walletBook().find(x => x.address === other);
  assert.deepEqual([e.kind, e.role, e.can_sign], ["cosmos", "watch", false]);
  assert.equal(wb.walletBook().find(x => x.address === other).kind, "cosmos");     // and stays so on the next read
});

test("the signer refuses when the Keychain key no longer matches the wallet, and on chains the key does not cover", async () => {
  const id = wb.walletBook().find(e => e.kind === "cosmos_key").id;
  const s = await keys.cosmosSigner(id, "osmosis");
  assert.match(s.address, /^osmo1/);
  await assert.rejects(keys.cosmosSigner(id, "injective"), /does not cover/);
  secrets.setSecret(secrets.cosmosSecret(id), "07".repeat(32));
  await assert.rejects(keys.cosmosSigner(id, "cosmos"), /does not match/);
  secrets.setSecret(secrets.cosmosSecret(id), KEY);
});

// A stand-in for the Hub's REST node, the chain registry and Osmosis' prices
function hub({ network = "cosmoshub-4", gasUsed = "100000", gasPrice = 0.025, balance = "50000", rewards, broadcastCode = 0, found = true, atomUsd = "5.0" } = {}) {
  const sent = [];
  const fetcher = async (url, init) => {
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url.includes("chain-registry")) return ok({ chain_id: "cosmoshub-4", fees: { fee_tokens: [{ denom: "uatom", average_gas_price: gasPrice }] } });
    if (url.includes("sqs.osmosis.zone")) return ok({ [HUB.ibcOnOsmosis]: { usdc: atomUsd } });
    if (url.endsWith("/node_info")) return ok({ default_node_info: { network } });
    if (url.includes("/auth/v1beta1/accounts/")) return ok({ account: { account_number: "77", sequence: "3" } });
    if (url.endsWith("/simulate")) return ok({ gas_info: { gas_used: gasUsed } });
    if (url.includes("/rewards")) return ok({ rewards: rewards ?? [
      { validator_address: "cosmosvaloper1aaa", reward: [{ denom: "uatom", amount: "1200000.7" }] },
      { validator_address: "cosmosvaloper1bbb", reward: [{ denom: "uatom", amount: "300000" }, { denom: "ibc/X", amount: "9" }] },
      { validator_address: "cosmosvaloper1ccc", reward: [{ denom: "uatom", amount: "0.4" }] },
    ] });
    if (url.includes("/by_denom")) return ok({ balance: { denom: "uatom", amount: balance } });
    if (url.endsWith("/cosmos/tx/v1beta1/txs") && body) { sent.push(body); return ok({ tx_response: { txhash: "ABC123", code: broadcastCode, raw_log: broadcastCode ? "insufficient fees" : "" } }); }
    if (url.includes("/cosmos/tx/v1beta1/txs/ABC123")) return found ? ok({ tx_response: { txhash: "ABC123", code: 0, height: "100", gas_used: "90000", events: [] } }) : { ok: false, status: 404, json: async () => ({}) };
    throw new Error("unexpected request " + url);
  };
  return { fetcher, sent };
}
const noWait = { sleep: async () => {}, waitMs: 30 };
const signer = async () => keys.cosmosSigner(wb.walletBook().find(e => e.kind === "cosmos_key").id, "cosmos");

test("preview: what is claimed, from how many validators, the fee, and nothing is sent", async () => {
  const { fetcher, sent } = hub();
  const p = await actions.previewClaim(await signer(), { fetcher });
  assert.equal(p.validators, 2);                         // the one owing under a unit is left out
  assert.equal(p.amount, 1.5);
  assert.equal(p.value_usd, 7.5);
  assert.equal(p.gas, 140000);                           // simulated gas with the margin
  assert.equal(p.fee, 0.0035);                           // 140000 × 0.025 uatom
  assert.equal(p.can_pay_fee, true);
  assert.equal(p.other_tokens, 1);
  assert.equal(sent.length, 0);
});

test("the claim that is sent: bound to this chain and account, the right messages, a signature that verifies", async () => {
  const { fetcher, sent } = hub();
  const s = await signer();
  const out = await actions.claimRewards(s, { fetcher, send: (sg, est, o) => tx.signAndSend(sg, est, { ...o, ...noWait }) });
  assert.deepEqual([out.hash, out.confirmed, out.ok], ["ABC123", true, true]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].mode, "BROADCAST_MODE_SYNC");
  const raw = TxRaw.decode(Buffer.from(sent[0].tx_bytes, "base64"));
  const body = TxBody.decode(raw.bodyBytes);
  assert.deepEqual(body.messages.map(m => m.typeUrl), Array(2).fill("/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward"));
  const first = MsgWithdrawDelegatorReward.decode(body.messages[0].value);
  assert.deepEqual([first.delegatorAddress, first.validatorAddress], [ADDRESS, "cosmosvaloper1aaa"]);
  const auth = AuthInfo.decode(raw.authInfoBytes);
  assert.deepEqual([auth.fee.amount[0].denom, auth.fee.amount[0].amount, String(auth.fee.gasLimit), String(auth.signerInfos[0].sequence)], ["uatom", "3500", "140000", "3"]);
  const doc = SignDoc.encode({ bodyBytes: raw.bodyBytes, authInfoBytes: raw.authInfoBytes, chainId: "cosmoshub-4", accountNumber: 77n }).finish();
  assert.equal(await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(raw.signatures[0]), sha256(doc), s.pubkey), true);
});

test("refusals: a node that is another chain, a fee over the limit, too little to pay the fee, nothing to claim", async () => {
  const s = await signer();
  await assert.rejects(actions.previewClaim(s, { fetcher: hub({ network: "theta-testnet-001" }).fetcher }), /says it is "theta-testnet-001"/);
  await assert.rejects(actions.previewClaim(s, { fetcher: hub({ gasPrice: 50 }).fetcher }), /above the \$2 limit/);
  await assert.rejects(actions.previewClaim(s, { fetcher: hub({ rewards: [] }).fetcher }), /No rewards are waiting/);
  const poor = hub({ balance: "10" });
  assert.equal((await actions.previewClaim(s, { fetcher: poor.fetcher })).can_pay_fee, false);
  await assert.rejects(actions.claimRewards(s, { fetcher: poor.fetcher }), /too little ATOM/);
  assert.equal(poor.sent.length, 0);
});

test("a transaction the chain refuses is an error; one not yet seen is reported as unconfirmed, not done", async () => {
  const s = await signer();
  const send = (sg, est, o) => tx.signAndSend(sg, est, { ...o, ...noWait });
  await assert.rejects(actions.claimRewards(s, { fetcher: hub({ broadcastCode: 13 }).fetcher, send }), /refused the transaction: insufficient fees/);
  const out = await actions.claimRewards(s, { fetcher: hub({ found: false }).fetcher, send });
  assert.deepEqual([out.hash, out.confirmed, out.ok], ["ABC123", false, null]);
});

test("claim buttons come from what the card already shows", () => {
  const portfolio = { chains: [
    { chainId: 118000, holdings: [{ kind: "staked", parts: [{ symbol: "ATOM", amount: 10 }, { symbol: "ATOM rewards", amount: 0.5, usdValue: 2.5 }] }] },
    { chainId: 118002, holdings: [{ kind: "staked" }, { kind: "native" }] },
    { chainId: 118006, holdings: [{ kind: "staked", parts: [{ symbol: "INJ rewards", amount: 1 }] }] },   // not covered by a shared key
  ] };
  assert.deepEqual(actions.claimableChains(portfolio), [{ chain_key: "cosmos", chain: "Cosmos Hub", symbol: "ATOM", amount: 0.5, value_usd: 2.5 }]);
});

test("removing the wallet deletes its key from the Keychain", () => {
  const id = wb.walletBook().find(e => e.kind === "cosmos_key").id;
  db.deleteWallet(id);
  assert.equal(secrets.getSecret(secrets.cosmosSecret(id)), null);
  assert.equal(db.getCosmosKeyRow(id), null);
});
