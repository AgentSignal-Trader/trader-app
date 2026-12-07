/**
 * lp/suggested.mjs — pools the "Add a pool" dialog offers, one list per chain, so the owner
 * can pick one instead of hunting for a contract address.
 *
 * The owner named the pairs and gave the first addresses (2026-12-03). For each named pair on
 * each chain the Uniswap V3 pool(s) holding the most were found through that chain's factory
 * (`getPool` over the four fee tiers) and every entry was then read back with `identifyPool`
 * on its chain, which is the same check an address typed by hand gets. A V4 pool is here only
 * when the owner gave its pool ID: there is no way to list V4 pools by pair from the chain.
 *
 * Being on this list is not advice and says nothing about a pool today: depth moves. Choosing
 * one only lists it on the Yield page (lp/pools.mjs); nothing is signed. Adding an entry here:
 * run `node scripts/check-suggested-pools.mjs` afterwards.
 *
 * `fee` is in hundredths of a basis point, as the pool reports it. A V4 pool with a hook that
 * sets the fee as it goes has `dynamic: true` and no fixed fee.
 */

import { LP_CHAINS } from "./chains.mjs";

const v3 = (pair, fee, address) => ({ pair, version: "v3", fee, address });
const v4 = (pair, fee, address, extra = {}) => ({ pair, version: "v4", fee, address, ...extra });

export const SUGGESTED_POOLS = {
  base: [
    v3("USDC/ETH", 3000, "0x6c561B446416E1A00E8E93E221854d6eA4171372"),
    v3("USDC/ETH", 500, "0xd0b53D9277642d899DF5C87A3966A349A798F224"),
    v3("USDC/cbBTC", 3000, "0xeC558e484cC9f2210714E345298fdc53B253c27D"),
    v3("USDC/cbBTC", 500, "0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef"),
    v3("USDC/VVV", 3000, "0x67A11022B7B6ed66f81233F6C8Ed6e48F7826530"),
    v3("ETH/VVV", 10000, "0x1D2bdB7117a5A7D7fE4c1d95681a92e4Df13bB69"),
    v3("ETH/VVV", 3000, "0x8eaF39189c73819D3949cAB2b1a7AFCE8e3bA0D9"),
    v4("USDC/USDT", 7, "0xf13203ddbf2c9816a79b656a1a952521702715d92fea465b84ae2ed6e94a7f22"),
    v3("USDC/USDT", 100, "0xD56da2B74bA826f19015E6B7Dd9Dae1903E85DA1"),
  ],
  ethereum: [
    v3("USDC/ETH", 3000, "0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8"),
    v3("USDC/ETH", 500, "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640"),
    v3("USDC/WBTC", 3000, "0x99ac8cA7087fA4A2A1FB6357269965A2014ABc35"),
    v3("USDC/cbBTC", 3000, "0x4548280AC92507C9092a511C7396Cbea78FA9E49"),
    v4("USDC/USDG", null, "0xeda62d2906d0edf26d40c793d581609552a44a87f618a98ff76ebe8dde4b7edb", { dynamic: true, hook: "0x0000113dCf4ADd69999Fad8F20F2b63F979bfcC0" }),
    v4("USDC/USDT", null, "0x2b21c65d9a7dc6926ee330a1c6e5a8037fd81774f3dc066536f800128e39f634", { dynamic: true, hook: "0x0000113dCf4ADd69999Fad8F20F2b63F979bfcC0" }),
    v3("USDC/USDT", 100, "0x3416cF6C708Da44DB2624D63ea0AAef7113527C6"),
  ],
  arbitrum: [
    v3("USDC/ETH", 500, "0xC6962004f452bE9203591991D15f6b388e09E8D0"),
    v3("USDC/ETH", 3000, "0xc473e2aEE3441BF9240Be85eb122aBB059A3B57c"),
    v3("USDC/WBTC", 500, "0x0E4831319A50228B9e450861297aB92dee15B44F"),
    v3("USDC/USDT", 100, "0xbE3aD6a5669Dc0B8b12FeBC03608860C31E2eef6"),
  ],
  robinhood: [
    v3("USDG/ETH", 100, "0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca"),
    v3("USDG/ETH", 3000, "0xa9188730Fe85Be88ad499D7d52B099e800fB0334"),
  ],
};

/**
 * Pools on venues that are not Uniswap (owner, 2026-12-07: "lets get some from radium and osmosis to
 * choose from"). Concentrated pools only. Found 2026-12-07: Raydium's own API by pair, the most traded
 * pool(s) of each (its list by value locked is full of pools nobody trades); Osmosis' router (SQS), the
 * concentrated pools holding the most among the tokens the app already handles. `fee` is a fraction.
 *   raydium   picking one opens the Raydium "Open a position" dialog on that pool (raydium/actions.mjs)
 *   osmosis   picking one opens the Osmosis "Open a position" dialog on that pool (cosmos/cl-actions.mjs)
 */
export const OTHER_POOLS = {
  solana: { name: "Raydium · Solana", venue: "raydium", kind: "Raydium concentrated", pools: [
    { pair: "SOL/USDC", fee: 0.0004, address: "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv" },
    { pair: "SOL/USDC", fee: 0.0002, address: "CYbD9RaToYMtWKA7QZyoLahnHdWq553Vm62Lh6qWtuxq" },
    { pair: "SOL/USDT", fee: 0.0001, address: "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF" },
    { pair: "USDC/USDT", fee: 0.0001, address: "BZtgQEyS6eXUXicYPHecYQ7PybqodXQMvkjUbP4R8mUU" },
    { pair: "SOL/RAY", fee: 0.0005, address: "2AXXcN6oN9bBT5owwmTH53C7QHUXvhLeu718Kqt8rvY2" },
    { pair: "SOL/JitoSOL", fee: 0.0001, address: "2uoKbPEidR7KAMYtY4x7xdkHXWqYib5k4CutJauSL3Mc" },
    { pair: "SOL/WBTC", fee: 0.0005, address: "HCfytQ49w6Dn9UhHCqjNYTZYQ6z5SwqmsyYYqW4EKDdA" },
    { pair: "RAY/USDC", fee: 0.0025, address: "61R1ndXxvsWXXkWSyNkCxnzwd3zUNB8Q2ibmkiLPC8ht" },
  ] },
  osmosis: { name: "Osmosis", venue: "osmosis", kind: "Osmosis concentrated", pools: [
    { pair: "OSMO/ATOM", fee: 0.002, address: "1135" },
    { pair: "ATOM/USDC", fee: 0.002, address: "3505" },
    { pair: "ATOM/USDC.noble", fee: 0.002, address: "1251" },
    { pair: "BTC/USDC", fee: 0.0001, address: "3502" },
    { pair: "AKT/OSMO", fee: 0.002, address: "1093" },
    { pair: "OSMO/ETH.axl", fee: 0.002, address: "1134" },
    { pair: "USDT/USDC", fee: 0.0001, address: "3507" },
  ] },
};

const feeText = p => (p.dynamic ? "fee set by its hook" : `${+(p.fee / 10000).toFixed(4)}%`);

/**
 * The dialog's tabs: every chain the app manages positions on, each with its offered pools.
 * `listedIds` are the ids of pools already on the owner's list (`<chain>:<address, lowercase>`).
 * → [{ key, name, pools: [{ pair, version, fee_text, address, hook, added }] }]
 */
export function suggestedByChain(listedIds = []) {
  const have = new Set(listedIds);
  return Object.values(LP_CHAINS).map(c => ({
    key: c.key, name: c.name, v4: !!c.v4, venue: "uniswap",
    pools: (SUGGESTED_POOLS[c.key] ?? []).map(p => ({ pair: p.pair, version: p.version, fee_text: feeText(p), address: p.address, hook: p.hook ?? null, added: have.has(`${c.key}:${p.address.toLowerCase()}`) })),
  }));
}

/** The tabs after Uniswap's: Raydium and Osmosis (OTHER_POOLS). Nothing here is ever "on your list": these are not listed, only opened or looked at. */
export function otherVenueTabs() {
  return Object.entries(OTHER_POOLS).map(([key, v]) => ({
    key, name: v.name, v4: false, venue: v.venue,
    pools: v.pools.map(p => ({ pair: p.pair, version: v.kind, fee_text: `${+(p.fee * 100).toFixed(4)}%`, address: p.address, hook: null, added: false,
      link: v.venue === "osmosis" ? `https://app.osmosis.zone/pool/${p.address}` : null })),
  }));
}
