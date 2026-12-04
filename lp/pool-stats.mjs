/**
 * lp/pool-stats.mjs — what a pool earned lately, for the "Add a pool" dialog: value locked,
 * the last 24 hours' volume, and the APR Uniswap's own pool list shows.
 *
 *   APR = volume over the last 24 hours × the pool's fee × 365 ÷ value locked
 *
 * That is Uniswap's figure and it has Uniswap's limits: it is one day stretched over a year,
 * it is the average over every position in the pool, and a position that is out of range
 * earns nothing. It is a description of yesterday, not a forecast. Shown, never used to rank
 * or recommend.
 *
 * Volume and value locked come from GeckoTerminal's public API (no key; it also knows V4
 * pools by their ID, and Robinhood Chain). One request per chain, kept five minutes. A V4
 * pool whose hook sets the fee has no fixed fee: the fee it charges at this moment is read
 * from the chain (StateView.getSlot0) and the APR says it was worked out at that fee.
 * Anything that cannot be read is null, never zero.
 */

import { parseAbi } from "viem";
import { lpChain, lpClient } from "./chains.mjs";

const API = "https://api.geckoterminal.com/api/v2/networks";
const NETWORK = { base: "base", ethereum: "eth", arbitrum: "arbitrum", robinhood: "robinhood" };
const KEEP_MS = 5 * 60_000;
const SLOT0 = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)"]);
const cache = new Map();

/** Uniswap's pool APR, in percent. `fee` in hundredths of a basis point (3000 = 0.3%). null when it cannot be worked out. */
export function poolApr(volume24Usd, tvlUsd, fee) {
  if (!(volume24Usd >= 0) || !(tvlUsd > 0) || !(fee > 0)) return null;
  return volume24Usd * (fee / 1_000_000) * 365 / tvlUsd * 100;
}

/**
 * Figures for some pools on one chain.  pools: [{ address, fee, dynamic }]
 * → { [address, lowercase]: { tvl_usd, volume24_usd, fee, fee_is_now, apr_pct } }   (a pool the source does not know is left out)
 */
export async function poolStats(chainKey, pools, deps = {}) {
  const chain = lpChain(chainKey), network = NETWORK[chain.key], now = (deps.now ?? Date.now)();
  if (!network || !pools.length) return {};
  const key = chain.key + ":" + pools.map(p => p.address.toLowerCase()).sort().join(",");
  const hit = cache.get(key);
  if (hit && now - hit.at < KEEP_MS && !deps.fetcher) return hit.stats;

  const res = await (deps.fetcher ?? fetch)(`${API}/${network}/pools/multi/${pools.slice(0, 30).map(p => p.address).join(",")}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Pool figures could not be read (HTTP ${res.status}).`);
  const seen = new Map(((await res.json()).data ?? []).map(d => [String(d.attributes?.address ?? "").toLowerCase(), d.attributes]));

  const stats = {};
  await Promise.all(pools.map(async p => {
    const a = seen.get(p.address.toLowerCase());
    if (!a) return;
    const tvl = Number(a.reserve_in_usd), vol = Number(a.volume_usd?.h24);
    let fee = p.dynamic ? null : p.fee;
    if (p.dynamic && chain.v4) {
      // The fee the hook charges right now. It moves; the APR is only as good as this reading.
      try { fee = Number((await (deps.client ?? lpClient(chain.key)).readContract({ address: chain.v4.stateView, abi: SLOT0, functionName: "getSlot0", args: [p.address] }))[3]) || null; } catch { fee = null; }
    }
    stats[p.address.toLowerCase()] = {
      tvl_usd: Number.isFinite(tvl) ? tvl : null, volume24_usd: Number.isFinite(vol) ? vol : null,
      fee, fee_is_now: !!p.dynamic && fee != null,
      apr_pct: Number.isFinite(tvl) && Number.isFinite(vol) && fee ? poolApr(vol, tvl, fee) : null,
    };
  }));
  if (!deps.fetcher) cache.set(key, { at: now, stats });
  return stats;
}
