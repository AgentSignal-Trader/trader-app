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

/**
 * The same figures for the pools of another venue (lp/suggested.mjs OTHER_POOLS), each from the venue itself.
 *   raydium   api-v3.raydium.io: value locked, a day's volume, and the fee APR Raydium's own pool list shows (a day stretched over a year)
 *   osmosis   Osmosis' router (SQS): value locked, and the swap-fee APR as Osmosis shows it for a concentrated pool: a RANGE
 *             (a position over the whole range earns the low end, a narrow one round the price the high end)
 * → { [address, lowercase]: { tvl_usd, volume24_usd, apr_pct, apr_low, apr_high } }   Anything not read is null, never zero.
 */
export async function venueStats(venue, pools, deps = {}) {
  const now = (deps.now ?? Date.now)(), key = venue + ":" + pools.map(p => p.address).join(","), hit = cache.get(key);
  if (hit && now - hit.at < KEEP_MS && !deps.fetcher) return hit.stats;
  const get = async url => {
    const res = await (deps.fetcher ?? fetch)(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Pool figures could not be read (HTTP ${res.status}).`);
    return res.json();
  };
  const n = v => (Number.isFinite(Number(v)) && v != null && v !== "" ? Number(v) : null), stats = {};
  if (venue === "raydium") {
    for (const p of (await get(`https://api-v3.raydium.io/pools/info/ids?ids=${pools.map(x => x.address).join(",")}`)).data ?? []) {
      if (!p?.id) continue;
      stats[p.id.toLowerCase()] = { tvl_usd: n(p.tvl), volume24_usd: n(p.day?.volume), apr_pct: n(p.day?.feeApr), apr_low: null, apr_high: null };
    }
  } else if (venue === "osmosis") {
    for (const p of await get(`https://sqs.osmosis.zone/pools?IDs=${pools.map(x => x.address).join(",")}&with_market_incentives=true`)) {
      const id = p?.chain_model?.id, apr = p?.apr_data?.swap_fees ?? {};
      if (id == null) continue;
      stats[String(id)] = { tvl_usd: n(p.liquidity_cap), volume24_usd: null, apr_pct: null, apr_low: n(apr.lower), apr_high: n(apr.upper) };
    }
  } else return {};
  if (!deps.fetcher) cache.set(key, { at: now, stats });
  return stats;
}
