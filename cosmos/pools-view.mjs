/**
 * cosmos/pools-view.mjs — Osmosis concentrated positions and everything held in THORChain's pools,
 * stakes and bonds, for the Yield page. Read only.
 *
 * A wallet that could not be read is listed in `failed`, never shown as zero.
 */
import { cosmosAddressFor } from "./address.mjs";
import { cosmosEntries } from "./staking-view.mjs";
import { fetchOsmosisPositions } from "./portfolio.mjs";
import { fetchThorchainPortfolio, fetchThorAssetSide } from "../thorchain/portfolio.mjs";
import { isThorAddress } from "../thorchain/address.mjs";

const TTL_MS = 3 * 60_000;
const cache = new Map();
export function _clearPoolsCache() { cache.clear(); }
async function cached(key, read, now) {
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.data;
  const data = await read();
  cache.set(key, { at: now, data });
  return data;
}

const shown = e => e.show_on_portfolio !== false && e.kind !== "hl_agent";

/** Addresses to ask about: { osmosis, thor, evm }, each [{ name, address }] with no address twice. */
export function poolAddresses(book) {
  const once = list => list.filter((x, i) => list.findIndex(o => o.address === x.address) === i);
  const listed = book.filter(shown);
  return {
    osmosis: once(cosmosEntries(book).flatMap(e => { const address = cosmosAddressFor(e.address, "osmo"); return address ? [{ name: e.name, address }] : []; })),
    thor: once(listed.flatMap(e => [e.address, e.thor_address].filter(a => a && isThorAddress(a)).map(address => ({ name: e.name, address })))),
    evm: once(listed.filter(e => e.address?.startsWith("0x")).map(e => ({ name: e.name, address: e.address }))),
  };
}

const row = (h, name) => ({
  id: h.id, kind: h.kind, wallet: name, symbol: h.symbol, name: h.name, value_usd: h.usdValue, note: h.note ?? "",
  range: h.range ?? null, amount: h.amount,
  parts: (h.parts ?? []).map(p => ({ symbol: p.symbol, amount: p.amount, value_usd: p.usdValue })),
});

export async function poolsView(book, { osmosis = fetchOsmosisPositions, thor = fetchThorchainPortfolio, side = fetchThorAssetSide, now = Date.now(), fresh = false } = {}) {
  if (fresh) cache.clear();
  const who = poolAddresses(book), failed = [], osmo = [], thorRows = [];
  const attempt = async (name, where, work) => {
    try { await work(); } catch (e) { failed.push({ wallet: name, where, error: String(e?.message ?? e).split("\n")[0].slice(0, 140) }); }
  };
  const addThor = (portfolio, name) => {
    for (const c of portfolio.chains) {
      if (c.error) failed.push({ wallet: name, where: "THORChain", error: c.error.slice(0, 140) });
      // Pools, stakes and bonds; plain balances are on the Dashboard
      for (const h of c.holdings) if (h.kind !== "native" && (h.kind !== "token" || h.solo) && !thorRows.some(r => r.id === h.id)) thorRows.push(row(h, name));
    }
  };
  await Promise.all(who.osmosis.map(w => attempt(w.name, "Osmosis", async () => {
    for (const h of await cached("osmo:" + w.address, () => osmosis(w.address), now)) osmo.push(row(h, w.name));
  })));
  // thor1 accounts first, so a position found from both sides is listed under the THORChain one
  for (const [list, read, key] of [[who.thor, thor, "thor:"], [who.evm, side, "l1:"]]) {
    const got = await Promise.all(list.map(async w => {
      let data = null;
      await attempt(w.name, "THORChain", async () => {
        data = await cached(key + w.address, () => read(w.address), now);
        if (data.chains.some(c => c.error)) cache.delete(key + w.address);     // a part that failed is asked again
      });
      return { w, data };
    }));
    for (const { w, data } of got) if (data) addThor(data, w.name);
  }
  const byValue = (a, b) => (b.value_usd ?? -1) - (a.value_usd ?? -1);
  return { osmosis: osmo.sort(byValue), thorchain: thorRows.sort(byValue), failed, asked: { osmosis: who.osmosis.length, thorchain: who.thor.length, evm: who.evm.length } };
}
