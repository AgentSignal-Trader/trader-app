import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { tickToPrice } = await import("../cosmos/cl-positions.mjs");
const { fetchOsmosisPositions } = await import("../cosmos/portfolio.mjs");
const { fetchThorchainPortfolio, fetchThorAssetSide, _clearThorCache } = await import("../thorchain/portfolio.mjs");
const { isThorAddress } = await import("../thorchain/address.mjs");
const { bech32Encode } = await import("../cosmos/address.mjs");
const wb = await import("../wallet-book.mjs");
const { rangeGauge } = await import("../range-gauge.mjs");

const ok = body => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const no = (status, body = "") => ({ ok: false, status, json: async () => ({}), text: async () => body });
// first matching piece of the URL wins
const fake = routes => async url => { for (const [piece, answer] of routes) if (url.includes(piece)) return answer; return no(500, "unexpected " + url); };
const THOR = bech32Encode("thor", new Array(20).fill(7)), OSMO = bech32Encode("osmo", new Array(20).fill(7));

test("Osmosis tick to price, as pool 1093 reported it", () => {
  assert.equal(tickToPrice(0), 1);
  assert.ok(Math.abs(tickToPrice(9705917) - 4.130274844788766 ** 2) < 1e-4);
  assert.ok(Math.abs(tickToPrice(9_000_000) - 10) < 1e-9);
  assert.ok(Math.abs(tickToPrice(-1) - 0.9999999) < 1e-12);
});

test("an Osmosis position counts both tokens and what is waiting to be claimed", async () => {
  const position = { position: { position_id: "7", pool_id: "1", lower_tick: "0", upper_tick: "9000000" }, asset0: { denom: "ua", amount: "2000000" }, asset1: { denom: "uosmo", amount: "1000000" },
    claimable_spread_rewards: [{ denom: "uosmo", amount: "500000" }], claimable_incentives: [{ denom: "uosmo", amount: "500000" }], forfeited_incentives: [{ denom: "uosmo", amount: "9000000" }] };
  const fetcher = fake([
    ["/positions/", ok({ positions: [position], pagination: {} })],
    ["/pools/1", ok({ pool: { current_tick: "4500000", exponent_at_price_one: "-6" } })],
    ["assetlist", ok({ assets: [{ coinMinimalDenom: "ua", symbol: "AAA", decimals: 6 }, { coinMinimalDenom: "uosmo", symbol: "OSMO", decimals: 6 }] })],
    ["tokens/prices", ok({ ua: { q: "3" }, uosmo: { q: "2" } })],
  ]);
  const [h] = await fetchOsmosisPositions(OSMO, { fetcher });
  assert.equal(h.usdValue, 6 + 2 + 2);
  assert.equal(h.range.inRange, true);
  assert.match(h.note, /In range · \$2\.00 uncollected rewards/);
  assert.match(rangeGauge(h.range), /In range|Near m/);
  await assert.rejects(fetchOsmosisPositions(OSMO, { fetcher: fake([["/positions/", no(502)]]) }));
});

const thorRoutes = extra => [...extra,
  ["/thorchain/network", ok({ rune_price_in_tor: "200000000" })],
  ["/thorchain/pools", ok([{ asset: "ETH.ETH", asset_tor_price: "100000000000" }, { asset: "THOR.TCY", asset_tor_price: "10000000" }])],
  ["/bank/", ok({ balances: [{ denom: "rune", amount: "500000000" }] })],
  ["/v2/member/", no(404)], ["/v2/saver/", no(404)],
  ["/rune_provider/", ok({ value: "0" })],
  ["/tcy_staker/", no(400, "TCYStaker doesn't exist")],
  ["/tcy_claimer/", no(400, "doesn't have any tcy to claim")],
  ["/thorchain/nodes", ok([{ node_address: "thornode1abcd", status: "Active", bond_providers: { providers: [{ bond_address: THOR, bond: "100000000" }] } }])],
  ["/smart/", no(500, "not found: query wasm contract failed")],
];

test("THORChain: wallet, bond, pool position; 'no record' is nothing, a failure is said", async () => {
  assert.equal(isThorAddress(THOR), true);
  assert.equal(isThorAddress(OSMO), false);
  _clearThorCache();
  const member = ["/v2/member/", ok({ pools: [{ pool: "ETH.ETH", runeAddress: THOR, assetAddress: "0xAB" }] })];
  const lp = ["/liquidity_provider/", ok({ rune_redeem_value: "100000000", asset_redeem_value: "1000000" })];
  const [chain] = (await fetchThorchainPortfolio(THOR, { fetcher: fake(thorRoutes([member, lp])) })).chains;
  assert.equal(chain.error, undefined);
  assert.deepEqual(chain.holdings.map(h => [h.kind, h.usdValue]), [["lp-thor", 12], ["native", 10], ["bonded", 2]]);
  _clearThorCache();
  const [short] = (await fetchThorchainPortfolio(THOR, { fetcher: fake(thorRoutes([["/rune_provider/", no(503)]])) })).chains;
  assert.match(short.error, /RUNEPool: HTTP 503/);
});

test("an EVM address with nothing on THORChain adds nothing; one position seen from both sides counts once", async () => {
  _clearThorCache(); wb._clearHoldingsCache?.();
  const [empty] = (await fetchThorAssetSide("0x" + "a".repeat(40), { fetcher: fake(thorRoutes([])) })).chains;
  assert.deepEqual([empty.holdings, empty.error], [[], undefined]);

  const position = { chainId: 931000, id: "931000:lp:ETH.ETH:x", kind: "lp-thor", symbol: "ETH/RUNE", usdValue: 12 };
  const reading = async () => ({ chains: [{ chainId: 931000, holdings: [position], totalUsd: 12, warnings: [] }], totalUsd: 12 });
  const evmAddress = "0x" + "b".repeat(40);
  const got = await wb.readEntries([{ id: "t", address: THOR }, { id: "e", address: evmAddress }], { thor: reading, thorSide: reading, evm: async () => ({ chains: [], totalUsd: 0 }) });
  assert.equal(wb.countedUsd(got.get("t").data) + wb.countedUsd(got.get("e").data), 12);
  assert.deepEqual(wb.parseAddresses(`watch ${THOR}`), [THOR]);
  assert.equal(wb.mergeKey(position, "w"), "w:931000:lp:ETH.ETH:x");
});
