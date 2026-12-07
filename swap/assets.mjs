/**
 * swap/assets.mjs — what can be swapped: the short list each network opens with, the
 * tokens found by search, and the legs of an EVM trade.
 *
 * Ported from toknwrks lib/swap/assets.ts and lib/evm/swap-tokens.ts (types removed).
 * Keep the two in step. Every EVM address was read on chain there (2026-11-27); the
 * Robinhood stock tokens are the contracts in Robinhood's own registry, and a token
 * with the same ticker at another address on that chain is not one.
 *
 * An asset: { id: "<chain>:<address | denom | mint | ticker>", chain, symbol, name, decimals,
 *             logoURI?, evm?: { chainId, address, bridgeAs? }, denom?, mint?, swapkit?, stock? }
 */

import { CHAINS, getChain } from "./chains.mjs";

export const NATIVE_TOKEN = "0x0000000000000000000000000000000000000000";

/** The owner's choice (2026-12-03): 0.25% on every swap (0.1% until 2026-12-07), charged once per trade. */
export const SWAP_FEE_BIPS = 25;
/** Where the fee goes. EVM: Uniswap's integrator fee. Osmosis: a send in the swap's transaction. SwapKit pays whoever its API key names. */
export const FEE_RECIPIENT = { evm: "0xad7c24dd1b018507f64032e917d683ca299de973", osmosis: "osmo1z0alvng32gen32s64dhd7da0ju342t2pf9hcma", solana: "62MH6ZgdvukevhJeSjWquaeevnn8hBkYwwwRAw7cis9m" };

const SQUID = "https://raw.githubusercontent.com/0xsquid/assets/main/images";
const SK_LOGOS = "https://tokens.swapkit.dev/images";
const LOGO = { ETH: `${SQUID}/tokens/eth.svg`, WETH: `${SQUID}/tokens/weth.svg`, USDC: `${SQUID}/tokens/usdc.svg`, USDT: `${SQUID}/tokens/usdt.svg`, WBTC: `${SQUID}/tokens/wbtc.svg`, cbBTC: `${SQUID}/tokens/cbbtc.svg`, USDG: "https://s2.coinmarketcap.com/static/img/coins/64x64/33793.png" };

const token = (chainId, symbol, name, address, decimals, extra = {}) => ({ chainId, symbol, name, decimals, address: address.toLowerCase(), logoURI: LOGO[symbol], ...extra });
const eth = chainId => token(chainId, "ETH", "Ether", NATIVE_TOKEN, 18, { bridgeAs: "eth" });

// Ticker, company, contract on Robinhood Chain (4663). All 18 decimals.
const ROBINHOOD_STOCKS = [
  ["AAPL", "Apple", "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9"], ["ADBE", "Adobe", "0x232B8ed6377BE97813853B0Ac104c4Cda8378d1B"],
  ["AMD", "AMD", "0x86923f96303D656E4aa86D9d42D1e57ad2023fdC"], ["AMZN", "Amazon", "0x12f190a9F9d7D37a250758b26824B97CE941bF54"],
  ["ASML", "ASML", "0x47F93d52cBeC7C6D2CfC080e154002370a60dAEA"], ["BABA", "Alibaba", "0xad25Ac6C84D497db898fa1E8387bf6Af3532a1c4"],
  ["COST", "Costco", "0x4EA005168D7F09a7A0Ba9D1DEf21a479950E44C2"], ["CRM", "Salesforce", "0xd95B44124e475743a7589e68F3D74008A5536D44"],
  ["GE", "GE", "0x63b814DDBd6BF339f25Fed8c36158a008D5B373e"], ["GOOGL", "Alphabet", "0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3"],
  ["IBM", "IBM", "0x980dcf6766FA79f5Cf0c4AAdb3ab477ff15a9619"], ["INTC", "Intel", "0xc72b96e0E48ecd4DC75E1e45396e26300BC39681"],
  ["JNJ", "Johnson & Johnson", "0x03DfbBE0AC4E7bCDaFd08eD41A400326B77D8c80"], ["LLY", "Eli Lilly", "0x8005d266423c7ea827372c9c864491e5786600ea"],
  ["META", "Meta", "0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35"], ["MSFT", "Microsoft", "0xe93237C50D904957Cf27E7B1133b510C669c2e74"],
  ["MU", "Micron", "0xfF080c8ce2E5feadaCa0Da81314Ae59D232d4afD"], ["NVDA", "NVIDIA", "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC"],
  ["PLTR", "Palantir", "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A"], ["QQQ", "Invesco QQQ", "0xD5f3879160bc7c32ebb4dC785F8a4F505888de68"],
  ["SGOV", "iShares 0-3 Month Treasury", "0x92FD66527192E3e61d4DDd13322Aa222DE86F9B5"], ["SPY", "SPDR S&P 500", "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C"],
  ["TSLA", "Tesla", "0x322F0929c4625eD5bAd873c95208D54E1c003b2d"], ["TSM", "TSMC", "0x58FfE4a942d3885bAa22D7520691F611EF09e7AA"],
];

/** The EVM tokens Uniswap's Trading API trades for us. Listed order is picker order: native, dollar, the rest. */
export const SWAP_TOKENS = [
  eth(1),
  token(1, "USDC", "USD Coin", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6, { bridgeAs: "usd" }),
  token(1, "USDT", "Tether", "0xdAC17F958D2ee523a2206206994597C13D831ec7", 6),
  token(1, "WETH", "Wrapped Ether", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", 18),
  token(1, "WBTC", "Wrapped Bitcoin", "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", 8),
  token(1, "cbBTC", "Coinbase Wrapped BTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8),
  eth(8453),
  token(8453, "USDC", "USD Coin", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6, { bridgeAs: "usd" }),
  token(8453, "USDT", "Tether", "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", 6),
  token(8453, "WETH", "Wrapped Ether", "0x4200000000000000000000000000000000000006", 18),
  token(8453, "cbBTC", "Coinbase Wrapped BTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8),
  eth(42161),
  token(42161, "USDC", "USD Coin", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6, { bridgeAs: "usd" }),
  // Calls itself "USD₮0" on chain; shown as USDT.
  token(42161, "USDT", "Tether", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", 6),
  token(42161, "WETH", "Wrapped Ether", "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", 18),
  token(42161, "WBTC", "Wrapped Bitcoin", "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", 8),
  token(42161, "ARB", "Arbitrum", "0x912CE59144191C1204E64559FE8253a0e49E6548", 18),
  eth(4663),
  // Robinhood Chain's dollar is USDG (Global Dollar), not USDC.
  token(4663, "USDG", "Global Dollar", "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", 6, { bridgeAs: "usd" }),
  token(4663, "WETH", "Wrapped Ether", "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", 18),
  ...ROBINHOOD_STOCKS.map(([symbol, name, address]) => token(4663, symbol, name, address, 18, { stock: true, logoURI: `https://financialmodelingprep.com/image-stock/${symbol}.png` })),
];

const bridgeAsset = (chainId, kind) => SWAP_TOKENS.find(t => t.chainId === chainId && t.bridgeAs === kind);

/**
 * The legs that turn `from` into `to` through the Trading API, which quotes a same-chain
 * swap, or a bridge of one asset class (ETH to ETH, dollar to dollar). A mixed cross-chain
 * trade is chained: up to swap, bridge, swap. When the destination token is itself
 * bridgeable the swap happens on the source chain, where the wallet already has gas.
 * The fee rides on the first swap leg only; a pure bridge carries none.
 * → [{ kind: "swap" | "bridge", tokenIn, tokenOut, fee }]
 */
export function buildSwapLegs(from, to) {
  const legs = [];
  if (from.chainId === to.chainId) {
    if (from.address !== to.address) legs.push({ kind: "swap", tokenIn: from, tokenOut: to });
  } else {
    const medium = to.bridgeAs ?? from.bridgeAs ?? "usd";
    const sourceSide = bridgeAsset(from.chainId, medium), destSide = bridgeAsset(to.chainId, medium);
    if (!sourceSide || !destSide) throw new Error("There is no bridge between these two networks here.");
    if (from.address !== sourceSide.address) legs.push({ kind: "swap", tokenIn: from, tokenOut: sourceSide });
    legs.push({ kind: "bridge", tokenIn: sourceSide, tokenOut: destSide });
    if (to.address !== destSide.address) legs.push({ kind: "swap", tokenIn: destSide, tokenOut: to });
  }
  const feeLeg = legs.findIndex(l => l.kind === "swap");
  return legs.map((l, i) => ({ ...l, fee: i === feeLeg }));
}

// The Robinhood stocks SwapKit did not list when checked against GET /tokens on 2026-11-27.
const SWAPKIT_UNLISTED = new Set(["ADBE", "ASML", "BABA", "CRM", "GE", "IBM", "INTC", "JNJ", "LLY", "SGOV"]);
const evmChain = chainId => CHAINS.find(c => c.evmChainId === chainId);
const swapkitIdOf = t => {
  const prefix = evmChain(t.chainId)?.swapkitCode;
  if (!prefix || (t.stock && SWAPKIT_UNLISTED.has(t.symbol))) return undefined;
  return t.address === NATIVE_TOKEN ? `${prefix}.${t.symbol}` : `${prefix}.${t.symbol}-${t.address}`;
};

const SOLANA_TOKENS = [
  { symbol: "SOL", name: "Solana", decimals: 9 },
  { symbol: "USDC", name: "USD Coin", decimals: 6, mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  { symbol: "USDT", name: "Tether USD", decimals: 6, mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
];
// Osmosis opens on these; every other listed token is found by search (swap/osmosis-list.mjs).
const OSMOSIS_FIRST = [
  { symbol: "OSMO", name: "Osmosis", decimals: 6, denom: "uosmo", logoURI: `${SQUID}/tokens/osmo.svg` },
  { symbol: "USDC", name: "USDC (Noble)", decimals: 6, denom: "ibc/498A0751C798A0D9A389AA3691123DADA57DAA4FE165D5C75894505B876BA6E4", logoURI: LOGO.USDC },
  { symbol: "ATOM", name: "Cosmos Hub", decimals: 6, denom: "ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2", logoURI: `${SQUID}/tokens/atom.svg` },
];

export const ASSETS = [
  ...SWAP_TOKENS.map(t => {
    const c = evmChain(t.chainId);
    return { id: `${c.key}:${t.address}`, chain: c.key, symbol: t.symbol, name: t.name, decimals: t.decimals, logoURI: t.logoURI, stock: t.stock, evm: t, swapkit: swapkitIdOf(t) };
  }),
  // Native coins of the networks only SwapKit serves, so each has a token to open on.
  ...CHAINS.filter(c => c.kind === "evm" && !c.uniswap).map(c => {
    const swapkit = `${c.swapkitCode}.${c.native}`, logoURI = `${SK_LOGOS}/${swapkit.toLowerCase()}.png`;
    return { id: `${c.key}:${NATIVE_TOKEN}`, chain: c.key, symbol: c.native, name: c.nativeName, decimals: 18, logoURI, evm: { chainId: c.evmChainId, address: NATIVE_TOKEN, symbol: c.native, name: c.nativeName, decimals: 18, logoURI }, swapkit };
  }),
  { id: "cosmoshub:uatom", chain: "cosmoshub", symbol: "ATOM", name: "Cosmos Hub", decimals: 6, logoURI: `${SQUID}/tokens/atom.svg`, denom: "uatom", swapkit: "GAIA.ATOM" },
  ...OSMOSIS_FIRST.map(t => ({ id: `osmosis:${t.denom}`, chain: "osmosis", ...t })),
  { id: "bitcoin:btc", chain: "bitcoin", symbol: "BTC", name: "Bitcoin", decimals: 8, logoURI: `${SK_LOGOS}/btc.btc.png`, swapkit: "BTC.BTC" },
  ...SOLANA_TOKENS.map(t => {
    const swapkit = t.mint ? `SOL.${t.symbol}-${t.mint}` : `SOL.${t.symbol}`;
    return { id: `solana:${t.mint ?? "sol"}`, chain: "solana", symbol: t.symbol, name: t.name, decimals: t.decimals, logoURI: `${SK_LOGOS}/${swapkit.toLowerCase()}.png`, mint: t.mint, swapkit };
  }),
  ...[["dogecoin", "DOGE", "Dogecoin"], ["litecoin", "LTC", "Litecoin"], ["bitcoincash", "BCH", "Bitcoin Cash"]].map(([chain, symbol, name]) =>
    ({ id: `${chain}:${symbol.toLowerCase()}`, chain, symbol, name, decimals: 8, logoURI: `${SK_LOGOS}/${symbol.toLowerCase()}.${symbol.toLowerCase()}.png`, swapkit: `${symbol}.${symbol}` })),
];

const listed = new Map(ASSETS.map(a => [a.id, a]));
const found = new Map();           // tokens met through search or a saved swap; lives as long as the process

export const assetsOn = chain => ASSETS.filter(a => a.chain === chain);
/** Makes assets from outside the short list known to findAsset. The short list always wins. */
export function registerAssets(assets) { for (const a of assets ?? []) if (a?.id && !listed.has(a.id) && cleanAsset(a)) found.set(a.id, cleanAsset(a)); }
export const findAsset = id => listed.get(id) ?? found.get(id) ?? null;
export const assetForEvmToken = t => findAsset(`${evmChain(t.chainId).key}:${t.address}`) ?? { id: `${evmChain(t.chainId).key}:${t.address}`, chain: evmChain(t.chainId).key, symbol: t.symbol, name: t.name, decimals: t.decimals, evm: t };
export const findAssetBySwapkit = id => { const want = String(id).toLowerCase(), m = a => a.swapkit?.toLowerCase() === want; return ASSETS.find(m) ?? [...found.values()].find(m) ?? null; };

/**
 * An asset that came from outside this file (a search answer the page sends back, a saved
 * swap) rebuilt from its plain facts, or null when they do not hang together. Nothing the
 * page sends is trusted for more than: which chain, which address/denom/mint, how many decimals.
 */
export function cleanAsset(a) {
  try {
    const chain = getChain(a.chain), ref = String(a.id).slice(String(a.id).indexOf(":") + 1);
    const decimals = Number(a.decimals);
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
    const base = { id: `${chain.key}:${ref}`, chain: chain.key, symbol: String(a.symbol ?? "?").slice(0, 24), name: String(a.name ?? a.symbol ?? "").slice(0, 80), decimals, logoURI: /^https:\/\//.test(a.logoURI ?? "") ? a.logoURI : undefined, swapkit: typeof a.swapkit === "string" && /^[A-Z0-9]+\.[\w.$-]+$/i.test(a.swapkit) ? a.swapkit : undefined };
    if (chain.kind === "evm") {
      if (!/^0x[0-9a-f]{40}$/.test(ref)) return null;
      return { ...base, evm: { chainId: chain.evmChainId, address: ref, symbol: base.symbol, name: base.name, decimals } };
    }
    if (chain.kind === "cosmos") return /^[\w/.:-]{2,128}$/.test(ref) ? { ...base, denom: ref } : null;
    if (chain.kind === "solana") return ref === "sol" ? base : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ref) ? { ...base, mint: ref } : null;
    return listed.get(base.id) ?? null;                    // a deposit chain has only its own coin
  } catch { return null; }
}

const chainByCode = new Map(CHAINS.filter(c => c.swapkitCode).map(c => [c.swapkitCode, c]));
const NATIVE_REF = { BTC: "btc", SOL: "sol", DOGE: "doge", LTC: "ltc", BCH: "bch", GAIA: "uatom" };

/** The page's id for a SwapKit identifier (`BASE.USDC-0x…` → `base:0x…`), or undefined on a network the page lacks. */
export function assetIdForSwapkit(identifier) {
  const dot = identifier.indexOf("."), chain = chainByCode.get(identifier.slice(0, dot));
  if (!chain) return undefined;
  const dash = identifier.lastIndexOf("-");           // the address follows the last dash; a ticker may hold dashes of its own
  if (chain.kind === "evm") return `${chain.key}:${dash < 0 ? NATIVE_TOKEN : identifier.slice(dash + 1).toLowerCase()}`;
  if (dash >= 0) return chain.kind === "solana" ? `${chain.key}:${identifier.slice(dash + 1)}` : undefined;
  const native = NATIVE_REF[chain.swapkitCode];
  return native ? `${chain.key}:${native}` : undefined;
}

/** A token as SwapKit's GET /tokens describes it, as an asset. Undefined when the page cannot offer it. */
export function assetFromSwapkit(t) {
  const id = assetIdForSwapkit(t.identifier);
  if (!id) return undefined;
  if (listed.has(id)) return listed.get(id);
  const symbol = t.ticker ?? t.identifier.slice(t.identifier.indexOf(".") + 1).split("-")[0];
  return cleanAsset({ id, chain: id.slice(0, id.indexOf(":")), symbol, name: t.name || symbol, decimals: t.decimals, logoURI: t.logoURI, swapkit: t.identifier }) ?? undefined;
}

/** First pick for a chain: its dollar, else its first listed asset. */
export function defaultAsset(chain, exclude) {
  const list = assetsOn(chain).filter(a => a.id !== exclude);
  return list.find(a => a.evm?.bridgeAs === "usd" || a.symbol === "USDC") ?? list[0];
}
export const isNative = a => !!a.evm && a.evm.address === NATIVE_TOKEN;

/** "1.5" → 1500000n for 6 decimals. Throws on anything that is not a plain positive number. */
export function toUnits(text, decimals) {
  const s = String(text ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("Enter an amount as a plain number.");
  const [i, f = ""] = s.split(".");
  if (f.length > decimals && /[1-9]/.test(f.slice(decimals))) throw new Error(`That is more decimal places than this token has (${decimals}).`);
  return BigInt(i + f.slice(0, decimals).padEnd(decimals, "0"));
}
export function fromUnits(raw, decimals) {
  const s = BigInt(raw).toString().padStart(decimals + 1, "0");
  const i = s.slice(0, s.length - decimals), f = s.slice(s.length - decimals).replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
}
export const fmtAmount = (raw, decimals, maxFrac = 6) => Number(fromUnits(raw, decimals)).toLocaleString("en-US", { maximumFractionDigits: maxFrac });
