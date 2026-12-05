/**
 * One Cosmos account across the chains in cosmos/chains.mjs. Read only: plain
 * GET requests to each chain's public REST node, nothing signed.
 *
 * Ported from toknwrks lib/cosmos/portfolio.ts, same output shape as
 * evm/portfolio.mjs ({ address, chains: [{ chainId, holdings, totalUsd }], totalUsd })
 * so the Wallets tab, the totals and the cash plan take it unchanged.
 *
 * Per chain: the native token in the wallet and staked (delegations, unclaimed
 * rewards, unbonding). On Osmosis every other token in the wallet as well,
 * named from Osmosis' own asset list and priced from its pools. toknwrks
 * showed two of those by name and hid the rest.
 *
 * Prices: Osmosis pool price first (the price a swap would get), CoinGecko as
 * the fallback for a chain token Osmosis has no quote for.
 *
 * On Osmosis also the concentrated-liquidity positions (cl-positions.mjs).
 *
 * Not read yet: Osmosis classic pool shares, and tokens other than the native one on chains other than Osmosis.
 */
import { COSMOS_CHAINS, OSMOSIS } from "./chains.mjs";
import { cosmosAddressFor } from "./address.mjs";
import { fetchClPositions } from "./cl-positions.mjs";

export const DUST_USD = 0.01;
const SQS_PRICES = "https://sqs.osmosis.zone/tokens/prices";
const ASSET_LIST = "https://raw.githubusercontent.com/osmosis-labs/assetlists/main/osmosis-1/generated/frontend/assetlist.json";
const message = e => String(e?.message ?? e).split("\n")[0].slice(0, 140);

async function getJson(fetcher, url, ms = 15_000) {
  const r = await fetcher(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** USD price of one whole token as Osmosis quotes it, keyed by denom. A denom with no quote is left out. */
export async function osmosisPrices(denoms, { fetcher = fetch } = {}) {
  const out = new Map();
  const want = [...new Set(denoms.filter(Boolean))];
  for (let i = 0; i < want.length; i += 40) {
    const batch = want.slice(i, i + 40);
    try {
      const data = await getJson(fetcher, `${SQS_PRICES}?base=${batch.map(encodeURIComponent).join(",")}`);
      for (const d of batch) {
        const p = parseFloat(Object.values(data?.[d] ?? {})[0]);
        if (Number.isFinite(p) && p > 0) out.set(d, p);
      }
    } catch { /* no quote for this batch: the fallback or "no price" applies */ }
  }
  return out;
}

async function coingeckoPrices(ids, { fetcher = fetch, key = process.env.COINGECKO_API_KEY } = {}) {
  const out = new Map();
  if (!ids.length) return out;
  try {
    const url = key
      ? `https://pro-api.coingecko.com/api/v3/simple/price?ids=${ids.join(",")}&vs_currencies=usd&x_cg_pro_api_key=${key}`
      : `https://api.coingecko.com/api/v3/simple/price?ids=${ids.join(",")}&vs_currencies=usd`;
    const data = await getJson(fetcher, url);
    for (const id of ids) if (data?.[id]?.usd > 0) out.set(id, data[id].usd);
  } catch {}
  return out;
}

// Osmosis' asset list: denom → { symbol, name, decimals }. Kept a day; it changes slowly.
let assets = { at: 0, map: null };
async function osmosisAssets(fetcher, now) {
  if (assets.map && now - assets.at < 86_400_000) return assets.map;
  const data = await getJson(fetcher, ASSET_LIST, 20_000);
  const map = new Map((data.assets ?? []).map(a => [a.coinMinimalDenom, { symbol: a.symbol, name: a.name, decimals: a.decimals }]));
  assets = { at: now, map };
  return map;
}

const sumDenom = (coins, denom) => (coins ?? []).filter(c => c.denom === denom).reduce((s, c) => s + Number(c.amount), 0);
const isPoolShare = denom => denom.startsWith("gamm/pool/");
// A full-range concentrated position also shows as a coin; the position itself is what is counted
const isClShare = denom => denom.startsWith("cl/pool/");

async function fetchChain(chain, address, { fetcher, prices, cg, now }) {
  const unit = 10 ** chain.decimals;
  const warnings = [];
  const get = path => getJson(fetcher, chain.rest + path);
  const guard = (label, work, fallback) => work.catch(e => { warnings.push(`${label}: ${message(e)}`); return fallback; });

  const [bank, delegations, rewards, unbonding, params] = await Promise.all([
    get(`/cosmos/bank/v1beta1/balances/${address}?pagination.limit=1000`),
    guard("delegations", get(`/cosmos/staking/v1beta1/delegations/${address}?pagination.limit=500`), {}),
    guard("rewards", get(`/cosmos/distribution/v1beta1/delegators/${address}/rewards`), {}),
    guard("unbonding", get(`/cosmos/staking/v1beta1/delegators/${address}/unbonding_delegations?pagination.limit=500`), {}),
    get(`/cosmos/staking/v1beta1/params`).catch(() => null),
  ]);

  const priceUsd = prices.get(chain.ibcOnOsmosis) ?? cg.get(chain.cgId) ?? null;
  const value = (amount, p) => (p != null ? amount * p : null);
  const base = { chainId: chain.id, contract: null, manual: false };
  const holdings = [];

  const liquid = sumDenom(bank.balances, chain.denom) / unit;
  if (liquid > 0) holdings.push({ ...base, id: `${chain.id}:native`, kind: "native", symbol: chain.symbol, name: `${chain.symbol} in wallet`, amount: liquid, priceUsd, usdValue: value(liquid, priceUsd) });

  const validators = delegations.delegation_responses ?? [];
  const staked = sumDenom(validators.map(d => d.balance), chain.denom) / unit;
  const pending = sumDenom(rewards.total, chain.denom) / unit;
  const leaving = (unbonding.unbonding_responses ?? []).flatMap(u => u.entries ?? []).reduce((s, e) => s + Number(e.balance), 0) / unit;
  if (staked > 0 || pending > 0 || leaving > 0) {
    const parts = [{ symbol: chain.symbol, amount: staked, usdValue: value(staked, priceUsd) }];
    if (pending > 0) parts.push({ symbol: `${chain.symbol} rewards`, amount: pending, usdValue: value(pending, priceUsd) });
    if (leaving > 0) parts.push({ symbol: `${chain.symbol} unbonding`, amount: leaving, usdValue: value(leaving, priceUsd) });
    const days = params?.params?.unbonding_time ? Math.round(parseInt(params.params.unbonding_time) / 86_400) : null;
    holdings.push({
      ...base, id: `${chain.id}:staked`, kind: "staked", symbol: chain.symbol, name: `Staked ${chain.symbol}`,
      amount: staked, priceUsd, usdValue: value(staked + pending + leaving, priceUsd),
      parts: parts.length > 1 ? parts : undefined,
      unbondingDays: days,
      note: [validators.length ? `${validators.length} validator${validators.length === 1 ? "" : "s"}` : "", days ? `${days} days to unstake` : ""].filter(Boolean).join(" · ") || undefined,
    });
  }

  let poolShares = 0, unknown = 0, error;
  if (chain.key === "osmosis") {
    const others = (bank.balances ?? []).filter(c => c.denom !== chain.denom && Number(c.amount) > 0);
    poolShares = others.filter(c => isPoolShare(c.denom)).length;
    const tokens = others.filter(c => !isPoolShare(c.denom) && !isClShare(c.denom));
    if (tokens.length) {
      const [list, tokenPrices] = await Promise.all([
        osmosisAssets(fetcher, now).catch(e => { warnings.push(`token names: ${message(e)}`); return new Map(); }),
        osmosisPrices(tokens.map(c => c.denom), { fetcher }),
      ]);
      for (const c of tokens) {
        const info = list.get(c.denom);
        if (!info) { unknown++; continue; }            // not on Osmosis' list: no name or decimals to show it by
        const amount = Number(c.amount) / 10 ** info.decimals;
        const p = tokenPrices.get(c.denom) ?? null;
        holdings.push({ ...base, id: `${chain.id}:token:${c.denom}`, kind: "token", symbol: info.symbol, name: info.name, amount, priceUsd: p, usdValue: value(amount, p) });
      }
    }
    // A failed read is the chain's error: a total without the positions must not pass as complete
    try {
      holdings.push(...await fetchClPositions(address, {
        chainId: chain.id, get,
        assets: () => osmosisAssets(fetcher, now),
        prices: denoms => osmosisPrices(denoms, { fetcher }),
      }));
    } catch (e) { error = `pool positions: ${message(e)}`; }
  } else {
    unknown = (bank.balances ?? []).filter(c => c.denom !== chain.denom && Number(c.amount) > 0).length;
  }

  const kept = holdings.filter(h => h.usdValue === null || h.usdValue >= DUST_USD);
  kept.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1));
  if (poolShares) warnings.push(`${poolShares} pool share${poolShares === 1 ? "" : "s"} not valued yet`);
  if (unknown) warnings.push(`${unknown} other token${unknown === 1 ? "" : "s"} not shown`);
  return { chainId: chain.id, address, holdings: kept, totalUsd: kept.reduce((s, h) => s + (h.usdValue ?? 0), 0), dustHidden: holdings.length - kept.length, unpricedHidden: poolShares + unknown, warnings, ...(error ? { error } : {}) };
}

/** Only the concentrated-liquidity positions of an Osmosis address (the Yield page). */
export function fetchOsmosisPositions(address, { fetcher = fetch, now = Date.now() } = {}) {
  return fetchClPositions(address, {
    chainId: OSMOSIS.id, get: path => getJson(fetcher, OSMOSIS.rest + path),
    assets: () => osmosisAssets(fetcher, now), prices: denoms => osmosisPrices(denoms, { fetcher }),
  });
}

/** Every chain `address` exists on: all shared-key chains for one of those, else only its own. */
export async function fetchCosmosPortfolio(address, { fetcher = fetch, now = Date.now() } = {}) {
  const targets = COSMOS_CHAINS.flatMap(chain => {
    const onChain = cosmosAddressFor(address, chain.prefix);
    return onChain ? [{ chain, onChain }] : [];
  });
  if (!targets.length) throw new Error("Not a Cosmos address the app can read.");
  const prices = await osmosisPrices(targets.map(t => t.chain.ibcOnOsmosis), { fetcher });
  const cg = await coingeckoPrices(targets.filter(t => !prices.has(t.chain.ibcOnOsmosis)).map(t => t.chain.cgId), { fetcher });
  const chains = await Promise.all(targets.map(({ chain, onChain }) =>
    fetchChain(chain, onChain, { fetcher, prices, cg, now }).catch(e => (
      { chainId: chain.id, address: onChain, holdings: [], totalUsd: 0, dustHidden: 0, unpricedHidden: 0, warnings: [], error: message(e) }
    ))));
  return { address, chains, totalUsd: chains.reduce((s, c) => s + c.totalUsd, 0) };
}
