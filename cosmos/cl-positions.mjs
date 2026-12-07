/**
 * Osmosis concentrated-liquidity positions of one address. Read only.
 *
 * Each position is one holding of kind "lp-cl": both tokens, plus the spread rewards and
 * incentives waiting to be claimed (forfeited incentives are not the owner's and are left out).
 */

/**
 * The price at an Osmosis tick. Ticks here are not Uniswap's: within each power of ten they are
 * equal steps (9,000,000 of them per decade when the exponent at price one is -6).
 */
export function tickToPrice(tick, exponentAtPriceOne = -6) {
  const perDecade = 9 * 10 ** -exponentAtPriceOne;
  const decade = Math.floor(tick / perDecade);
  return 10 ** decade + (tick - decade * perDecade) * 10 ** (exponentAtPriceOne + decade);
}

// range-gauge.mjs works in Uniswap ticks (price = 1.0001^tick): say the same price in those
const gaugeTick = (tick, exp) => Math.log(tickToPrice(tick, exp)) / Math.log(1.0001);

const short = denom => denom.startsWith("ibc/") ? "ibc " + denom.slice(4, 8) : denom.split("/").pop().slice(0, 10);
const coins = list => (list ?? []).filter(c => c && Number(c.amount) > 0);

/**
 * `get(path)` reads the Osmosis REST node; `assets()` is Osmosis' asset list (denom → { symbol, decimals });
 * `prices(denoms)` their USD prices.
 */
export async function fetchClPositions(address, { chainId, get, assets, prices }) {
  const found = [];
  let key = "";
  do {
    const page = await get(`/osmosis/concentratedliquidity/v1beta1/positions/${address}?pagination.limit=100${key ? `&pagination.key=${encodeURIComponent(key)}` : ""}`);
    if (!Array.isArray(page.positions)) throw new Error("the answer held no list of positions");
    found.push(...page.positions);
    key = page.pagination?.next_key ?? "";
  } while (key);
  if (!found.length) return [];

  const pools = new Map(await Promise.all([...new Set(found.map(p => p.position.pool_id))]
    .map(async id => [id, (await get(`/osmosis/poolmanager/v1beta1/pools/${id}`)).pool])));
  const lists = found.map(p => ({
    held: [p.asset0, p.asset1],
    owed: [...coins(p.claimable_spread_rewards), ...coins(p.claimable_incentives)],
  }));
  const denoms = lists.flatMap(l => [...l.held, ...l.owed]).map(c => c.denom);
  const [list, priced] = await Promise.all([assets(), prices(denoms)]);

  return found.map((p, i) => {
    const { position_id: id, pool_id: poolId, lower_tick, upper_tick } = p.position;
    const pool = pools.get(poolId);
    const part = (denom, raw, suffix = "") => {
      const info = list.get(denom);
      const amount = info ? Number(raw) / 10 ** info.decimals : null;
      const price = priced.get(denom);
      return { symbol: (info?.symbol ?? short(denom)) + suffix, amount, usdValue: amount !== null && price != null ? amount * price : amount === 0 ? 0 : null };
    };
    const { held, owed } = lists[i];
    const owedByDenom = new Map();
    for (const c of owed) owedByDenom.set(c.denom, (owedByDenom.get(c.denom) ?? 0) + Number(c.amount));
    const sides = held.map(c => part(c.denom, c.amount));
    const rewards = [...owedByDenom].map(([denom, raw]) => part(denom, raw, " rewards"));
    const parts = [...sides.filter(s => s.amount === null || s.amount > 0), ...rewards];
    const total = parts.some(x => x.usdValue === null) ? null : parts.reduce((s, x) => s + x.usdValue, 0);
    const rewardsUsd = rewards.reduce((s, x) => s + (x.usdValue ?? 0), 0);

    const exp = Number(pool.exponent_at_price_one);
    const [lo, hi, now] = [Number(lower_tick), Number(upper_tick), Number(pool.current_tick)];
    const inRange = now >= lo && now < hi;
    const symbol = held.map(c => list.get(c.denom)?.symbol ?? short(c.denom)).join("/");
    return {
      chainId, id: `${chainId}:cl:${id}`, kind: "lp-cl", contract: null, manual: false, tokenId: id, poolId: String(poolId),
      symbol, name: `Osmosis pool ${poolId} #${id}`, amount: null, priceUsd: null, usdValue: total, parts,
      range: { tickLower: gaugeTick(lo, exp), tickUpper: gaugeTick(hi, exp), currentTick: gaugeTick(now, exp), inRange },
      note: [inRange ? "In range" : "Out of range", rewardsUsd >= 0.01 ? `$${rewardsUsd.toFixed(2)} uncollected rewards` : "", total === null ? "No price for part of it" : ""].filter(Boolean).join(" · "),
    };
  });
}
