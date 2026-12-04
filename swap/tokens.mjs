/**
 * swap/tokens.mjs — the token search behind the picker.
 *
 * Beyond each network's short list (swap/assets.mjs) the picker searches:
 *   - every token SwapKit lists on the page's networks (about 9,000; region-restricted ones
 *     left out), asked of the toknwrks site, which also lays the owner's curation over the list
 *     and orders it by market cap. (With a direct SWAPKIT_API_KEY the list is built here instead,
 *     from SwapKit's per-provider GET /tokens, uncurated.)
 *   - on Osmosis, Osmosis' own asset list (no key);
 *   - on Ethereum, Base and Robinhood Chain, an ERC-20 pasted by its contract address,
 *     whose symbol and decimals are read from the chain.
 * Both lists are kept in memory for a day. Ported from toknwrks lib/swap/token-index.ts,
 * without its curation and market-cap ordering (that lives in the site's database).
 *
 * Being listed is not a route: many pairs quote "No routes found".
 */

import { parseAbi } from "viem";
import { getChain, evmClient } from "./chains.mjs";
import { assetsOn, assetFromSwapkit, assetIdForSwapkit, cleanAsset, registerAssets } from "./assets.mjs";
import { swapkitGet, swapkitDirect, siteTokens } from "./apis.mjs";

const DAY_MS = 86_400_000, MAX_RESULTS = 60;
const OSMOSIS_LIST = "https://raw.githubusercontent.com/osmosis-labs/assetlists/main/osmosis-1/generated/frontend/assetlist.json";
let swapkitIndex = null, osmosisIndex = null;

function swapkitTokens(deps) {
  if (swapkitIndex && Date.now() - swapkitIndex.at < DAY_MS) return swapkitIndex.all;
  const all = (async () => {
    const providers = await swapkitGet("/providers", deps);
    const byChain = new Map(), seen = new Set();
    await Promise.all(providers.map(async ({ provider }) => {
      try {
        const { tokens = [] } = await swapkitGet(`/tokens?provider=${encodeURIComponent(provider)}`, deps);
        for (const t of tokens) {
          if (t.geoBlockRule || typeof t.decimals !== "number") continue;
          const id = assetIdForSwapkit(t.identifier);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const asset = assetFromSwapkit(t);
          if (!asset) continue;
          const key = asset.chain;
          byChain.set(key, [...(byChain.get(key) ?? []), { ...asset, address: t.address }]);
        }
      } catch { /* one provider's list missing only narrows the search */ }
    }));
    if (seen.size === 0) throw new Error("SwapKit returned no token lists.");
    for (const list of byChain.values()) list.sort((a, b) => a.symbol.toLowerCase().localeCompare(b.symbol.toLowerCase()));
    return byChain;
  })();
  swapkitIndex = { at: Date.now(), all };
  all.catch(() => { if (swapkitIndex?.all === all) swapkitIndex = null; });       // a failed build is not kept
  return all;
}

function osmosisTokens({ fetcher = fetch } = {}) {
  if (osmosisIndex && Date.now() - osmosisIndex.at < DAY_MS) return osmosisIndex.all;
  const all = (async () => {
    const r = await fetcher(OSMOSIS_LIST, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`Osmosis' token list could not be read (HTTP ${r.status}).`);
    const list = (await r.json()).assets ?? [];
    return list.filter(a => a.coinMinimalDenom && typeof a.decimals === "number" && !a.preview && !a.unlisted && !a.disabled)
      .map(a => cleanAsset({ id: `osmosis:${a.coinMinimalDenom}`, chain: "osmosis", symbol: a.symbol, name: a.name, decimals: a.decimals, logoURI: a.logoURIs?.png ?? a.logoURIs?.svg }))
      .filter(Boolean);
  })();
  osmosisIndex = { at: Date.now(), all };
  all.catch(() => { if (osmosisIndex?.all === all) osmosisIndex = null; });
  return all;
}

/** What Osmosis' list says about one denom: { symbol, decimals, … } or null. */
export async function osmosisAsset(denom, deps) { return (await osmosisTokens(deps)).find(a => a.denom === denom) ?? null; }

const ERC20 = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)"]);
async function erc20ByAddress(chain, address, deps = {}) {
  const client = deps.client ?? evmClient(chain.key);
  try {
    const [symbol, decimals, name] = await Promise.all([
      client.readContract({ address, abi: ERC20, functionName: "symbol" }),
      client.readContract({ address, abi: ERC20, functionName: "decimals" }),
      client.readContract({ address, abi: ERC20, functionName: "name" }).catch(() => ""),
    ]);
    return cleanAsset({ id: `${chain.key}:${address.toLowerCase()}`, chain: chain.key, symbol, name: name || symbol, decimals: Number(decimals) });
  } catch { return null; }
}

function match(list, query) {
  const q = query.trim().toLowerCase();
  if (!q) return list.slice(0, MAX_RESULTS);
  // Exact symbol, symbol prefix, then anything in symbol or name. An address or denom must match whole.
  const tiers = [[], [], []];
  for (const t of list) {
    const symbol = t.symbol.toLowerCase(), ref = (t.evm?.address ?? t.denom ?? t.mint ?? "").toLowerCase();
    if (symbol === q || ref === q) tiers[0].push(t);
    else if (symbol.startsWith(q)) tiers[1].push(t);
    else if (symbol.includes(q) || t.name?.toLowerCase().includes(q)) tiers[2].push(t);
  }
  return tiers.flat().slice(0, MAX_RESULTS);
}

/**
 * Tokens on a network matching a search, the short list first.
 * → { tokens: [asset], note }   note says what could not be searched (no key, a list that failed).
 */
export async function searchTokens(chainKey, query = "", deps = {}) {
  const chain = getChain(chainKey), short = assetsOn(chain.key);
  const q = String(query).trim();
  let more = [], note = null;
  try {
    if (chain.key === "osmosis") more = await osmosisTokens(deps);
    else if (chain.swapkitCode && swapkitDirect(deps.env)) more = (await swapkitTokens(deps)).get(chain.key) ?? [];
    else if (chain.swapkitCode) more = (await (deps.siteTokens ?? siteTokens)(chain.key, q, deps)).map(t => {
      const a = assetFromSwapkit(t);
      // A token the owner added by hand on the site is not one SwapKit lists: only Uniswap can trade it.
      return a && t.unlisted && a.swapkit === t.identifier ? { ...a, swapkit: undefined } : a;
    }).filter(Boolean);
  } catch (e) { note = `The token list could not be read (${String(e.message).slice(0, 120)}). ${chain.uniswap ? "Paste a token's contract address to add one." : "Only the short list is shown."}`; }
  const ids = new Set(short.map(a => a.id));
  let tokens = match([...short, ...more.filter(a => !ids.has(a.id))], q);
  // A pasted contract on a chain Uniswap trades: read it from the chain.
  if (!tokens.length && chain.uniswap && /^0x[0-9a-fA-F]{40}$/.test(q)) {
    const a = await erc20ByAddress(chain, q, deps);
    if (a) tokens = [a];
  }
  registerAssets(tokens);
  return { tokens, note };
}

export function _clearTokenCaches() { swapkitIndex = null; osmosisIndex = null; }
