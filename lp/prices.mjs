/**
 * lp/prices.mjs — dollar prices for a position's tokens, for showing and for the history.
 * Never used to decide what a transaction may do: limits come from the pool's own price.
 * A token with no price is left out; callers show "no price", never $0.
 */

import { lpChain, NATIVE } from "./chains.mjs";

const LLAMA = { base: "base", ethereum: "ethereum", arbitrum: "arbitrum" };

/** → { [lowercase address]: usd }. The zero address is ETH. Fails soft to {}. */
export async function usdPrices(chainKey, addresses) {
  const chain = lpChain(chainKey);
  const wanted = [...new Set(addresses.filter(Boolean).map(a => a.toLowerCase()))];
  const out = {};
  try {
    const { getEvmChain } = await import("../evm/chains.mjs");
    const evm = getEvmChain(chain.id);
    if (evm && process.env.ALCHEMY_API_KEY) {
      const { fetchTokenPrices } = await import("../evm/prices.mjs");
      const got = await fetchTokenPrices(evm, wanted, { minConfidence: 0, dexFallback: true });
      for (const [a, p] of Object.entries(got)) if (p?.price > 0) out[a.toLowerCase()] = p.price;
      return out;
    }
    const prefix = LLAMA[chain.key];
    if (!prefix) return out;
    const real = a => (a === NATIVE ? chain.weth.toLowerCase() : a);
    const res = await fetch(`https://coins.llama.fi/prices/current/${[...new Set(wanted.map(real))].map(a => `${prefix}:${a}`).join(",")}`);
    if (!res.ok) return out;
    const coins = (await res.json()).coins ?? {};
    for (const a of wanted) { const p = coins[`${prefix}:${real(a)}`]?.price; if (p > 0) out[a] = p; }
  } catch { /* no prices: amounts are still shown */ }
  return out;
}
