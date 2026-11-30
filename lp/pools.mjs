/**
 * lp/pools.mjs — liquidity pools the owner added to the Yield page by contract address.
 *
 * A listed pool is somewhere a position can be opened (lp/actions.mjs `open`); once one
 * exists it shows among the positions and is managed like any other, down to removing it.
 * Listing a pool reads the chain and stores what it found. It signs nothing and moves nothing.
 *
 * Uniswap V3: paste the pool's contract address; it is accepted only if the chain's Uniswap
 * factory says it created that address for those two tokens and that fee.
 * Uniswap V4: paste the pool ID (0x + 64 characters; a V4 pool is not a contract). It is accepted
 * only if the chain's position manager knows it and its details hash back to that ID. A V4 pool
 * nobody has opened a position in through Uniswap's position manager cannot be found this way.
 * (positions.mjs `readPoolInfo` does both checks.)
 */

import { LP_CHAINS, lpChain } from "./chains.mjs";
import { readPoolInfo } from "./positions.mjs";
import { priceFromSqrt } from "./math.mjs";

const short = a => (a ? a.slice(0, a.length > 42 ? 10 : 6) + "…" + a.slice(-4) : "");
const UNISWAP_APP = { base: "base", ethereum: "ethereum", arbitrum: "arbitrum" };        // a V4 pool has no page on a block explorer
const num = n => String(+Number(n).toPrecision(5));

/** Find the pool on the chain named, or on whichever chain has it. */
export async function identifyPool(address, { chain = null } = {}, deps = {}) {
  const read = deps.readPoolInfo ?? readPoolInfo;
  const v4 = /^0x[0-9a-fA-F]{64}$/.test(String(address ?? "").trim());
  if (!v4 && !/^0x[0-9a-fA-F]{40}$/.test(String(address ?? "").trim())) throw new Error("Paste a Uniswap V3 pool's contract address (0x and 40 characters) or a V4 pool ID (0x and 64 characters).");
  const keys = chain ? [lpChain(chain).key] : Object.keys(LP_CHAINS).filter(k => !v4 || LP_CHAINS[k].v4);
  const tried = await Promise.all(keys.map(k => read(k, address.trim(), deps).then(info => ({ info }), error => ({ error, key: k }))));
  const found = tried.filter(t => t.info).map(t => t.info);
  if (found.length) return found[0];
  // "The factory did not create it" matters more than "not a pool here": say that one if any chain said it.
  const refused = tried.find(t => /factory|another pool/.test(t.error?.message ?? ""));
  if (refused) throw refused.error;
  const where = keys.map(k => LP_CHAINS[k].name).join(", ");
  throw new Error(v4 ? `${short(address.trim())} is not a Uniswap V4 pool the app can find on ${where}. A V4 pool is found through Uniswap's position manager, so one that nobody has opened a position in that way cannot be added.`
    : `${short(address.trim())} is not a Uniswap V3 pool on ${where}. For a Uniswap V4 pool, paste its pool ID (0x and 64 characters) instead.`);
}

export async function addPool(address, options = {}, deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const info = await identifyPool(address, options, deps);
  const row = { id: `${info.chain}:${info.address.toLowerCase()}`, chain: info.chain, address: info.address, token0: info.token0.address, token1: info.token1.address,
    sym0: info.token0.symbol, sym1: info.token1.symbol, dec0: info.token0.decimals, dec1: info.token1.decimals, fee: Number(info.fee), tick_spacing: Number(info.tickSpacing),
    version: info.version, hooks: info.hooks && BigInt(info.hooks) !== 0n ? info.hooks : null };
  db.insertLpPool(row);
  return shown(row, info);
}

export async function removePool(id, deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  if (!db.deleteLpPool(id)) throw new Error("That pool is not in the list.");
  return { removed: id };
}

function shown(row, info) {
  return {
    id: row.id, chain: row.chain, chain_name: lpChain(row.chain).name, address: row.address, pair: `${row.sym0}/${row.sym1}`, symbols: [row.sym0, row.sym1],
    fee_pct: row.fee / 10000, tokens: [row.token0, row.token1], version: row.version ?? "v3", hooks: row.hooks ?? null,
    price: info ? num(priceFromSqrt(info.sqrtPriceX96, row.dec0, row.dec1)) : null, price_unit: `${row.sym1} per ${row.sym0}`,
    explorer: (row.version ?? "v3") === "v4" ? (UNISWAP_APP[row.chain] ? `https://app.uniswap.org/explore/pools/${UNISWAP_APP[row.chain]}/${row.address}` : null) : `${lpChain(row.chain).explorer}/address/${row.address}`,
  };
}

/** The wallets that could hold a new position: key wallets on every chain, vault shares where Vultisig can sign. */
export async function signingWallets(deps = {}) {
  const book = deps.walletBook ?? (await import("../wallet-book.mjs")).walletBook();
  return book.filter(e => e.source === "wallets" && e.address?.startsWith("0x") && e.kind !== "hl_agent" && (e.signs_with === "key" || e.is_vault) && !e.key_missing)
    .map(e => ({ address: e.address, name: e.name, vault: !!e.is_vault }));
}

/** → { pools: [...with the price now], wallets: [...] }. A pool whose price cannot be read is still listed, with price null. */
export async function listPools(deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const read = deps.readPoolInfo ?? readPoolInfo;
  const pools = await Promise.all(db.listLpPools().map(async row => shown(row, await read(row.chain, row.address, deps).catch(() => null))));
  const wallets = await signingWallets(deps);
  // A vault cannot hold a position where it cannot sign for it.
  return { pools: pools.map(p => ({ ...p, wallets: wallets.filter(w => !w.vault || lpChain(p.chain).vault) })), };
}
