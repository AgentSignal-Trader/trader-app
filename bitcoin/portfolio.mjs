/**
 * bitcoin/portfolio.mjs — what a Bitcoin address holds, in the shape of evm/portfolio.mjs
 * ({ address, chains: [{ chainId, holdings, totalUsd }], totalUsd }). Read only.
 * A failed read is the chain's `error`, never an empty balance.
 */
import { getBalance } from "./chain.mjs";
import { BTC_CHAIN_ID } from "./address.mjs";

let price = { at: 0, usd: null };
async function btcPrice(fetcher, now) {
  if (price.usd && now - price.at < 120_000) return price.usd;
  try {
    const r = await fetcher("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd", { signal: AbortSignal.timeout(10_000) });
    const usd = r.ok ? (await r.json())?.bitcoin?.usd : null;
    if (usd > 0) price = { at: now, usd };
    return usd > 0 ? usd : null;
  } catch { return null; }
}

export async function fetchBitcoinPortfolio(address, { fetcher = fetch, now = Date.now() } = {}) {
  const chain = { chainId: BTC_CHAIN_ID, address, holdings: [], totalUsd: 0, dustHidden: 0, unpricedHidden: 0, warnings: [] };
  try {
    const [held, priceUsd] = await Promise.all([getBalance(address, { fetcher }), btcPrice(fetcher, now)]);
    const amount = held.confirmed / 1e8;
    if (held.pending) chain.warnings.push(`${(held.pending / 1e8).toFixed(8)} BTC not yet in a block, not counted`);
    if (amount > 0) {
      const usdValue = priceUsd != null ? amount * priceUsd : null;
      chain.holdings.push({ chainId: BTC_CHAIN_ID, id: `${BTC_CHAIN_ID}:native`, kind: "native", contract: null, manual: false, symbol: "BTC", name: "Bitcoin", amount, priceUsd, usdValue });
      chain.totalUsd = usdValue ?? 0;
    }
  } catch (e) { chain.error = String(e?.message ?? e).split("\n")[0].slice(0, 140); }
  return { address, chains: [chain], totalUsd: chain.totalUsd };
}
