import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const addr = await import("../cosmos/address.mjs");
const { fetchCosmosPortfolio } = await import("../cosmos/portfolio.mjs");
const { COSMOS_CHAINS } = await import("../cosmos/chains.mjs");
const wb = await import("../wallet-book.mjs");

// Twenty bytes of 0x07 on each chain (checked against the bech32 library when this was written)
const COSMOS = "cosmos1qurswpc8qurswpc8qurswpc8qurswpc8nn86qp";
const OSMO = addr.bech32Encode("osmo", Array(20).fill(7));
const INJ = addr.bech32Encode("inj", Array(20).fill(9));
const EVM = "0x" + "ab".repeat(20);

test("addresses: coding, checksum, and the same account on another chain", () => {
  assert.equal(addr.bech32Encode("cosmos", Array(20).fill(7)), COSMOS);
  assert.deepEqual(addr.bech32Decode(COSMOS), { prefix: "cosmos", bytes: Array(20).fill(7) });
  assert.equal(addr.bech32Decode(COSMOS.slice(0, -1) + "q"), null);          // one wrong character
  assert.equal(addr.isCosmosAddress(COSMOS), true);
  assert.equal(addr.isCosmosAddress(COSMOS.toUpperCase()), false);
  assert.equal(addr.isCosmosAddress(addr.bech32Encode("bc", Array(20).fill(7))), false);   // a chain the app does not read
  assert.equal(addr.cosmosAddressFor(COSMOS, "osmo"), OSMO);
  assert.equal(addr.normalizeCosmosAddress(OSMO), COSMOS);
  assert.equal(addr.cosmosAddressFor(INJ, "cosmos"), null);                   // Injective derives a different key
  assert.equal(addr.normalizeCosmosAddress(INJ), INJ);
});

test("pasted text: 0x and Cosmos addresses together, one account listed once", () => {
  assert.deepEqual(wb.parseAddresses(`mine: ${EVM.toUpperCase().replace("0X", "0x")}, ${OSMO} and ${COSMOS}; also ${INJ}. junk cosmos1abc`), [EVM, COSMOS, INJ]);
  assert.equal(wb.shortAddress(COSMOS), "cosmos1qur…86qp");
  assert.equal(wb.shortAddress(EVM), "0xabab…abab");
});

// A stand-in for the chains' REST nodes and Osmosis' price service. Numbers are made up.
function nodes({ fail = [] } = {}) {
  const calls = [];
  const fetcher = async url => {
    calls.push(url);
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    if (fail.some(f => url.includes(f))) return { ok: false, status: 503, json: async () => ({}) };
    if (url.includes("sqs.osmosis.zone")) return ok({
      "ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2": { usdc: "5.0" }, uosmo: { usdc: "0.5" }, "ibc/USDC": { usdc: "1.0" },
    });
    if (url.includes("coingecko")) return ok({ "akash-network": { usd: 2 } });
    if (url.includes("assetlist.json")) return ok({ assets: [{ coinMinimalDenom: "ibc/USDC", symbol: "USDC", name: "USD Coin", decimals: 6 }] });
    if (url.includes("/staking/v1beta1/params")) return ok({ params: { unbonding_time: "1814400s" } });
    const cosmos = url.includes("cosmos-rest"), osmo = url.includes("osmosis-rest"), akash = url.includes("akash-rest");
    if (url.includes("/bank/v1beta1/balances/")) return ok({ balances:
      cosmos ? [{ denom: "uatom", amount: "2000000" }, { denom: "ibc/OTHER", amount: "5" }]
      : osmo ? [{ denom: "uosmo", amount: "10000000" }, { denom: "ibc/USDC", amount: "250000000" }, { denom: "gamm/pool/1", amount: "99" }, { denom: "ibc/UNLISTED", amount: "7" }]
      : akash ? [{ denom: "uakt", amount: "3000000" }] : [] });
    if (url.includes("/delegations/")) return ok({ delegation_responses: cosmos ? [{ balance: { denom: "uatom", amount: "10000000" } }, { balance: { denom: "uatom", amount: "5000000" } }] : [] });
    if (url.includes("/rewards")) return ok({ total: cosmos ? [{ denom: "uatom", amount: "1000000.5" }] : [] });
    if (url.includes("/unbonding_delegations")) return ok({ unbonding_responses: cosmos ? [{ entries: [{ balance: "4000000" }] }] : [] });
    return ok({});
  };
  return { fetcher, calls };
}

test("one account is read on every chain that shares its key, under that chain's own address", async () => {
  const { fetcher, calls } = nodes();
  const p = await fetchCosmosPortfolio(COSMOS, { fetcher, now: 1 });
  assert.equal(p.chains.length, COSMOS_CHAINS.filter(c => c.sharedKey).length);
  assert.ok(calls.some(u => u.includes(`osmosis-rest.publicnode.com/cosmos/bank/v1beta1/balances/${OSMO}`)));
  assert.ok(!calls.some(u => u.includes("injective")));

  const hub = p.chains.find(c => c.chainId === 118000);
  const [staked, liquid] = hub.holdings;
  assert.deepEqual([liquid.kind, liquid.amount, liquid.usdValue], ["native", 2, 10]);
  assert.equal(staked.kind, "staked");
  assert.equal(staked.amount, 15);
  assert.ok(Math.abs(staked.usdValue - (15 + 1.0000005 + 4) * 5) < 1e-6);     // staked + rewards + unbonding
  assert.equal(staked.unbondingDays, 21);
  assert.match(staked.note, /2 validators · 21 days to unstake/);
  assert.match(hub.warnings.join(" "), /1 other token not shown/);

  const osmo = p.chains.find(c => c.chainId === 118001);
  assert.deepEqual(osmo.holdings.map(h => [h.symbol, h.kind, h.usdValue]), [["USDC", "token", 250], ["OSMO", "native", 5]]);
  assert.match(osmo.warnings.join(" "), /1 pool share not valued yet/);
  assert.match(osmo.warnings.join(" "), /1 other token not shown/);

  const akash = p.chains.find(c => c.chainId === 118002);
  assert.equal(akash.holdings[0].usdValue, 6);                                  // priced by the fallback
  assert.ok(Math.abs(p.totalUsd - (10 + 100.0000025 + 255 + 6)) < 1e-6);
});

test("a chain that cannot be reached is an error on that chain, not an empty wallet", async () => {
  const { fetcher } = nodes({ fail: ["akash-rest"] });
  const p = await fetchCosmosPortfolio(COSMOS, { fetcher, now: 1 });
  assert.match(p.chains.find(c => c.chainId === 118002).error, /HTTP 503/);
  assert.ok(p.chains.find(c => c.chainId === 118000).holdings.length > 0);
});

test("an Injective address is read on Injective only", async () => {
  const { fetcher, calls } = nodes();
  const p = await fetchCosmosPortfolio(INJ, { fetcher, now: 1 });
  assert.deepEqual(p.chains.map(c => c.chainId), [COSMOS_CHAINS.find(c => c.key === "injective").id]);
  assert.ok(calls.filter(u => u.includes("/bank/")).every(u => u.includes("injective")));
});

test("an entry with an EVM and a Cosmos address gets one portfolio; a half that fails is said, not dropped", async () => {
  const chain = (chainId, usd) => ({ chainId, holdings: [{ usdValue: usd }], totalUsd: usd });
  const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), C2 = addr.bech32Encode("cosmos", Array(20).fill(3));
  const vault = { id: "vultisig", source: "vault", address: A, cosmos_address: COSMOS };
  const plain = { id: "w1", source: "wallets", address: B };
  const watched = { id: "w2", source: "wallets", address: C2 };
  const evm = async a => { if (a === B) throw new Error("rpc down"); return { address: a, chains: [chain(1, 100)], totalUsd: 100 }; };
  const cosmos = async a => ({ address: a, chains: [chain(118000, 40)], totalUsd: 40 });
  const got = await wb.readEntries([vault, plain, watched], { evm, cosmos, vaultBalances: { arbitrum: { native: 1, nativeUsd: 7, tokens: [] }, akash: { symbol: "AKT", native: 5, nativeUsd: 9, tokens: [] } } });
  const v = got.get("vultisig").data;
  assert.deepEqual(v.chains.map(c => c.chainId), [1, 118000]);            // arbitrum is the wallet reader's now, akash the Cosmos one's: neither twice
  assert.equal(wb.countedUsd(v), 140);
  assert.match(got.get("w1").error, /rpc down/);
  assert.equal(got.get("w2").data.totalUsd, 40);

  const half = await wb.readEntries([{ ...vault, address: B }], { evm, cosmos });
  const h = half.get("vultisig").data;
  assert.equal(wb.countedUsd(h), 40);
  assert.match(h.chains.find(c => c.error).error, /rpc down/);
});
