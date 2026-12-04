// Ported from toknwrks lib/evm/uniswap.ts (types removed, logic unchanged) on 2026-11-27.
// The same reader backs toknwrks' /defi/multiwallet/portfolio page: keep the two in step.
// Server-only readers for Uniswap V3 and V4 liquidity positions on any chain in
// lib/evm/chains.ts. Shared by /api/uniswap/positions, /api/uniswap/v4/positions
// and /api/multiwallet/portfolio.
import { encodeAbiParameters, formatUnits, keccak256, parseAbi, } from 'viem';
import { getEvmChain } from './chains.mjs';
import { alchemyNftUrl, getEvmClient } from './client.mjs';
import { NATIVE_ADDRESS, fetchTokenPrices } from './prices.mjs';

/** Newest positions read per owner. Vault contracts can hold thousands. */
const MAX_POSITIONS = 500;

const V3_NPM_ABI = parseAbi([
    'function balanceOf(address owner) view returns (uint256)',
    'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
    'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
]);

const V3_FACTORY_ABI = parseAbi([
    'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
]);

const V3_POOL_ABI = parseAbi([
    'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    'function feeGrowthGlobal0X128() view returns (uint256)',
    'function feeGrowthGlobal1X128() view returns (uint256)',
    'function ticks(int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
]);

const V4_PM_ABI = [
    {
        name: 'getPoolAndPositionInfo',
        type: 'function',
        stateMutability: 'view',
        inputs: [{ name: 'tokenId', type: 'uint256' }],
        outputs: [
            {
                name: 'poolKey',
                type: 'tuple',
                components: [
                    { name: 'currency0', type: 'address' },
                    { name: 'currency1', type: 'address' },
                    { name: 'fee', type: 'uint24' },
                    { name: 'tickSpacing', type: 'int24' },
                    { name: 'hooks', type: 'address' },
                ],
            },
            { name: 'info', type: 'uint256' },
        ],
    },
    {
        name: 'getPositionLiquidity',
        type: 'function',
        stateMutability: 'view',
        inputs: [{ name: 'tokenId', type: 'uint256' }],
        outputs: [{ name: 'liquidity', type: 'uint128' }],
    },
];

const V4_STATE_VIEW_ABI = parseAbi([
    'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
    'function getFeeGrowthGlobals(bytes32 poolId) view returns (uint256 feeGrowthGlobal0X128, uint256 feeGrowthGlobal1X128)',
    'function getTickInfo(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128)',
    'function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128)',
]);

const ERC20_META_ABI = parseAbi([
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
]);

function tickToPrice(tick, decimals0, decimals1) {
    return Math.pow(1.0001, tick) * Math.pow(10, decimals0 - decimals1);
}

function formatFee(fee) {
    return `${(fee / 10000).toFixed(2)}%`;
}

// Uniswap fee growth math. All values are uint256; arithmetic wraps at 2^256.
function calcAccruedFees(liquidity, feeGrowthGlobal, feeGrowthOutsideLower, feeGrowthOutsideUpper, feeGrowthInsideLast, tokensOwed, currentTick, tickLower, tickUpper) {
    const M = 2n ** 256n;
    const Q128 = 2n ** 128n;
    const sub = (a, b) => ((a - b) % M + M) % M;

    const feeGrowthBelow = currentTick >= tickLower ? feeGrowthOutsideLower : sub(feeGrowthGlobal, feeGrowthOutsideLower);
    const feeGrowthAbove = currentTick < tickUpper ? feeGrowthOutsideUpper : sub(feeGrowthGlobal, feeGrowthOutsideUpper);
    const feeGrowthInside = sub(sub(feeGrowthGlobal, feeGrowthBelow), feeGrowthAbove);
    return (liquidity * sub(feeGrowthInside, feeGrowthInsideLast)) / Q128 + tokensOwed;
}

function getTokenAmounts(sqrtPriceX96, tickLower, tickUpper, liquidity, decimals0, decimals1) {
    const sqrtPrice = Number(sqrtPriceX96) / Math.pow(2, 96);
    const sqrtPriceA = Math.pow(1.0001, tickLower / 2);
    const sqrtPriceB = Math.pow(1.0001, tickUpper / 2);
    const L = Number(liquidity);

    let amount0 = 0;
    let amount1 = 0;

    if (sqrtPrice <= sqrtPriceA) {
        // Below range: all token0
        amount0 = L * (1 / sqrtPriceA - 1 / sqrtPriceB);
    }
    else if (sqrtPrice < sqrtPriceB) {
        // In range: both tokens
        amount0 = L * (1 / sqrtPrice - 1 / sqrtPriceB);
        amount1 = L * (sqrtPrice - sqrtPriceA);
    }
    else {
        // Above range: all token1
        amount1 = L * (sqrtPriceB - sqrtPriceA);
    }

    return {
        amount0: amount0 / Math.pow(10, decimals0),
        amount1: amount1 / Math.pow(10, decimals1),
    };
}

function requireChain(chainId) {
    const chain = getEvmChain(chainId);
    if (!chain)
        throw new Error(`Unsupported EVM chain ${chainId}`);
    return chain;
}

async function readTokenMeta(chainId, tokens) {
    const meta = { [NATIVE_ADDRESS]: { symbol: 'ETH', decimals: 18 } };
    const erc20s = tokens.filter((t) => t.toLowerCase() !== NATIVE_ADDRESS);
    if (erc20s.length === 0)
        return meta;

    const results = await getEvmClient(chainId).multicall({
        contracts: erc20s.flatMap((address) => [
            { address, abi: ERC20_META_ABI, functionName: 'symbol' },
            { address, abi: ERC20_META_ABI, functionName: 'decimals' },
        ]),
    });
    erc20s.forEach((address, i) => {
        const symbol = results[i * 2];
        const decimals = results[i * 2 + 1];
        meta[address.toLowerCase()] = {
            symbol: symbol.status === 'success' ? symbol.result : '???',
            decimals: decimals.status === 'success' ? decimals.result : 18,
        };
    });
    return meta;
}

/** Pool token prices. Low-confidence Llama quotes are kept: an LP holder chose these tokens. */
async function readUsdPrices(chain, tokens) {
    const prices = await fetchTokenPrices(chain, tokens, { minConfidence: 0, dexFallback: true });
    return Object.fromEntries(Object.entries(prices).map(([addr, p]) => [addr, p.price]));
}

function buildPosition(s, meta, usdPrices) {
    const meta0 = meta[s.token0.toLowerCase()] ?? { symbol: '???', decimals: 18 };
    const meta1 = meta[s.token1.toLowerCase()] ?? { symbol: '???', decimals: 18 };
    const live = s.currentTick !== null && s.liquidity > 0n;

    const rawFees0 = live
        ? calcAccruedFees(s.liquidity, s.feeGrowthGlobal0, s.feeGrowthOutside0Lower, s.feeGrowthOutside0Upper, s.feeGrowthInside0Last, s.tokensOwed0, s.currentTick, s.tickLower, s.tickUpper)
        : s.tokensOwed0;
    const rawFees1 = live
        ? calcAccruedFees(s.liquidity, s.feeGrowthGlobal1, s.feeGrowthOutside1Lower, s.feeGrowthOutside1Upper, s.feeGrowthInside1Last, s.tokensOwed1, s.currentTick, s.tickLower, s.tickUpper)
        : s.tokensOwed1;

    const fees0 = formatUnits(rawFees0, meta0.decimals);
    const fees1 = formatUnits(rawFees1, meta1.decimals);

    const price0Usd = usdPrices[s.token0.toLowerCase()] ?? null;
    const price1Usd = usdPrices[s.token1.toLowerCase()] ?? null;
    const fees0Usd = price0Usd !== null ? parseFloat(fees0) * price0Usd : null;
    const fees1Usd = price1Usd !== null ? parseFloat(fees1) * price1Usd : null;

    const { amount0, amount1 } = s.sqrtPriceX96 !== null && s.liquidity > 0n
        ? getTokenAmounts(s.sqrtPriceX96, s.tickLower, s.tickUpper, s.liquidity, meta0.decimals, meta1.decimals)
        : { amount0: 0, amount1: 0 };
    const amount0Usd = price0Usd !== null ? amount0 * price0Usd : null;
    const amount1Usd = price1Usd !== null ? amount1 * price1Usd : null;

    return {
        tokenId: s.tokenId.toString(),
        token0: { address: s.token0, symbol: meta0.symbol, decimals: meta0.decimals, priceUsd: price0Usd },
        token1: { address: s.token1, symbol: meta1.symbol, decimals: meta1.decimals, priceUsd: price1Usd },
        fee: s.fee,
        feeDisplay: formatFee(s.fee),
        tickLower: s.tickLower,
        tickUpper: s.tickUpper,
        priceLower: tickToPrice(s.tickLower, meta0.decimals, meta1.decimals).toFixed(6),
        priceUpper: tickToPrice(s.tickUpper, meta0.decimals, meta1.decimals).toFixed(6),
        liquidity: s.liquidity.toString(),
        hasLiquidity: s.liquidity > 0n,
        inRange: s.currentTick !== null ? s.currentTick >= s.tickLower && s.currentTick < s.tickUpper : null,
        currentTick: s.currentTick,
        fees0,
        fees1,
        fees0Usd,
        fees1Usd,
        totalFeesUsd: fees0Usd !== null && fees1Usd !== null ? fees0Usd + fees1Usd : null,
        amount0,
        amount1,
        amount0Usd,
        amount1Usd,
        totalLiquidityUsd: amount0Usd !== null && amount1Usd !== null ? amount0Usd + amount1Usd : null,
        hasFees: rawFees0 > 0n || rawFees1 > 0n,
        poolPrice: s.sqrtPriceX96 !== null
            ? (Number(s.sqrtPriceX96) / 2 ** 96) ** 2 * Math.pow(10, meta0.decimals - meta1.decimals)
            : null,
    };
}

/** Uniswap V3 positions held directly by `owner` (NFTs staked elsewhere are not seen). */
export async function fetchV3Positions(chainId, owner) {
    const chain = requireChain(chainId);
    const client = getEvmClient(chainId);
    const npm = chain.uniswap.v3PositionManager;

    const balance = await client.readContract({ address: npm, abi: V3_NPM_ABI, functionName: 'balanceOf', args: [owner] });
    if (balance === 0n)
        return [];

    // tokenOfOwnerByIndex is ordered oldest first; keep the newest MAX_POSITIONS.
    const count = Number(balance);
    const first = Math.max(0, count - MAX_POSITIONS);
    const tokenIdResults = await client.multicall({
        contracts: Array.from({ length: count - first }, (_, i) => ({
            address: npm,
            abi: V3_NPM_ABI,
            functionName: 'tokenOfOwnerByIndex',
            args: [owner, BigInt(first + i)],
        })),
    });
    const tokenIds = tokenIdResults
        .map((r) => (r.status === 'success' ? r.result : null))
        .filter((id) => id !== null);

    const positionResults = await client.multicall({
        contracts: tokenIds.map((tokenId) => ({
            address: npm,
            abi: V3_NPM_ABI,
            functionName: 'positions',
            args: [tokenId],
        })),
    });
    const raw = positionResults
        .map((r, i) => (r.status === 'success' ? { tokenId: tokenIds[i], data: r.result } : null))
        .filter((p) => p !== null);
    if (raw.length === 0)
        return [];

    const uniqueTokens = [...new Set(raw.flatMap((p) => [p.data[2], p.data[3]]))];

    const [meta, usdPrices, poolResults] = await Promise.all([
        readTokenMeta(chainId, uniqueTokens),
        readUsdPrices(chain, uniqueTokens),
        client.multicall({
            contracts: raw.map((p) => ({
                address: chain.uniswap.v3Factory,
                abi: V3_FACTORY_ABI,
                functionName: 'getPool',
                args: [p.data[2], p.data[3], p.data[4]],
            })),
        }),
    ]);

    const poolDataResults = await client.multicall({
        contracts: raw.flatMap((p, i) => {
            const result = poolResults[i];
            const pool = (result.status === 'success' ? result.result : NATIVE_ADDRESS);
            return [
                { address: pool, abi: V3_POOL_ABI, functionName: 'slot0' },
                { address: pool, abi: V3_POOL_ABI, functionName: 'feeGrowthGlobal0X128' },
                { address: pool, abi: V3_POOL_ABI, functionName: 'feeGrowthGlobal1X128' },
                { address: pool, abi: V3_POOL_ABI, functionName: 'ticks', args: [p.data[5]] },
                { address: pool, abi: V3_POOL_ABI, functionName: 'ticks', args: [p.data[6]] },
            ];
        }),
    });

    return raw.map((p, i) => {
        const [, , token0, token1, fee, tickLower, tickUpper, liquidity, feeGrowthInside0Last, feeGrowthInside1Last, tokensOwed0, tokensOwed1] = p.data;
        const at = i * 5;
        const ok = (n) => poolDataResults[at + n].status === 'success' ? poolDataResults[at + n].result : null;

        const slot0 = ok(0);
        const lower = ok(3);
        const upper = ok(4);

        return buildPosition({
            tokenId: p.tokenId,
            token0,
            token1,
            fee,
            tickLower,
            tickUpper,
            liquidity,
            feeGrowthInside0Last,
            feeGrowthInside1Last,
            tokensOwed0,
            tokensOwed1,
            sqrtPriceX96: slot0 ? slot0[0] : null,
            currentTick: slot0 ? slot0[1] : null,
            feeGrowthGlobal0: ok(1) ?? 0n,
            feeGrowthGlobal1: ok(2) ?? 0n,
            feeGrowthOutside0Lower: lower ? lower[2] : 0n,
            feeGrowthOutside1Lower: lower ? lower[3] : 0n,
            feeGrowthOutside0Upper: upper ? upper[2] : 0n,
            feeGrowthOutside1Upper: upper ? upper[3] : 0n,
        }, meta, usdPrices);
    });
}

function v4PoolId(key) {
    return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
}

/**
 * Token ids of V4 position NFTs held by `owner`. The V4 PositionManager is
 * ERC-721 but not enumerable, so this goes through Alchemy's NFT API.
 */
async function fetchV4TokenIds(chain, owner) {
    const ids = [];
    let pageKey;
    do {
        const params = new URLSearchParams({ owner, withMetadata: 'false' });
        params.append('contractAddresses[]', chain.uniswap.v4PositionManager);
        if (pageKey)
            params.set('pageKey', pageKey);
        const res = await fetch(`${alchemyNftUrl(chain)}/getNFTsForOwner?${params}`);
        if (!res.ok)
            throw new Error(`Alchemy NFT API ${chain.name}: HTTP ${res.status}`);
        const data = await res.json();
        for (const nft of (data.ownedNfts ?? []))
            ids.push(BigInt(nft.tokenId));
        pageKey = data.pageKey;
    } while (pageKey && ids.length < MAX_POSITIONS);
    return ids.slice(0, MAX_POSITIONS);
}

/** Uniswap V4 positions held directly by `owner`. */
export async function fetchV4Positions(chainId, owner) {
    const chain = requireChain(chainId);
    const client = getEvmClient(chainId);
    const pm = chain.uniswap.v4PositionManager;
    const stateView = chain.uniswap.v4StateView;

    const tokenIds = await fetchV4TokenIds(chain, owner);
    if (tokenIds.length === 0)
        return [];

    const infoResults = await client.multicall({
        contracts: tokenIds.flatMap((tokenId) => [
            { address: pm, abi: V4_PM_ABI, functionName: 'getPoolAndPositionInfo', args: [tokenId] },
            { address: pm, abi: V4_PM_ABI, functionName: 'getPositionLiquidity', args: [tokenId] },
        ]),
    });

    const parsed = [];
    tokenIds.forEach((tokenId, i) => {
        const info = infoResults[i * 2];
        const liq = infoResults[i * 2 + 1];
        if (info.status !== 'success' || liq.status !== 'success')
            return;

        const [poolKey, packed] = info.result;
        // Packed PositionInfo: bits 0-7 hasSubscriber, 8-31 tickLower, 32-55 tickUpper, 56-255 poolId
        const int24 = (v) => {
            const n = Number(v & 0xffffffn);
            return n >= 0x800000 ? n - 0x1000000 : n;
        };
        parsed.push({
            tokenId,
            poolKey,
            tickLower: int24(packed >> 8n),
            tickUpper: int24(packed >> 32n),
            liquidity: liq.result,
        });
    });
    if (parsed.length === 0)
        return [];

    const uniqueTokens = [...new Set(parsed.flatMap((p) => [p.poolKey.currency0, p.poolKey.currency1]))];

    const [meta, usdPrices, stateResults] = await Promise.all([
        readTokenMeta(chainId, uniqueTokens),
        readUsdPrices(chain, uniqueTokens),
        client.multicall({
            contracts: parsed.flatMap((p) => {
                const poolId = v4PoolId(p.poolKey);
                const salt = `0x${p.tokenId.toString(16).padStart(64, '0')}`;
                return [
                    { address: stateView, abi: V4_STATE_VIEW_ABI, functionName: 'getSlot0', args: [poolId] },
                    { address: stateView, abi: V4_STATE_VIEW_ABI, functionName: 'getFeeGrowthGlobals', args: [poolId] },
                    { address: stateView, abi: V4_STATE_VIEW_ABI, functionName: 'getTickInfo', args: [poolId, p.tickLower] },
                    { address: stateView, abi: V4_STATE_VIEW_ABI, functionName: 'getTickInfo', args: [poolId, p.tickUpper] },
                    { address: stateView, abi: V4_STATE_VIEW_ABI, functionName: 'getPositionInfo', args: [poolId, pm, p.tickLower, p.tickUpper, salt] },
                ];
            }),
        }),
    ]);

    return parsed.map((p, i) => {
        const at = i * 5;
        const ok = (n) => stateResults[at + n].status === 'success' ? stateResults[at + n].result : null;

        const slot0 = ok(0);
        const globals = ok(1);
        const lower = ok(2);
        const upper = ok(3);
        const posInfo = ok(4);

        const position = buildPosition({
            tokenId: p.tokenId,
            token0: p.poolKey.currency0,
            token1: p.poolKey.currency1,
            fee: p.poolKey.fee,
            tickLower: p.tickLower,
            tickUpper: p.tickUpper,
            liquidity: p.liquidity,
            feeGrowthInside0Last: posInfo ? posInfo[1] : 0n,
            feeGrowthInside1Last: posInfo ? posInfo[2] : 0n,
            // V4 has no tokensOwed: fees settle on every liquidity change.
            tokensOwed0: 0n,
            tokensOwed1: 0n,
            sqrtPriceX96: slot0 ? slot0[0] : null,
            currentTick: slot0 ? slot0[1] : null,
            feeGrowthGlobal0: globals ? globals[0] : 0n,
            feeGrowthGlobal1: globals ? globals[1] : 0n,
            feeGrowthOutside0Lower: lower ? lower[2] : 0n,
            feeGrowthOutside1Lower: lower ? lower[3] : 0n,
            feeGrowthOutside0Upper: upper ? upper[2] : 0n,
            feeGrowthOutside1Upper: upper ? upper[3] : 0n,
        }, meta, usdPrices);

        // Key order matches what /api/uniswap/v4/positions has always returned.
        const { tokenId, token0, token1, fee, feeDisplay, ...rest } = position;
        return {
            tokenId,
            version: 'v4',
            token0,
            token1,
            fee,
            feeDisplay,
            tickSpacing: p.poolKey.tickSpacing,
            hooks: p.poolKey.hooks,
            ...rest,
        };
    });
}
