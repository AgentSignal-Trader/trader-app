/**
 * uniswap-api.mjs — server-side Uniswap V3/V4 data for the trader dashboard
 * Ported from ToknWrks app/(default)/uniswap + API routes.
 *
 * V3 positions + collect fees: work with any Base RPC (no Alchemy key needed)
 * V4 positions + P&L:          require ALCHEMY_API_KEY (Alchemy NFT + Transfer APIs)
 */

import {
  createPublicClient, createWalletClient, http, formatUnits, getAddress,
  keccak256, encodeAbiParameters, decodeEventLog, parseAbiItem,
} from "viem";
import { base, arbitrum, mainnet } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { lpChain, lpClient } from "./lp/chains.mjs";

// ── Constants ─────────────────────────────────────────────────────────────────

const NPM_ADDRESS    = '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1';
const FACTORY_ADDRESS = '0x33128a8fC17869897dcE68Ed026d694621f6FDfD';
const V4_PM_ADDRESS  = '0x7c5f5a4bbd8fd63184577525326123b519429bdc';
const V4_STATE_VIEW  = '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71';
const NATIVE_ETH     = '0x0000000000000000000000000000000000000000';
const WETH_BASE      = '0x4200000000000000000000000000000000000006';

// ── RPC ───────────────────────────────────────────────────────────────────────

function getAlchemyUrl() {
  const key = process.env.ALCHEMY_API_KEY;
  return key ? `https://base-mainnet.g.alchemy.com/v2/${key}` : 'https://mainnet.base.org';
}

function createClient() {
  return createPublicClient({ chain: base, transport: http(getAlchemyUrl()) });
}

// ── ABIs ──────────────────────────────────────────────────────────────────────

const NPM_ABI = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] },
  { name: 'tokenOfOwnerByIndex', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }, { name: 'index', type: 'uint256' }],
    outputs: [{ name: '', type: 'uint256' }] },
  { name: 'positions', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [
      { name: 'nonce', type: 'uint96' }, { name: 'operator', type: 'address' },
      { name: 'token0', type: 'address' }, { name: 'token1', type: 'address' },
      { name: 'fee', type: 'uint24' }, { name: 'tickLower', type: 'int24' },
      { name: 'tickUpper', type: 'int24' }, { name: 'liquidity', type: 'uint128' },
      { name: 'feeGrowthInside0LastX128', type: 'uint256' }, { name: 'feeGrowthInside1LastX128', type: 'uint256' },
      { name: 'tokensOwed0', type: 'uint128' }, { name: 'tokensOwed1', type: 'uint128' },
    ] },
];

const COLLECT_ABI = [
  { name: 'collect', type: 'function', stateMutability: 'payable',
    inputs: [{ name: 'params', type: 'tuple', components: [
      { name: 'tokenId', type: 'uint256' }, { name: 'recipient', type: 'address' },
      { name: 'amount0Max', type: 'uint128' }, { name: 'amount1Max', type: 'uint128' },
    ]}],
    outputs: [{ name: 'amount0', type: 'uint256' }, { name: 'amount1', type: 'uint256' }] },
];

const ERC20_ABI = [
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'string' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint8' }] },
];

const FACTORY_ABI = [
  { name: 'getPool', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'tokenA', type: 'address' }, { name: 'tokenB', type: 'address' }, { name: 'fee', type: 'uint24' }],
    outputs: [{ name: 'pool', type: 'address' }] },
];

const POOL_ABI = [
  { name: 'slot0', type: 'function', stateMutability: 'view', inputs: [], outputs: [
    { name: 'sqrtPriceX96', type: 'uint160' }, { name: 'tick', type: 'int24' },
    { name: 'observationIndex', type: 'uint16' }, { name: 'observationCardinality', type: 'uint16' },
    { name: 'observationCardinalityNext', type: 'uint16' }, { name: 'feeProtocol', type: 'uint8' },
    { name: 'unlocked', type: 'bool' },
  ]},
  { name: 'feeGrowthGlobal0X128', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint256' }] },
  { name: 'feeGrowthGlobal1X128', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint256' }] },
  { name: 'ticks', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'tick', type: 'int24' }],
    outputs: [
      { name: 'liquidityGross', type: 'uint128' }, { name: 'liquidityNet', type: 'int128' },
      { name: 'feeGrowthOutside0X128', type: 'uint256' }, { name: 'feeGrowthOutside1X128', type: 'uint256' },
      { name: 'tickCumulativeOutside', type: 'int56' }, { name: 'secondsPerLiquidityOutsideX128', type: 'uint160' },
      { name: 'secondsOutside', type: 'uint32' }, { name: 'initialized', type: 'bool' },
    ]},
];

const V4_PM_ABI = [
  { name: 'getPoolAndPositionInfo', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [
      { name: 'poolKey', type: 'tuple', components: [
        { name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' },
        { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' },
      ]},
      { name: 'info', type: 'uint256' },
    ]},
  { name: 'getPositionLiquidity', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ name: 'liquidity', type: 'uint128' }] },
];

const STATE_VIEW_ABI = [
  { name: 'getSlot0', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [
      { name: 'sqrtPriceX96', type: 'uint160' }, { name: 'tick', type: 'int24' },
      { name: 'protocolFee', type: 'uint24' }, { name: 'lpFee', type: 'uint24' },
    ]},
  { name: 'getFeeGrowthGlobals', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [{ name: 'feeGrowthGlobal0X128', type: 'uint256' }, { name: 'feeGrowthGlobal1X128', type: 'uint256' }] },
  { name: 'getTickInfo', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }, { name: 'tick', type: 'int24' }],
    outputs: [
      { name: 'liquidityGross', type: 'uint128' }, { name: 'liquidityNet', type: 'int128' },
      { name: 'feeGrowthOutside0X128', type: 'uint256' }, { name: 'feeGrowthOutside1X128', type: 'uint256' },
    ]},
  { name: 'getPositionInfo', type: 'function', stateMutability: 'view',
    inputs: [
      { name: 'poolId', type: 'bytes32' }, { name: 'owner', type: 'address' },
      { name: 'tickLower', type: 'int24' }, { name: 'tickUpper', type: 'int24' }, { name: 'salt', type: 'bytes32' },
    ],
    outputs: [
      { name: 'liquidity', type: 'uint128' }, { name: 'feeGrowthInside0LastX128', type: 'uint256' },
      { name: 'feeGrowthInside1LastX128', type: 'uint256' },
    ]},
];

// ── Shared math ───────────────────────────────────────────────────────────────

function tickToPrice(tick, decimals0, decimals1) {
  return Math.pow(1.0001, tick) * Math.pow(10, decimals0 - decimals1);
}

function formatFee(fee) {
  return `${(fee / 10000).toFixed(2)}%`;
}

function calcAccruedFees(liquidity, feeGrowthGlobal, fgoLower, fgoUpper, fgiLast, tokensOwed, currentTick, tickLower, tickUpper) {
  const M = 2n ** 256n;
  const Q128 = 2n ** 128n;
  const sub = (a, b) => ((a - b) % M + M) % M;
  const feeGrowthBelow = currentTick >= tickLower ? fgoLower : sub(feeGrowthGlobal, fgoLower);
  const feeGrowthAbove = currentTick < tickUpper ? fgoUpper : sub(feeGrowthGlobal, fgoUpper);
  const feeGrowthInside = sub(sub(feeGrowthGlobal, feeGrowthBelow), feeGrowthAbove);
  return liquidity * sub(feeGrowthInside, fgiLast) / Q128 + tokensOwed;
}

function getTokenAmounts(sqrtPriceX96, tickLower, tickUpper, liquidity, decimals0, decimals1) {
  const sqrtPrice = Number(sqrtPriceX96) / Math.pow(2, 96);
  const sqrtPriceA = Math.pow(1.0001, tickLower / 2);
  const sqrtPriceB = Math.pow(1.0001, tickUpper / 2);
  const L = Number(liquidity);
  let amount0 = 0, amount1 = 0;
  if (sqrtPrice <= sqrtPriceA) {
    amount0 = L * (1 / sqrtPriceA - 1 / sqrtPriceB);
  } else if (sqrtPrice < sqrtPriceB) {
    amount0 = L * (1 / sqrtPrice - 1 / sqrtPriceB);
    amount1 = L * (sqrtPrice - sqrtPriceA);
  } else {
    amount1 = L * (sqrtPriceB - sqrtPriceA);
  }
  return { amount0: amount0 / Math.pow(10, decimals0), amount1: amount1 / Math.pow(10, decimals1) };
}

function getPoolId(currency0, currency1, fee, tickSpacing, hooks) {
  return keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
    [currency0, currency1, fee, tickSpacing, hooks],
  ));
}

// ── Pricing ───────────────────────────────────────────────────────────────────

export async function getDeFiLlamaPrices(addrs) {
  const keys = [...new Set(addrs.map(a => `base:${a.toLowerCase()}`))];
  try {
    const res = await fetch(`https://coins.llama.fi/prices/current/${keys.join(',')}`);
    if (!res.ok) return {};
    const data = await res.json();
    const out = {};
    for (const [k, v] of Object.entries(data.coins ?? {})) out[k.replace('base:', '')] = v.price;
    return out;
  } catch { return {}; }
}

async function getHistoricalPrices(chain, timestamp, token0, token1) {
  const t0 = (token0.toLowerCase() === NATIVE_ETH ? chain.weth : token0).toLowerCase();
  const t1 = (token1.toLowerCase() === NATIVE_ETH ? chain.weth : token1).toLowerCase();
  const keys = [...new Set([`${chain.key}:${t0}`, `${chain.key}:${t1}`])];
  try {
    const res = await fetch(`https://coins.llama.fi/prices/historical/${timestamp}/${keys.join(',')}`);
    if (!res.ok) return { price0: null, price1: null };
    const data = await res.json();
    const prices = {};
    for (const [k, v] of Object.entries(data.coins ?? {})) prices[k] = v.price;
    return { price0: prices[`${chain.key}:${t0}`] ?? null, price1: prices[`${chain.key}:${t1}`] ?? null };
  } catch { return { price0: null, price1: null }; }
}

// ── V3 Positions ──────────────────────────────────────────────────────────────

export async function getV3Positions(walletAddress) {
  const address = getAddress(walletAddress);
  const client = createClient();
  const ZERO = '0x0000000000000000000000000000000000000000';

  const balance = await client.readContract({ address: NPM_ADDRESS, abi: NPM_ABI, functionName: 'balanceOf', args: [address] });
  if (balance === 0n) return { positions: [] };

  const tokenIdResults = await client.multicall({
    contracts: Array.from({ length: Number(balance) }, (_, i) => ({
      address: NPM_ADDRESS, abi: NPM_ABI, functionName: 'tokenOfOwnerByIndex', args: [address, BigInt(i)],
    })),
  });
  const tokenIds = tokenIdResults.map(r => r.status === 'success' ? r.result : null).filter(Boolean);

  const positionResults = await client.multicall({
    contracts: tokenIds.map(tokenId => ({ address: NPM_ADDRESS, abi: NPM_ABI, functionName: 'positions', args: [tokenId] })),
  });
  const rawPositions = positionResults
    .map((r, i) => r.status === 'success' ? { tokenId: tokenIds[i], data: r.result } : null)
    .filter(Boolean);

  const uniqueTokens = [...new Set(rawPositions.flatMap(p => [p.data[2], p.data[3]]))];
  const tokenMetaResults = await client.multicall({
    contracts: uniqueTokens.flatMap(addr => [
      { address: addr, abi: ERC20_ABI, functionName: 'symbol' },
      { address: addr, abi: ERC20_ABI, functionName: 'decimals' },
    ]),
  });
  const tokenMeta = {};
  uniqueTokens.forEach((addr, i) => {
    tokenMeta[addr.toLowerCase()] = {
      symbol: tokenMetaResults[i * 2].status === 'success' ? tokenMetaResults[i * 2].result : '???',
      decimals: tokenMetaResults[i * 2 + 1].status === 'success' ? tokenMetaResults[i * 2 + 1].result : 18,
    };
  });

  const poolResults = await client.multicall({
    contracts: rawPositions.map(p => ({ address: FACTORY_ADDRESS, abi: FACTORY_ABI, functionName: 'getPool', args: [p.data[2], p.data[3], p.data[4]] })),
  });
  const poolAddresses = poolResults.map(r => r.status === 'success' ? r.result : ZERO);

  const poolDataResults = await client.multicall({
    contracts: rawPositions.flatMap((p, i) => {
      const poolAddr = poolAddresses[i];
      const [,,,,,tickLower,tickUpper] = p.data;
      return [
        { address: poolAddr, abi: POOL_ABI, functionName: 'slot0' },
        { address: poolAddr, abi: POOL_ABI, functionName: 'feeGrowthGlobal0X128' },
        { address: poolAddr, abi: POOL_ABI, functionName: 'feeGrowthGlobal1X128' },
        { address: poolAddr, abi: POOL_ABI, functionName: 'ticks', args: [tickLower] },
        { address: poolAddr, abi: POOL_ABI, functionName: 'ticks', args: [tickUpper] },
      ];
    }),
  });

  const usdPrices = await getDeFiLlamaPrices(uniqueTokens);

  const positions = rawPositions.map((p, i) => {
    const [,,token0Addr,token1Addr,fee,tickLower,tickUpper,liquidity,fg0Last,fg1Last,owed0,owed1] = p.data;
    const meta0 = tokenMeta[token0Addr.toLowerCase()] ?? { symbol: '???', decimals: 18 };
    const meta1 = tokenMeta[token1Addr.toLowerCase()] ?? { symbol: '???', decimals: 18 };
    const b = i * 5;
    const slot0 = poolDataResults[b].status === 'success' ? poolDataResults[b].result : null;
    const currentTick = slot0 ? slot0[1] : null;
    const sqrtPrice = slot0 ? slot0[0] : null;
    const inRange = currentTick !== null ? currentTick >= tickLower && currentTick < tickUpper : null;
    const fgg0 = poolDataResults[b+1].status === 'success' ? poolDataResults[b+1].result : 0n;
    const fgg1 = poolDataResults[b+2].status === 'success' ? poolDataResults[b+2].result : 0n;
    const tld = poolDataResults[b+3].status === 'success' ? poolDataResults[b+3].result : null;
    const tud = poolDataResults[b+4].status === 'success' ? poolDataResults[b+4].result : null;

    const rawFees0 = currentTick !== null && liquidity > 0n
      ? calcAccruedFees(liquidity, fgg0, tld?.[2] ?? 0n, tud?.[2] ?? 0n, fg0Last, owed0, currentTick, tickLower, tickUpper)
      : owed0;
    const rawFees1 = currentTick !== null && liquidity > 0n
      ? calcAccruedFees(liquidity, fgg1, tld?.[3] ?? 0n, tud?.[3] ?? 0n, fg1Last, owed1, currentTick, tickLower, tickUpper)
      : owed1;

    const fees0 = formatUnits(rawFees0, meta0.decimals);
    const fees1 = formatUnits(rawFees1, meta1.decimals);
    const p0Usd = usdPrices[token0Addr.toLowerCase()] ?? null;
    const p1Usd = usdPrices[token1Addr.toLowerCase()] ?? null;
    const fees0Usd = p0Usd !== null ? parseFloat(fees0) * p0Usd : null;
    const fees1Usd = p1Usd !== null ? parseFloat(fees1) * p1Usd : null;
    const { amount0, amount1 } = sqrtPrice !== null && liquidity > 0n
      ? getTokenAmounts(sqrtPrice, tickLower, tickUpper, liquidity, meta0.decimals, meta1.decimals)
      : { amount0: 0, amount1: 0 };

    return {
      tokenId: p.tokenId.toString(),
      version: 'v3',
      token0: { address: token0Addr, symbol: meta0.symbol, decimals: meta0.decimals, priceUsd: p0Usd },
      token1: { address: token1Addr, symbol: meta1.symbol, decimals: meta1.decimals, priceUsd: p1Usd },
      fee, feeDisplay: formatFee(fee), tickLower, tickUpper,
      priceLower: tickToPrice(tickLower, meta0.decimals, meta1.decimals).toFixed(6),
      priceUpper: tickToPrice(tickUpper, meta0.decimals, meta1.decimals).toFixed(6),
      liquidity: liquidity.toString(), hasLiquidity: liquidity > 0n, inRange, currentTick,
      fees0, fees1, fees0Usd, fees1Usd,
      totalFeesUsd: fees0Usd !== null && fees1Usd !== null ? fees0Usd + fees1Usd : null,
      amount0, amount1,
      amount0Usd: p0Usd !== null ? amount0 * p0Usd : null,
      amount1Usd: p1Usd !== null ? amount1 * p1Usd : null,
      totalLiquidityUsd: p0Usd !== null && p1Usd !== null ? amount0 * p0Usd + amount1 * p1Usd : null,
      hasFees: rawFees0 > 0n || rawFees1 > 0n,
    };
  });

  return { positions };
}

// ── Multi-chain V3 ───────────────────────────────────────────────────────────

const CHAIN_CONFIG = {
  base: {
    viemChain: base,
    rpc: () => { const k = process.env.ALCHEMY_API_KEY; return k ? `https://base-mainnet.g.alchemy.com/v2/${k}` : 'https://mainnet.base.org'; },
    weth: '0x4200000000000000000000000000000000000006',
    npm: '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1',
    factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
    llamaPrefix: 'base',
  },
  arbitrum: {
    viemChain: arbitrum,
    rpc: () => { const k = process.env.ALCHEMY_API_KEY; return k ? `https://arb-mainnet.g.alchemy.com/v2/${k}` : 'https://arb1.arbitrum.io/rpc'; },
    weth: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    npm: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    llamaPrefix: 'arbitrum',
  },
  ethereum: {
    viemChain: mainnet,
    rpc: () => { const k = process.env.ALCHEMY_API_KEY; return k ? `https://eth-mainnet.g.alchemy.com/v2/${k}` : 'https://eth.llamarpc.com'; },
    weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    npm: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    llamaPrefix: 'ethereum',
  },
};

async function getDeFiLlamaPricesForChain(addrs, chainPrefix) {
  const keys = [...new Set(addrs.map(a => `${chainPrefix}:${a.toLowerCase()}`))];
  try {
    const res = await fetch(`https://coins.llama.fi/prices/current/${keys.join(',')}`);
    if (!res.ok) return {};
    const data = await res.json();
    const out = {};
    for (const [k, v] of Object.entries(data.coins ?? {})) out[k.replace(`${chainPrefix}:`, '')] = v.price;
    return out;
  } catch { return {}; }
}

export async function getV3PositionsForChain(walletAddress, chainId = 'arbitrum') {
  const cfg = CHAIN_CONFIG[chainId];
  if (!cfg) throw new Error('Unknown chain: ' + chainId);
  const address = getAddress(walletAddress);
  const client = createPublicClient({ chain: cfg.viemChain, transport: http(cfg.rpc()) });
  const ZERO = '0x0000000000000000000000000000000000000000';

  const balance = await client.readContract({ address: cfg.npm, abi: NPM_ABI, functionName: 'balanceOf', args: [address] });
  if (balance === 0n) return { positions: [] };

  const tokenIdResults = await client.multicall({
    contracts: Array.from({ length: Number(balance) }, (_, i) => ({
      address: cfg.npm, abi: NPM_ABI, functionName: 'tokenOfOwnerByIndex', args: [address, BigInt(i)],
    })),
  });
  const tokenIds = tokenIdResults.map(r => r.status === 'success' ? r.result : null).filter(Boolean);

  const positionResults = await client.multicall({
    contracts: tokenIds.map(tokenId => ({ address: cfg.npm, abi: NPM_ABI, functionName: 'positions', args: [tokenId] })),
  });
  const rawPositions = positionResults
    .map((r, i) => r.status === 'success' ? { tokenId: tokenIds[i], data: r.result } : null)
    .filter(Boolean);

  const uniqueTokens = [...new Set(rawPositions.flatMap(p => [p.data[2], p.data[3]]))];
  const tokenMetaResults = await client.multicall({
    contracts: uniqueTokens.flatMap(addr => [
      { address: addr, abi: ERC20_ABI, functionName: 'symbol' },
      { address: addr, abi: ERC20_ABI, functionName: 'decimals' },
    ]),
  });
  const tokenMeta = {};
  uniqueTokens.forEach((addr, i) => {
    tokenMeta[addr.toLowerCase()] = {
      symbol: tokenMetaResults[i * 2].status === 'success' ? tokenMetaResults[i * 2].result : '???',
      decimals: tokenMetaResults[i * 2 + 1].status === 'success' ? tokenMetaResults[i * 2 + 1].result : 18,
    };
  });

  const poolResults = await client.multicall({
    contracts: rawPositions.map(p => ({ address: cfg.factory, abi: FACTORY_ABI, functionName: 'getPool', args: [p.data[2], p.data[3], p.data[4]] })),
  });
  const poolAddresses = poolResults.map(r => r.status === 'success' ? r.result : ZERO);

  const poolDataResults = await client.multicall({
    contracts: rawPositions.flatMap((p, i) => {
      const poolAddr = poolAddresses[i];
      const [,,,,,tickLower,tickUpper] = p.data;
      return [
        { address: poolAddr, abi: POOL_ABI, functionName: 'slot0' },
        { address: poolAddr, abi: POOL_ABI, functionName: 'feeGrowthGlobal0X128' },
        { address: poolAddr, abi: POOL_ABI, functionName: 'feeGrowthGlobal1X128' },
        { address: poolAddr, abi: POOL_ABI, functionName: 'ticks', args: [tickLower] },
        { address: poolAddr, abi: POOL_ABI, functionName: 'ticks', args: [tickUpper] },
      ];
    }),
  });

  const usdPrices = await getDeFiLlamaPricesForChain(uniqueTokens, cfg.llamaPrefix);

  const positions = rawPositions.map((p, i) => {
    const [,,token0Addr,token1Addr,fee,tickLower,tickUpper,liquidity,fg0Last,fg1Last,owed0,owed1] = p.data;
    const meta0 = tokenMeta[token0Addr.toLowerCase()] ?? { symbol: '???', decimals: 18 };
    const meta1 = tokenMeta[token1Addr.toLowerCase()] ?? { symbol: '???', decimals: 18 };
    const b = i * 5;
    const slot0 = poolDataResults[b].status === 'success' ? poolDataResults[b].result : null;
    const currentTick = slot0 ? slot0[1] : null;
    const sqrtPrice = slot0 ? slot0[0] : null;
    const inRange = currentTick !== null ? currentTick >= tickLower && currentTick < tickUpper : null;
    const fgg0 = poolDataResults[b+1].status === 'success' ? poolDataResults[b+1].result : 0n;
    const fgg1 = poolDataResults[b+2].status === 'success' ? poolDataResults[b+2].result : 0n;
    const tld = poolDataResults[b+3].status === 'success' ? poolDataResults[b+3].result : null;
    const tud = poolDataResults[b+4].status === 'success' ? poolDataResults[b+4].result : null;

    const rawFees0 = currentTick !== null && liquidity > 0n
      ? calcAccruedFees(liquidity, fgg0, tld?.[2] ?? 0n, tud?.[2] ?? 0n, fg0Last, owed0, currentTick, tickLower, tickUpper)
      : owed0;
    const rawFees1 = currentTick !== null && liquidity > 0n
      ? calcAccruedFees(liquidity, fgg1, tld?.[3] ?? 0n, tud?.[3] ?? 0n, fg1Last, owed1, currentTick, tickLower, tickUpper)
      : owed1;

    const fees0 = formatUnits(rawFees0, meta0.decimals);
    const fees1 = formatUnits(rawFees1, meta1.decimals);
    const p0Usd = usdPrices[token0Addr.toLowerCase()] ?? null;
    const p1Usd = usdPrices[token1Addr.toLowerCase()] ?? null;
    const fees0Usd = p0Usd !== null ? parseFloat(fees0) * p0Usd : null;
    const fees1Usd = p1Usd !== null ? parseFloat(fees1) * p1Usd : null;
    const { amount0, amount1 } = sqrtPrice !== null && liquidity > 0n
      ? getTokenAmounts(sqrtPrice, tickLower, tickUpper, liquidity, meta0.decimals, meta1.decimals)
      : { amount0: 0, amount1: 0 };

    return {
      tokenId: p.tokenId.toString(),
      version: 'v3', chain: chainId,
      token0: { address: token0Addr, symbol: meta0.symbol, decimals: meta0.decimals, priceUsd: p0Usd },
      token1: { address: token1Addr, symbol: meta1.symbol, decimals: meta1.decimals, priceUsd: p1Usd },
      fee, feeDisplay: formatFee(fee), tickLower, tickUpper,
      priceLower: tickToPrice(tickLower, meta0.decimals, meta1.decimals).toFixed(6),
      priceUpper: tickToPrice(tickUpper, meta0.decimals, meta1.decimals).toFixed(6),
      liquidity: liquidity.toString(), hasLiquidity: liquidity > 0n, inRange, currentTick,
      fees0, fees1, fees0Usd, fees1Usd,
      totalFeesUsd: fees0Usd !== null && fees1Usd !== null ? fees0Usd + fees1Usd : null,
      amount0, amount1,
      amount0Usd: p0Usd !== null ? amount0 * p0Usd : null,
      amount1Usd: p1Usd !== null ? amount1 * p1Usd : null,
      totalLiquidityUsd: p0Usd !== null && p1Usd !== null ? amount0 * p0Usd + amount1 * p1Usd : null,
      hasFees: rawFees0 > 0n || rawFees1 > 0n,
    };
  });

  return { positions };
}

// ── V4 Positions ──────────────────────────────────────────────────────────────

export async function getV4Positions(walletAddress) {
  const key = process.env.ALCHEMY_API_KEY;
  if (!key) return { positions: [], noAlchemy: true };

  const address = getAddress(walletAddress);
  const client = createClient();

  const nftRes = await fetch(
    `https://base-mainnet.g.alchemy.com/nft/v3/${key}/getNFTsForOwner?owner=${address}&contractAddresses[]=${V4_PM_ADDRESS}&withMetadata=false`
  );
  if (!nftRes.ok) return { positions: [], error: 'Alchemy NFT API error' };
  const nftData = await nftRes.json();
  const ownedNfts = nftData.ownedNfts ?? [];
  if (ownedNfts.length === 0) return { positions: [] };

  const tokenIds = ownedNfts.map(n => BigInt(n.tokenId));
  const infoResults = await client.multicall({
    contracts: tokenIds.flatMap(tokenId => [
      { address: V4_PM_ADDRESS, abi: V4_PM_ABI, functionName: 'getPoolAndPositionInfo', args: [tokenId] },
      { address: V4_PM_ADDRESS, abi: V4_PM_ABI, functionName: 'getPositionLiquidity', args: [tokenId] },
    ]),
  });

  const positions = [];
  for (let i = 0; i < tokenIds.length; i++) {
    const poolR = infoResults[i * 2], liqR = infoResults[i * 2 + 1];
    if (poolR.status !== 'success' || liqR.status !== 'success') continue;
    const [poolKey, positionInfo] = poolR.result;
    const liquidity = liqR.result;
    const rawLower = Number((positionInfo >> 8n) & 0xffffffn);
    const tickLower = rawLower >= 0x800000 ? rawLower - 0x1000000 : rawLower;
    const rawUpper = Number((positionInfo >> 32n) & 0xffffffn);
    const tickUpper = rawUpper >= 0x800000 ? rawUpper - 0x1000000 : rawUpper;
    positions.push({ tokenId: tokenIds[i], poolKey, tickLower, tickUpper, liquidity });
  }
  if (positions.length === 0) return { positions: [] };

  const uniqueNonEth = [...new Set(
    positions.flatMap(p => [p.poolKey.currency0, p.poolKey.currency1])
      .filter(a => a.toLowerCase() !== NATIVE_ETH),
  )];
  const tokenMetaResults = await client.multicall({
    contracts: uniqueNonEth.flatMap(addr => [
      { address: addr, abi: ERC20_ABI, functionName: 'symbol' },
      { address: addr, abi: ERC20_ABI, functionName: 'decimals' },
    ]),
  });
  const tokenMeta = { [NATIVE_ETH]: { symbol: 'ETH', decimals: 18 } };
  uniqueNonEth.forEach((addr, i) => {
    tokenMeta[addr.toLowerCase()] = {
      symbol: tokenMetaResults[i * 2].status === 'success' ? tokenMetaResults[i * 2].result : '???',
      decimals: tokenMetaResults[i * 2 + 1].status === 'success' ? tokenMetaResults[i * 2 + 1].result : 18,
    };
  });

  const stateResults = await client.multicall({
    contracts: positions.flatMap(p => {
      const poolId = getPoolId(p.poolKey.currency0, p.poolKey.currency1, p.poolKey.fee, p.poolKey.tickSpacing, p.poolKey.hooks);
      const salt = ('0x' + p.tokenId.toString(16).padStart(64, '0'));
      return [
        { address: V4_STATE_VIEW, abi: STATE_VIEW_ABI, functionName: 'getSlot0', args: [poolId] },
        { address: V4_STATE_VIEW, abi: STATE_VIEW_ABI, functionName: 'getFeeGrowthGlobals', args: [poolId] },
        { address: V4_STATE_VIEW, abi: STATE_VIEW_ABI, functionName: 'getTickInfo', args: [poolId, p.tickLower] },
        { address: V4_STATE_VIEW, abi: STATE_VIEW_ABI, functionName: 'getTickInfo', args: [poolId, p.tickUpper] },
        { address: V4_STATE_VIEW, abi: STATE_VIEW_ABI, functionName: 'getPositionInfo', args: [poolId, V4_PM_ADDRESS, p.tickLower, p.tickUpper, salt] },
      ];
    }),
  });

  const allAddrs = [...new Set(positions.flatMap(p => [p.poolKey.currency0.toLowerCase(), p.poolKey.currency1.toLowerCase()]))];
  const usdPrices = await getDeFiLlamaPrices(allAddrs.map(a => a === NATIVE_ETH ? WETH_BASE : a));
  const wethPrice = usdPrices[WETH_BASE.toLowerCase()];
  if (wethPrice) usdPrices[NATIVE_ETH] = wethPrice;

  const result = positions.map((p, i) => {
    const b = i * 5;
    const slot0 = stateResults[b].status === 'success' ? stateResults[b].result : null;
    const sqrtPrice = slot0 ? slot0[0] : null;
    const currentTick = slot0 ? slot0[1] : null;
    const inRange = currentTick !== null ? currentTick >= p.tickLower && currentTick < p.tickUpper : null;
    const feeGrowths = stateResults[b+1].status === 'success' ? stateResults[b+1].result : null;
    const fgg0 = feeGrowths ? feeGrowths[0] : 0n;
    const fgg1 = feeGrowths ? feeGrowths[1] : 0n;
    const tld = stateResults[b+2].status === 'success' ? stateResults[b+2].result : null;
    const tud = stateResults[b+3].status === 'success' ? stateResults[b+3].result : null;
    const posInfo = stateResults[b+4].status === 'success' ? stateResults[b+4].result : null;
    const fg0Last = posInfo ? posInfo[1] : 0n;
    const fg1Last = posInfo ? posInfo[2] : 0n;

    const token0Addr = p.poolKey.currency0;
    const token1Addr = p.poolKey.currency1;
    const meta0 = tokenMeta[token0Addr.toLowerCase()] ?? { symbol: '???', decimals: 18 };
    const meta1 = tokenMeta[token1Addr.toLowerCase()] ?? { symbol: '???', decimals: 18 };

    const rawFees0 = currentTick !== null && p.liquidity > 0n
      ? calcAccruedFees(p.liquidity, fgg0, tld?.[2] ?? 0n, tud?.[2] ?? 0n, fg0Last, 0n, currentTick, p.tickLower, p.tickUpper) : 0n;
    const rawFees1 = currentTick !== null && p.liquidity > 0n
      ? calcAccruedFees(p.liquidity, fgg1, tld?.[3] ?? 0n, tud?.[3] ?? 0n, fg1Last, 0n, currentTick, p.tickLower, p.tickUpper) : 0n;

    const fees0 = formatUnits(rawFees0, meta0.decimals);
    const fees1 = formatUnits(rawFees1, meta1.decimals);
    const p0Usd = usdPrices[token0Addr.toLowerCase()] ?? null;
    const p1Usd = usdPrices[token1Addr.toLowerCase()] ?? null;
    const fees0Usd = p0Usd !== null ? parseFloat(fees0) * p0Usd : null;
    const fees1Usd = p1Usd !== null ? parseFloat(fees1) * p1Usd : null;
    const { amount0, amount1 } = sqrtPrice !== null && p.liquidity > 0n
      ? getTokenAmounts(sqrtPrice, p.tickLower, p.tickUpper, p.liquidity, meta0.decimals, meta1.decimals)
      : { amount0: 0, amount1: 0 };

    return {
      tokenId: p.tokenId.toString(),
      version: 'v4',
      token0: { address: token0Addr, symbol: meta0.symbol, decimals: meta0.decimals, priceUsd: p0Usd },
      token1: { address: token1Addr, symbol: meta1.symbol, decimals: meta1.decimals, priceUsd: p1Usd },
      fee: p.poolKey.fee, feeDisplay: formatFee(p.poolKey.fee),
      tickSpacing: p.poolKey.tickSpacing, hooks: p.poolKey.hooks,
      tickLower: p.tickLower, tickUpper: p.tickUpper,
      priceLower: tickToPrice(p.tickLower, meta0.decimals, meta1.decimals).toFixed(6),
      priceUpper: tickToPrice(p.tickUpper, meta0.decimals, meta1.decimals).toFixed(6),
      liquidity: p.liquidity.toString(), hasLiquidity: p.liquidity > 0n, inRange, currentTick,
      fees0, fees1, fees0Usd, fees1Usd,
      totalFeesUsd: fees0Usd !== null && fees1Usd !== null ? fees0Usd + fees1Usd : null,
      amount0, amount1,
      amount0Usd: p0Usd !== null ? amount0 * p0Usd : null,
      amount1Usd: p1Usd !== null ? amount1 * p1Usd : null,
      totalLiquidityUsd: p0Usd !== null && p1Usd !== null ? amount0 * p0Usd + amount1 * p1Usd : null,
      hasFees: rawFees0 > 0n || rawFees1 > 0n,
    };
  });

  return { positions: result };
}

const ALCHEMY_NETWORKS = { base: 'base-mainnet', ethereum: 'eth-mainnet', arbitrum: 'arb-mainnet', robinhood: 'robinhood-mainnet' };

// ── P&L ───────────────────────────────────────────────────────────────────────

export async function getPnl(params) {
  const { tokenId, version, token0Raw, token1Raw } = params;
  if (version !== 'v3' && version !== 'v4') return { error: 'invalid version' };
  if (!process.env.ALCHEMY_API_KEY) return { error: 'ALCHEMY_API_KEY not configured — add it to .env to enable P&L' };
  const chain = lpChain(params.chain || 'base');
  if (version === 'v4' && !chain.v4) return { error: `V4 positions on ${chain.name} are not read` };

  const token0 = { address: getAddress(token0Raw), decimals: parseInt(params.decimals0 ?? '18') };
  const token1 = { address: getAddress(token1Raw), decimals: parseInt(params.decimals1 ?? '18') };
  const tickLower = parseInt(params.tickLower ?? '0'), tickUpper = parseInt(params.tickUpper ?? '0');
  const { positionFlows } = await import('./lp/history.mjs');
  let f;
  try {
    f = await positionFlows({
      chain: chain.key, version, tokenId, token0, token1, manager: chain.v3.npm, tickLower, tickUpper,
      poolId: version === 'v4' ? getPoolId(token0.address, token1.address, parseInt(params.fee ?? '0'), parseInt(params.tickSpacing ?? '0'), params.hooks ?? NATIVE_ETH) : null,
    }, params.client ? { client: params.client } : {});
  } catch (e) {
    return { error: 'P&L could not be read: ' + String(e?.shortMessage ?? e?.message ?? e).split('\n')[0].slice(0, 160) };
  }

  const both = (s) => s.usd0 !== null && s.usd1 !== null ? s.usd0 + s.usd1 : null;
  const priced = (s) => (s.usd0 ?? 0) + (s.usd1 ?? 0);
  return {
    version, mintTimestamp: f.openedAt, deposits: f.deposits,
    entryAmount0: f.in.amount0, entryAmount1: f.in.amount1,
    // Average price paid, over every deposit.
    entryPrice0: f.in.usd0 && f.in.amount0 ? f.in.usd0 / f.in.amount0 : null,
    entryPrice1: f.in.usd1 && f.in.amount1 ? f.in.usd1 / f.in.amount1 : null,
    entryTotalUsd: both(f.in), averageInvestedUsd: f.averageUsd,
    principal0: f.out.amount0, principal1: f.out.amount1, principal0Usd: f.out.usd0, principal1Usd: f.out.usd1,
    withdrawnUsd: both(f.out),
    waiting0: f.waiting.amount0, waiting1: f.waiting.amount1, waitingUsd: both(f.waiting),
    fees0: f.fees.amount0, fees1: f.fees.amount1, fees0Usd: f.fees.usd0, fees1Usd: f.fees.usd1,
    feesCollectedUsd: priced(f.fees), collectionsCount: f.collections,
  };
}

// ── Collect Fees + Auto-Swap WETH→USDC ───────────────────────────────────────

// Uniswap's SwapRouter02 ON BASE. Until 2026-11-27 this was 0x68b3…Fc45, which
// is SwapRouter02 on Ethereum; on Base that address is some other contract that
// accepts the call and does nothing, so the "swap" succeeded, moved no tokens,
// and the collection was recorded as $0.00. Checked on chain: this one's
// factory() is FACTORY_ADDRESS and its WETH9() is WETH_BASE.
const SWAP_ROUTER    = '0x2626664c2603336E57B271c5C0b26F421741e481';
// How far below the quoted price a fee swap may fill before it is refused.
const SWAP_MAX_SLIPPAGE = 0.015;

/**
 * Pure. What a fee collection was worth in dollars.
 * A token that was swapped counts as the USDC it fetched; anything still held
 * counts at its price; a token with no price is listed, not counted as zero.
 */
export function collectionValue({ collected0, collected1, addr0, addr1, sym0, sym1, prices = {}, swappedAddr = null, usdcFromSwap = 0 }) {
  const usdc = USDC_BASE.toLowerCase();
  let valueUsd = 0, priced = 0;
  const unpriced = [];
  for (const [amount, addr, sym] of [[collected0, addr0, sym0], [collected1, addr1, sym1]]) {
    if (!(amount > 0)) continue;
    const a = String(addr ?? "").toLowerCase();
    if (swappedAddr && a === swappedAddr.toLowerCase()) { valueUsd += usdcFromSwap; priced++; continue; }
    const price = a === usdc ? 1 : prices[a];
    if (price > 0) { valueUsd += amount * price; priced++; }
    else unpriced.push(sym);
  }
  return { valueUsd: priced ? valueUsd : null, unpriced };
}
const USDC_BASE      = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WETH_USDC_FEE  = 500; // 0.05% canonical WETH/USDC pool on Base

const SWAP_ROUTER_ABI = [
  { name: 'exactInputSingle', type: 'function', stateMutability: 'payable',
    inputs: [{ name: 'params', type: 'tuple', components: [
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'recipient', type: 'address' },
      { name: 'amountIn', type: 'uint256' },
      { name: 'amountOutMinimum', type: 'uint256' },
      { name: 'sqrtPriceLimitX96', type: 'uint160' },
    ]}],
    outputs: [{ name: 'amountOut', type: 'uint256' }] },
];

const ERC20_APPROVE_ABI = [
  { name: 'approve', type: 'function', stateMutability: 'nonpayable',
    inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }],
    outputs: [{ name: '', type: 'bool' }] },
  { name: 'allowance', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }] },
];

const COLLECT_EVENT = parseAbiItem(
  'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)'
);

/**
 * Collect a V3 position's fees. With `swap: true`, any WETH collected is then
 * swapped to USDC in a second transaction; without it the fees stay as they
 * were collected. Until 2026-11-27 the swap always happened.
 */
export async function collectAndSwap(tokenId, recipientAddress, privateKey, token0, token1, { swap = false } = {}) {
  const account = privateKeyToAccount(privateKey);
  const rpc = getAlchemyUrl();
  const walletClient = createWalletClient({ account, chain: base, transport: http(rpc) });
  const client = createClient();
  const MAX_UINT128 = (2n ** 128n) - 1n;
  const recipient = getAddress(recipientAddress);
  const tid = BigInt(tokenId);

  // 1. Collect fees
  const collectHash = await walletClient.writeContract({
    address: NPM_ADDRESS,
    abi: COLLECT_ABI,
    functionName: 'collect',
    args: [{ tokenId: tid, recipient, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
  });
  const collectReceipt = await client.waitForTransactionReceipt({ hash: collectHash });

  // 2. Parse Collect event to get exact amounts
  let rawAmount0 = 0n, rawAmount1 = 0n;
  for (const log of collectReceipt.logs) {
    try {
      const decoded = decodeEventLog({ abi: [COLLECT_EVENT], data: log.data, topics: log.topics });
      if (decoded.eventName === 'Collect' && decoded.args.tokenId === tid) {
        rawAmount0 = decoded.args.amount0;
        rawAmount1 = decoded.args.amount1;
        break;
      }
    } catch {}
  }

  const dec0 = token0?.decimals ?? 18;
  const dec1 = token1?.decimals ?? 6;
  const sym0 = token0?.symbol ?? 'TOKEN0';
  const sym1 = token1?.symbol ?? 'TOKEN1';
  const addr0 = token0?.address?.toLowerCase() ?? '';
  const addr1 = token1?.address?.toLowerCase() ?? '';

  const collected0 = parseFloat(formatUnits(rawAmount0, dec0));
  const collected1 = parseFloat(formatUnits(rawAmount1, dec1));

  // 3. Identify WETH token and swap it to USDC if collected
  const isWeth0 = addr0 === WETH_BASE.toLowerCase();
  const isWeth1 = addr1 === WETH_BASE.toLowerCase();
  const wethAmount = isWeth0 ? rawAmount0 : isWeth1 ? rawAmount1 : 0n;
  const wethDecimals = isWeth0 ? dec0 : dec1;

  let swapHash = null;
  let usdcFromSwap = 0;
  let swapNote = null;               // why WETH was collected but not turned into USDC

  // Dollar prices for what was collected: to value it, and to refuse a bad swap fill.
  const prices = await getDeFiLlamaPrices([addr0, addr1].filter(Boolean));
  const wethPrice = prices[WETH_BASE.toLowerCase()];
  if (swap && wethAmount > 0n && !(wethPrice > 0)) swapNote = "WETH was not swapped: no price was available to check the fill against.";

  if (swap && wethAmount > 0n && wethPrice > 0) {
    const expectedUsdc = parseFloat(formatUnits(wethAmount, wethDecimals)) * wethPrice;
    const minOut = BigInt(Math.floor(expectedUsdc * (1 - SWAP_MAX_SLIPPAGE) * 1e6));
    // Approve WETH to SwapRouter if needed
    const allowance = await client.readContract({
      address: WETH_BASE,
      abi: ERC20_APPROVE_ABI,
      functionName: 'allowance',
      args: [recipient, SWAP_ROUTER],
    });
    if (allowance < wethAmount) {
      const approveHash = await walletClient.writeContract({
        address: WETH_BASE,
        abi: ERC20_APPROVE_ABI,
        functionName: 'approve',
        args: [SWAP_ROUTER, wethAmount],
      });
      await client.waitForTransactionReceipt({ hash: approveHash });
    }

    // Swap WETH → USDC, refused by the router if it would fill worse than the limit above
    try {
    swapHash = await walletClient.writeContract({
      address: SWAP_ROUTER,
      abi: SWAP_ROUTER_ABI,
      functionName: 'exactInputSingle',
      args: [{
        tokenIn: WETH_BASE,
        tokenOut: USDC_BASE,
        fee: WETH_USDC_FEE,
        recipient,
        amountIn: wethAmount,
        amountOutMinimum: minOut,
        sqrtPriceLimitX96: 0n,
      }],
    });
    } catch (e) {
      // The fees are already collected and in the wallet. Say the swap did not happen; do not fail the collection.
      swapNote = `WETH was not swapped: ${String(e.shortMessage ?? e.message).slice(0, 140)}`;
    }
    const swapReceipt = swapHash ? await client.waitForTransactionReceipt({ hash: swapHash }) : { logs: [] };

    // Read USDC received from Transfer event (simpler than parsing swap return)
    const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const usdcAddrLower = USDC_BASE.toLowerCase();
    for (const log of swapReceipt.logs) {
      if (
        log.address.toLowerCase() === usdcAddrLower &&
        log.topics[0] === TRANSFER_TOPIC &&
        log.topics[2]?.toLowerCase().endsWith(recipient.toLowerCase().slice(2).padStart(64, '0').slice(-40))
      ) {
        usdcFromSwap = parseFloat(formatUnits(BigInt(log.data), 6));
        break;
      }
    }
    // A swap that paid out nothing is not a swap, whatever its status says.
    if (swapHash && !(usdcFromSwap > 0)) swapNote = "The swap transaction went through but no USDC arrived. The WETH is still in the wallet.";
  }
  const swapped = usdcFromSwap > 0;

  // 4. Tally total USDC equivalent
  const isUsdc1 = addr1 === USDC_BASE.toLowerCase();
  const isUsdc0 = addr0 === USDC_BASE.toLowerCase();
  const directUsdc = isUsdc1 ? collected1 : isUsdc0 ? collected0 : 0;
  const usdcTotal = directUsdc + usdcFromSwap;
  // What it was all worth, whether or not anything was swapped
  const { valueUsd, unpriced } = collectionValue({
    collected0, collected1, addr0, addr1, sym0, sym1, prices,
    swappedAddr: swapped ? WETH_BASE : null, usdcFromSwap,
  });

  return {
    collectHash,
    swapHash: swapped ? swapHash : null,
    failedSwapHash: !swapped ? swapHash : null,
    swapNote,
    valueUsd, unpriced,
    collected0,
    collected1,
    sym0, sym1,
    wethSwapped: swapped ? parseFloat(formatUnits(wethAmount, wethDecimals)) : 0,
    usdcFromSwap,
    directUsdc,
    usdcTotal,
    pool: `${sym0}/${sym1}`,
  };
}
