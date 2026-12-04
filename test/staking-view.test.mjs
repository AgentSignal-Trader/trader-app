import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";

const { stakingByChain, cosmosEntries, _clearStakingCache } = await import("../cosmos/staking-view.mjs");
const { stakingScript } = await import("../staking-page.mjs");
const { COSMOS_CHAINS } = await import("../cosmos/chains.mjs");

test("staking by chain: wallets added up per chain, who can claim and why not, failed reads said", async () => {
  _clearStakingCache();
  const id = key => COSMOS_CHAINS.find(c => c.key === key).id;
  const staked = (key, amount, rewards, { unbonding = 0, price = 2, validators = 2, days = 21 } = {}) => ({
    chainId: id(key), address: key + "1abc", holdings: [{ kind: "staked", amount, priceUsd: price, unbondingDays: days, note: `${validators} validators · ${days} days to unstake`,
      parts: [{ symbol: "X", amount }, ...(rewards ? [{ symbol: "X rewards", amount: rewards }] : []), ...(unbonding ? [{ symbol: "X unbonding", amount: unbonding }] : [])] }] });
  const book = [
    { id: "k1", name: "Keplr", kind: "cosmos_key", address: "cosmos1key", key_missing: false, show_on_portfolio: true },
    { id: "w1", name: "Watched", kind: "cosmos", address: "cosmos1watch", show_on_portfolio: true },
    { id: "vultisig", name: "Vultisig vault", kind: "fast_vault", source: "vault", address: "0xabc", cosmos_address: "cosmos1vault", show_on_portfolio: true },
    { id: "e1", name: "EVM only", kind: "eoa", address: "0xdef", show_on_portfolio: true },
    { id: "h1", name: "Hidden", kind: "cosmos", address: "cosmos1hidden", show_on_portfolio: false },
  ];
  const entries = cosmosEntries(book);
  assert.deepEqual(entries.map(e => [e.id, e.signs]), [["k1", "key"], ["w1", null], ["vultisig", "vault"]]);
  const reads = [];
  const read = async address => {
    reads.push(address);
    if (address === "cosmos1key") return { chains: [staked("cosmos", 100, 3), staked("injective", 5, 1, { price: 10 }), { chainId: id("akash"), address: "akash1abc", holdings: [], error: "HTTP 503" }, { chainId: id("juno"), address: "juno1abc", holdings: [{ kind: "native", amount: 4 }] }] };
    if (address === "cosmos1watch") return { chains: [staked("cosmos", 50, 2, { unbonding: 7, validators: 1 })] };
    throw new Error("node down");
  };
  const actions = { movable: () => [{ from: "juno", to: "osmosis", from_name: "Juno", to_name: "Osmosis", symbol: "JUNO", amount: 4 }], swappable: () => [] };
  const v = await stakingByChain(entries, { read, actions, now: 1000 });

  assert.deepEqual(v.chains.map(c => c.key), ["cosmos", "injective", "juno"]);                       // by value; a chain with only something to move comes last
  const hub = v.chains[0];
  assert.deepEqual([hub.staked, hub.rewards, hub.unbonding, hub.validators, hub.unbonding_days, hub.value_usd, hub.rewards_usd], [150, 5, 7, 3, 21, 324, 10]);
  assert.deepEqual(hub.wallets.map(w => [w.name, w.can_claim, w.why_not]), [["Keplr", true, null], ["Watched", false, "Watched: the app holds no key for it"]]);
  assert.deepEqual([v.chains[1].wallets[0].can_claim, v.chains[1].wallets[0].why_not], [false, "Injective uses a different key from the one in this wallet"]);
  assert.deepEqual([v.chains[2].staked, v.chains[2].wallets[0].moves.length, v.chains[2].value_usd], [0, 1, null]);
  // an unread chain or wallet is named, never shown as nothing staked
  assert.deepEqual(v.failed.sort((a, b) => a.wallet.localeCompare(b.wallet)), [{ wallet: "Keplr", chain: "Akash", error: "HTTP 503" }, { wallet: "Vultisig vault", chain: null, error: "node down" }]);
  assert.deepEqual(v.totals, { value_usd: 324 + 60, staked_usd: 300 + 50, rewards_usd: 10 + 10 });
  assert.doesNotThrow(() => JSON.stringify(v));

  // kept three minutes, read again when asked or after that
  const n = reads.length;
  await stakingByChain(entries, { read, actions, now: 2000 });
  assert.equal(reads.length, n + 1);                                                                  // only the wallet that failed is tried again
  await stakingByChain(entries, { read, actions, now: 2000, fresh: true });
  assert.equal(reads.length, n + 4);
  await stakingByChain(entries, { read, actions, now: 2000 + 4 * 60_000 });
  assert.equal(reads.length, n + 7);
});

test("the staking script is one function that parses and uses the claim dialog already there", () => {
  const src = stakingScript();
  assert.doesNotThrow(() => new Function(src));
  assert.ok(src.includes('class="ca-btn" data-wallet='));
  assert.ok(src.includes("esc(w.name)"));
});

test("a Fast Vault claims with its server; a phone vault says it cannot; one account is listed once", async () => {
  const entries = cosmosEntries([
    { id: "w", name: "Watched", kind: "cosmos", address: "cosmos1same" },
    { id: "vault-a", name: "Fast share", kind: "fast_vault", is_vault: true, source: "wallets", address: "0x1", cosmos_address: "cosmos1same" },
    { id: "vault-b", name: "Phone share", kind: "secure_vault", is_vault: true, source: "wallets", address: "0x2", cosmos_address: "cosmos1phone" },
  ]);
  assert.deepEqual(entries.map(e => [e.id, e.signs, !!e.phone]), [["vault-a", "vault", false], ["vault-b", null, true]]);
  const staked = key => ({ chainId: COSMOS_CHAINS.find(c => c.key === key).id, address: key + "1abc",
    holdings: [{ kind: "staked", amount: 10, priceUsd: 1, parts: [{ symbol: "X", amount: 10 }, { symbol: "X rewards", amount: 1 }] }] });
  const read = async () => ({ chains: [staked("cosmos"), staked("juno")] });
  const v = await stakingByChain(entries, { read, actions: { movable: () => [], swappable: () => [] }, fresh: true, now: 9e12 });
  const by = Object.fromEntries(v.chains.map(c => [c.key, c.wallets.map(w => [w.id, w.can_claim, w.why_not])]));
  assert.deepEqual(by.cosmos.sort(), [["vault-a", true, null], ["vault-b", false, "Signing on Cosmos with the phone is not built"]]);
  assert.deepEqual(by.juno.find(w => w[0] === "vault-a"), ["vault-a", false, "The vault cannot sign on Juno"]);
});
