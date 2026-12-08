/**
 * cosmos/staking-view.mjs — what every listed wallet has staked, chain by chain, for the Yield page.
 *
 * Read only. One entry per chain where a wallet has a stake, rewards waiting or tokens
 * unbonding (and, for a wallet that can sign, a chain where it has something to move or swap).
 * Each wallet's line says whether the app can claim for it and, when it cannot, why.
 * A wallet or chain that could not be read is listed in `failed`, never shown as zero.
 */

import { COSMOS_CHAINS, OSMOSIS } from "./chains.mjs";
import { fetchCosmosPortfolio } from "./portfolio.mjs";
import { VAULT_COSMOS_CHAINS } from "./vault-signer.mjs";
import { canStakeOn } from "./stake.mjs";

const TTL_MS = 3 * 60_000;
const cache = new Map();
export function _clearStakingCache() { cache.clear(); }

async function cached(address, read, now) {
  const hit = cache.get(address);
  if (hit && now - hit.at < TTL_MS) return hit.data;
  const data = await read(address);
  cache.set(address, { at: now, data });
  return data;
}

/** The wallets whose Cosmos account the Yield page shows: watched addresses, Keplr-key wallets, the vault. */
export function cosmosEntries(book) {
  const all = book.flatMap(e => {
    const address = e.kind === "cosmos" || e.kind === "cosmos_key" ? e.address : e.cosmos_address;
    if (!address || e.show_on_portfolio === false) return [];
    // A Fast Vault, the one under Settings → Vultisig or a share, signs with its server. A phone vault does not here.
    const signs = e.kind === "cosmos_key" && !e.key_missing ? "key" : e.source === "vault" || (e.is_vault && e.kind === "fast_vault") ? "vault" : null;
    return [{ id: e.id, name: e.name, address, signs, ...(e.is_vault && !signs ? { phone: true } : {}) }];
  });
  // The same account listed twice is shown once, as the one that can sign.
  return all.filter((e, i) => !all.some((o, j) => j !== i && o.address === e.address && (o.signs && !e.signs || (!!o.signs === !!e.signs && j < i))));
}

const part = (h, suffix) => (h.parts ?? []).find(p => p.symbol.endsWith(suffix)) ?? null;

/**
 * @param entries from cosmosEntries()
 * @returns { chains: [...], failed: [{ wallet, chain, error }], totals: { value_usd, rewards_usd } }
 */
export async function stakingByChain(entries, { read = fetchCosmosPortfolio, now = Date.now(), fresh = false, actions = null } = {}) {
  if (fresh) for (const e of entries) cache.delete(e.address);
  const byChain = new Map(), failed = [];
  const act = actions ?? await defaultActions();
  await Promise.all(entries.map(async e => {
    let p;
    try { p = await cached(e.address, read, now); }
    catch (err) { failed.push({ wallet: e.name, chain: null, error: String(err.message).split("\n")[0].slice(0, 140) }); return; }
    const moves = e.signs ? act.movable(p, e.signs) : [], swaps = e.signs ? act.swappable(p) : [];
    for (const c of p.chains ?? []) {
      const chain = COSMOS_CHAINS.find(x => x.id === c.chainId);
      if (!chain) continue;
      if (c.error) { failed.push({ wallet: e.name, chain: chain.name, error: String(c.error).slice(0, 140) }); continue; }
      const h = (c.holdings ?? []).find(x => x.kind === "staked");
      const myMoves = moves.filter(m => m.from === chain.key), mySwaps = chain === OSMOSIS ? swaps : [];
      // Where the app can sign, a wallet with the token free can open the staking dialog even with nothing staked
      const free = (c.holdings ?? []).find(x => x.kind === "native")?.amount ?? 0;
      const can_manage = canStakeOn(chain, e.signs) && (!!h || free > 0);
      if (!h && !can_manage && !myMoves.length && !mySwaps.length) continue;
      const price = h?.priceUsd ?? null, usd = n => (price > 0 ? n * price : null);
      const staked = h?.amount ?? 0, rewards = part(h ?? {}, " rewards")?.amount ?? 0, unbonding = part(h ?? {}, " unbonding")?.amount ?? 0;
      const vaultSigns = e.signs === "vault" && !!VAULT_COSMOS_CHAINS[chain.key];
      const can_claim = rewards > 0 && ((e.signs === "key" && !!chain.sharedKey) || vaultSigns);
      const why_not = !(rewards > 0) ? null : can_claim ? null
        : e.signs === "vault" ? `The vault cannot sign on ${chain.name}`
        : e.signs === "key" ? `${chain.name} uses a different key from the one in this wallet`
        : e.phone ? "Signing on Cosmos with the phone is not built"
        : "Watched: the app holds no key for it";
      let entry = byChain.get(chain.key);
      if (!entry) byChain.set(chain.key, entry = { key: chain.key, name: chain.name, symbol: chain.symbol, price, unbonding_days: null, staked: 0, rewards: 0, unbonding: 0, value_usd: null, rewards_usd: null, validators: 0, wallets: [] });
      if (entry.price == null) entry.price = price;
      if (h?.unbondingDays) entry.unbonding_days = h.unbondingDays;
      const validators = parseInt(/^(\d+) validator/.exec(h?.note ?? "")?.[1] ?? "0");
      entry.staked += staked; entry.rewards += rewards; entry.unbonding += unbonding; entry.validators += validators;
      entry.wallets.push({ id: e.id, name: e.name, address: c.address, staked, rewards, unbonding, validators, value_usd: usd(staked + rewards + unbonding), rewards_usd: usd(rewards), can_claim, why_not, can_manage, free, moves: myMoves, swaps: mySwaps });
    }
  }));
  const chains = [...byChain.values()].map(c => {
    const priced = c.price > 0;
    return { ...c, value_usd: priced ? (c.staked + c.rewards + c.unbonding) * c.price : null, staked_usd: priced ? c.staked * c.price : null, rewards_usd: priced ? c.rewards * c.price : null,
      wallets: c.wallets.sort((a, b) => (b.value_usd ?? 0) - (a.value_usd ?? 0) || a.name.localeCompare(b.name)) };
  }).sort((a, b) => (b.value_usd ?? -1) - (a.value_usd ?? -1) || a.name.localeCompare(b.name));
  const sum = k => chains.reduce((s, c) => s + (c[k] ?? 0), 0);
  return { chains, failed, totals: { value_usd: sum("value_usd"), staked_usd: sum("staked_usd"), rewards_usd: sum("rewards_usd") } };
}

async function defaultActions() {
  const [{ movable }, { swappable }, { VAULT_COSMOS_CHAINS }] = await Promise.all([import("./ibc.mjs"), import("./swap.mjs"), import("./vault-signer.mjs")]);
  // The vault signs on fewer chains than a key does.
  return { movable: (p, signs) => movable(p, signs === "vault" ? { chains: Object.keys(VAULT_COSMOS_CHAINS) } : {}), swappable };
}
