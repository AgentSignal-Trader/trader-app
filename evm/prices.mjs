// Ported from toknwrks lib/evm/prices.ts (types removed, logic unchanged) on 2026-11-27.
// The same reader backs toknwrks' /defi/multiwallet/portfolio page: keep the two in step.

export const NATIVE_ADDRESS = '0x0000000000000000000000000000000000000000';

/** Llama prices below this are thin-liquidity guesses; spam tokens live there. */
const MIN_LLAMA_CONFIDENCE = 0.5;
const LLAMA_CHUNK = 80;
const ALCHEMY_CHUNK = 25;
/** Cap on Alchemy fallback lookups per call, so a spam-filled wallet cannot fan out forever. */
const ALCHEMY_MAX = 200;
const DEX_CHUNK = 30;
const DEX_MAX = 150;
/** Pool liquidity (USD) a DexScreener price needs before a token the user did not add is shown. */
const DEX_MIN_LIQUIDITY = 2500;
const GECKO_CHUNK = 30;
const GECKO_MAX = 60;

function chunk(items, size) {
    const out = [];
    for (let i = 0; i < items.length; i += size)
        out.push(items.slice(i, i + size));
    return out;
}

async function fetchLlama(chain, addresses, minConfidence) {
    const out = {};
    await Promise.all(chunk(addresses, LLAMA_CHUNK).map(async (group) => {
        try {
            const keys = group.map((a) => `${chain.llamaPrefix}:${a}`).join(',');
            const res = await fetch(`https://coins.llama.fi/prices/current/${keys}`, { next: { revalidate: 60 } });
            if (!res.ok)
                return;
            const data = await res.json();
            const coins = data.coins ?? {};
            for (const [key, coin] of Object.entries(coins)) {
                if (typeof coin.price !== 'number' || !(coin.price > 0))
                    continue;
                if ((coin.confidence ?? 0) < minConfidence)
                    continue;
                const addr = key.slice(key.indexOf(':') + 1).toLowerCase();
                out[addr] = { price: coin.price, symbol: coin.symbol, decimals: coin.decimals, source: 'llama' };
            }
        }
        catch {
            // best-effort: a failed chunk just leaves those tokens unpriced
        }
    }));
    return out;
}

async function fetchAlchemy(chain, addresses) {
    const out = {};
    await Promise.all(chunk(addresses.slice(0, ALCHEMY_MAX), ALCHEMY_CHUNK).map(async (group) => {
        try {
            const res = await fetch(`https://api.g.alchemy.com/prices/v1/${process.env.ALCHEMY_API_KEY}/tokens/by-address`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    addresses: group.map((address) => ({ network: chain.alchemyNetwork, address })),
                }),
                next: { revalidate: 60 },
            });
            if (!res.ok)
                return;
            const data = await res.json();
            const rows = data.data ?? [];
            for (const row of rows) {
                const usd = row.prices?.find((p) => p.currency === 'usd');
                const price = usd ? parseFloat(usd.value) : NaN;
                if (Number.isFinite(price) && price > 0)
                    out[row.address.toLowerCase()] = { price, source: 'alchemy' };
            }
        }
        catch {
            // best-effort
        }
    }));
    return out;
}

async function fetchDexScreener(chain, addresses, minLiquidity) {
    const best = {};
    // Second choice: pools that list the token as the quote side (USD per quote = base USD / base price in quote).
    const asQuote = {};
    const wanted = new Set(addresses);
    await Promise.all(chunk(addresses.slice(0, DEX_MAX), DEX_CHUNK).map(async (group) => {
        try {
            const res = await fetch(`https://api.dexscreener.com/tokens/v1/${chain.dexscreenerSlug}/${group.join(',')}`, { next: { revalidate: 60 }, signal: AbortSignal.timeout(8000) });
            if (!res.ok)
                return;
            const pairs = await res.json();
            if (!Array.isArray(pairs))
                return;
            for (const pair of pairs) {
                const addr = String(pair?.baseToken?.address ?? '').toLowerCase();
                const price = Number(pair?.priceUsd);
                const liquidity = Number(pair?.liquidity?.usd ?? 0);
                if (!(price > 0) || liquidity < minLiquidity)
                    continue;
                if (addr && (!best[addr] || liquidity > best[addr].liquidity)) {
                    best[addr] = { price, liquidity, symbol: pair.baseToken?.symbol };
                }
                const quote = String(pair?.quoteToken?.address ?? '').toLowerCase();
                const perQuote = Number(pair?.priceNative);
                if (wanted.has(quote) && perQuote > 0 && (!asQuote[quote] || liquidity > asQuote[quote].liquidity)) {
                    asQuote[quote] = { price: price / perQuote, liquidity, symbol: pair.quoteToken?.symbol };
                }
            }
        }
        catch {
            // best-effort
        }
    }));
    for (const [addr, v] of Object.entries(asQuote))
        if (!best[addr])
            best[addr] = v;
    return Object.fromEntries(Object.entries(best).map(([addr, v]) => [addr, { price: v.price, symbol: v.symbol, source: 'dex' }]));
}

async function fetchGeckoOnchain(chain, addresses) {
    const key = process.env.COINGECKO_API_KEY;
    const out = {};
    if (!key)
        return out;
    await Promise.all(chunk(addresses.slice(0, GECKO_MAX), GECKO_CHUNK).map(async (group) => {
        try {
            const res = await fetch(`https://api.coingecko.com/api/v3/onchain/simple/networks/${chain.geckoNetwork}/token_price/${group.join(',')}`, { headers: { 'x-cg-demo-api-key': key }, next: { revalidate: 120 } });
            if (!res.ok)
                return;
            const data = await res.json();
            const quotes = data.data?.attributes?.token_prices ?? {};
            for (const [addr, value] of Object.entries(quotes)) {
                const price = value ? parseFloat(value) : NaN;
                if (Number.isFinite(price) && price > 0)
                    out[addr.toLowerCase()] = { price, source: 'dex' };
            }
        }
        catch {
            // best-effort
        }
    }));
    return out;
}

/**
 * USD prices keyed by lowercase token address. The zero address stands for
 * native ETH and is priced as the chain's wrapped native token.
 *
 * `alchemyFallback` defaults to the chain's setting; pass true for tokens the
 * user added by hand, where one extra lookup is always worth it. `minConfidence`
 * overrides the Llama confidence floor (0 keeps every quote).
 *
 * DexScreener runs with a liquidity floor on chains flagged `alchemyPriceFallback`.
 * `dexFallback` runs it on every chain with no floor, then CoinGecko on-chain as
 * a last resort; thin pools give soft prices, so only ask for tokens the user
 * vouched for (added by hand, or chose to LP).
 */
export async function fetchTokenPrices(chain, addresses, opts = {}) {
    const wanted = [...new Set(addresses.map((a) => a.toLowerCase()))];
    if (wanted.length === 0)
        return {};

    const wantsNative = wanted.includes(NATIVE_ADDRESS);
    const lookups = [
        ...new Set(wanted.filter((a) => a !== NATIVE_ADDRESS).concat(wantsNative ? [chain.wrappedNative] : [])),
    ];

    const prices = await fetchLlama(chain, lookups, opts.minConfidence ?? MIN_LLAMA_CONFIDENCE);

    if (opts.alchemyFallback ?? chain.alchemyPriceFallback) {
        const missing = lookups.filter((a) => !prices[a]);
        if (missing.length > 0)
            Object.assign(prices, await fetchAlchemy(chain, missing));
    }

    const dexFloor = opts.dexFallback ? 0 : chain.alchemyPriceFallback ? DEX_MIN_LIQUIDITY : null;
    if (dexFloor !== null) {
        const missing = lookups.filter((a) => !prices[a]);
        if (missing.length > 0)
            Object.assign(prices, await fetchDexScreener(chain, missing, dexFloor));
    }

    if (opts.dexFallback) {
        const missing = lookups.filter((a) => !prices[a]);
        if (missing.length > 0)
            Object.assign(prices, await fetchGeckoOnchain(chain, missing));
    }

    if (wantsNative) {
        const wrapped = prices[chain.wrappedNative];
        if (wrapped)
            prices[NATIVE_ADDRESS] = { price: wrapped.price, symbol: chain.native?.symbol ?? 'ETH', decimals: 18, source: wrapped.source };
    }
    return prices;
}
