/**
 * lp/positions.mjs — one Uniswap position, read from its chain.
 *
 * Every action re-reads the position here before it previews or signs: the page's
 * copy can be minutes old. Amounts are BigInt in the token's smallest unit.
 * Works for V3 (NonfungiblePositionManager) and V4 (PositionManager + StateView).
 */

import { encodeAbiParameters, keccak256, parseAbi, getAddress, formatUnits } from "viem";
import { lpChain, lpClient, managerFor, NATIVE } from "./chains.mjs";
import { amountsForLiquidity, feesOwed } from "./math.mjs";

const MAX_U128 = (1n << 128n) - 1n;

export const V3_NPM_ABI = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }",
  "struct DecreaseParams { uint256 tokenId; uint128 liquidity; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }",
  "struct IncreaseParams { uint256 tokenId; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }",
  "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
  "function collect(CollectParams params) payable returns (uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity(DecreaseParams params) payable returns (uint256 amount0, uint256 amount1)",
  "function increaseLiquidity(IncreaseParams params) payable returns (uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);
const V3_FACTORY_ABI = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const V3_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  "function tickSpacing() view returns (int24)",
]);
export const V4_PM_ABI = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getPoolAndPositionInfo(uint256 tokenId) view returns (PoolKey poolKey, uint256 info)",
  "function getPositionLiquidity(uint256 tokenId) view returns (uint128)",
  "function nextTokenId() view returns (uint256)",
  "function modifyLiquidities(bytes unlockData, uint256 deadline) payable",
  "event Transfer(address indexed from, address indexed to, uint256 indexed id)",
]);
const V4_STATE_ABI = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getFeeGrowthInside(bytes32 poolId, int24 tickLower, int24 tickUpper) view returns (uint256 feeGrowthInside0X128, uint256 feeGrowthInside1X128)",
  "function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128)",
]);
export const ERC20_ABI = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);

export const v4PoolId = k => keccak256(encodeAbiParameters(
  [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
  [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
export const v4Salt = tokenId => `0x${BigInt(tokenId).toString(16).padStart(64, "0")}`;

const int24 = v => { const n = Number(v & 0xffffffn); return n >= 0x800000 ? n - 0x1000000 : n; };
const isNative = a => String(a).toLowerCase() === NATIVE;

async function tokenMeta(client, address) {
  if (isNative(address)) return { address: NATIVE, symbol: "ETH", decimals: 18, native: true };
  const [sym, dec] = await Promise.all([
    client.readContract({ address, abi: ERC20_ABI, functionName: "symbol" }).catch(() => null),
    client.readContract({ address, abi: ERC20_ABI, functionName: "decimals" }),      // without decimals no amount can be shown: let it fail
  ]);
  return { address: getAddress(address), symbol: sym || `${address.slice(0, 6)}…`, decimals: Number(dec), native: false };
}

/**
 * @param {{ chain: string, version: "v3"|"v4", tokenId: string|bigint }} ref
 * @returns the position as the chain has it now. Throws when it does not exist.
 */
export async function readPosition(ref, deps = {}) {
  if (ref.pool) return readPool(ref, deps);
  const chain = lpChain(ref.chain), version = ref.version === "v4" ? "v4" : "v3";
  if (!/^[0-9]+$/.test(String(ref.tokenId ?? ""))) throw new Error("A position is named by its number.");
  const tokenId = BigInt(ref.tokenId), manager = managerFor(chain, version);
  const client = deps.client ?? lpClient(chain.key);
  const base = { chain: chain.key, chainName: chain.name, version, tokenId: tokenId.toString(), manager };

  if (version === "v3") {
    const [owner, p] = await Promise.all([
      client.readContract({ address: manager, abi: V3_NPM_ABI, functionName: "ownerOf", args: [tokenId] }),
      client.readContract({ address: manager, abi: V3_NPM_ABI, functionName: "positions", args: [tokenId] }),
    ]).catch(e => { throw new Error(`Position #${tokenId} could not be read on ${chain.name}: ${String(e.shortMessage ?? e.message).slice(0, 120)}`); });
    const [, , t0, t1, fee, tickLower, tickUpper, liquidity, , , owed0, owed1] = p;
    const pool = await client.readContract({ address: chain.v3.factory, abi: V3_FACTORY_ABI, functionName: "getPool", args: [t0, t1, fee] });
    if (isNative(pool)) throw new Error(`The pool of position #${tokenId} was not found on ${chain.name}.`);
    const [slot0, tickSpacing, token0, token1] = await Promise.all([
      client.readContract({ address: pool, abi: V3_POOL_ABI, functionName: "slot0" }),
      client.readContract({ address: pool, abi: V3_POOL_ABI, functionName: "tickSpacing" }),
      tokenMeta(client, t0), tokenMeta(client, t1),
    ]);
    // What a collect would pay now. The position manager brings the fee count up to date as part of it.
    let fees0 = owed0, fees1 = owed1, feesExact = false;
    try {
      const sim = await client.simulateContract({ account: owner, address: manager, abi: V3_NPM_ABI, functionName: "collect", args: [{ tokenId, recipient: owner, amount0Max: MAX_U128, amount1Max: MAX_U128 }] });
      [fees0, fees1] = sim.result; feesExact = true;
    } catch { /* the amounts already owed are a floor */ }
    return finish({ ...base, owner: getAddress(owner), token0, token1, fee, tickSpacing, hooks: null, pool: getAddress(pool), poolKey: null, tickLower, tickUpper, liquidity, sqrtPriceX96: slot0[0], tick: slot0[1], fees0, fees1, feesExact });
  }

  const [owner, info, liquidity] = await Promise.all([
    client.readContract({ address: manager, abi: V4_PM_ABI, functionName: "ownerOf", args: [tokenId] }),
    client.readContract({ address: manager, abi: V4_PM_ABI, functionName: "getPoolAndPositionInfo", args: [tokenId] }),
    client.readContract({ address: manager, abi: V4_PM_ABI, functionName: "getPositionLiquidity", args: [tokenId] }),
  ]).catch(e => { throw new Error(`Position #${tokenId} could not be read on ${chain.name}: ${String(e.shortMessage ?? e.message).slice(0, 120)}`); });
  const [poolKey, packed] = info;
  const tickLower = int24(packed >> 8n), tickUpper = int24(packed >> 32n), poolId = v4PoolId(poolKey);
  const view = { address: chain.v4.stateView, abi: V4_STATE_ABI };
  const [slot0, inside, last, token0, token1] = await Promise.all([
    client.readContract({ ...view, functionName: "getSlot0", args: [poolId] }),
    client.readContract({ ...view, functionName: "getFeeGrowthInside", args: [poolId, tickLower, tickUpper] }),
    client.readContract({ ...view, functionName: "getPositionInfo", args: [poolId, manager, tickLower, tickUpper, v4Salt(tokenId)] }),
    tokenMeta(client, poolKey.currency0), tokenMeta(client, poolKey.currency1),
  ]);
  return finish({
    ...base, owner: getAddress(owner), token0, token1, fee: poolKey.fee, tickSpacing: poolKey.tickSpacing, hooks: getAddress(poolKey.hooks), pool: null, poolId,
    poolKey: { currency0: getAddress(poolKey.currency0), currency1: getAddress(poolKey.currency1), fee: poolKey.fee, tickSpacing: poolKey.tickSpacing, hooks: getAddress(poolKey.hooks) },
    tickLower, tickUpper, liquidity, sqrtPriceX96: slot0[0], tick: slot0[1],
    fees0: feesOwed(inside[0], last[1], liquidity), fees1: feesOwed(inside[1], last[2], liquidity), feesExact: true,
  });
}

function finish(p) {
  if (p.sqrtPriceX96 === 0n) throw new Error(`The pool of position #${p.tokenId} has no price: it was never started.`);
  const { amount0, amount1 } = amountsForLiquidity(p.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity);
  return { ...p, principal0: amount0, principal1: amount1, inRange: p.tick >= p.tickLower && p.tick < p.tickUpper, pair: `${p.token0.symbol}/${p.token1.symbol}` };
}

const V3_POOL_ID_ABI = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)", "function fee() view returns (uint24)"]);

/**
 * A Uniswap V3 pool, checked against the chain's own factory: an address that merely answers like a pool is refused.
 * → { chain, address, token0, token1, fee, tickSpacing, sqrtPriceX96, tick }
 */
export async function readPoolInfo(chainKey, address, deps = {}) {
  const chain = lpChain(chainKey), client = deps.client ?? lpClient(chain.key);
  if (/^0x[0-9a-fA-F]{64}$/.test(String(address ?? ""))) return readV4PoolInfo(chain, client, String(address).toLowerCase());
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(address ?? ""))) throw new Error("A pool is named by its contract address (V3) or its pool ID (V4).");
  const pool = getAddress(address);
  const at = { address: pool, abi: V3_POOL_ID_ABI };
  let t0, t1, fee;
  try { [t0, t1, fee] = await Promise.all([client.readContract({ ...at, functionName: "token0" }), client.readContract({ ...at, functionName: "token1" }), client.readContract({ ...at, functionName: "fee" })]); }
  catch { throw new Error(`${pool.slice(0, 6)}…${pool.slice(-4)} is not a Uniswap V3 pool on ${chain.name}.`); }
  const real = await client.readContract({ address: chain.v3.factory, abi: V3_FACTORY_ABI, functionName: "getPool", args: [t0, t1, fee] });
  if (getAddress(real) !== pool) throw new Error(`${pool.slice(0, 6)}…${pool.slice(-4)} answers like a pool but Uniswap's factory on ${chain.name} did not create it. It was not added.`);
  const [slot0, tickSpacing, token0, token1] = await Promise.all([
    client.readContract({ address: pool, abi: V3_POOL_ABI, functionName: "slot0" }),
    client.readContract({ address: pool, abi: V3_POOL_ABI, functionName: "tickSpacing" }),
    tokenMeta(client, t0), tokenMeta(client, t1),
  ]);
  return { chain: chain.key, chainName: chain.name, version: "v3", address: pool, token0, token1, fee, tickSpacing, hooks: null, poolKey: null, poolId: null, sqrtPriceX96: slot0[0], tick: slot0[1] };
}

const V4_POOL_KEYS_ABI = parseAbi(["function poolKeys(bytes25 poolId) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)"]);

/**
 * A Uniswap V4 pool by its ID. A V4 pool is not a contract: its ID is the hash of its two tokens, fee,
 * tick spacing and hook. The position manager remembers those for any pool a position was ever opened in
 * through it, and the ID is accepted only if hashing what it returns gives the ID back.
 */
async function readV4PoolInfo(chain, client, poolId) {
  const tag = `${poolId.slice(0, 10)}…${poolId.slice(-4)}`;
  if (!chain.v4) throw new Error(`Uniswap V4 pools on ${chain.name} are not handled by the app.`);
  const k = await client.readContract({ address: chain.v4.pm, abi: V4_POOL_KEYS_ABI, functionName: "poolKeys", args: [poolId.slice(0, 52)] })
    .catch(() => { throw new Error(`${tag} could not be looked up on ${chain.name}.`); });
  const poolKey = { currency0: getAddress(k[0]), currency1: getAddress(k[1]), fee: k[2], tickSpacing: k[3], hooks: getAddress(k[4]) };
  if (poolKey.tickSpacing === 0) throw new Error(`${tag} is not a Uniswap V4 pool that anyone has opened a position in on ${chain.name}.`);
  if (v4PoolId(poolKey).toLowerCase() !== poolId) throw new Error(`${tag}: what ${chain.name} returned for it is another pool. It was not added.`);
  const [slot0, token0, token1] = await Promise.all([
    client.readContract({ address: chain.v4.stateView, abi: V4_STATE_ABI, functionName: "getSlot0", args: [poolId] }),
    tokenMeta(client, poolKey.currency0), tokenMeta(client, poolKey.currency1),
  ]);
  return { chain: chain.key, chainName: chain.name, version: "v4", address: poolId, token0, token1, fee: poolKey.fee, tickSpacing: poolKey.tickSpacing, hooks: poolKey.hooks, poolKey, poolId, sqrtPriceX96: slot0[0], tick: slot0[1] };
}

/**
 * A pool seen as a position that does not exist yet, owned by `ref.wallet`: what `open` needs to make the first one.
 * `tokenId` is null and it holds nothing.
 */
export async function readPool(ref, deps = {}) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(ref.wallet ?? ""))) throw new Error("Choose the wallet that will hold the position.");
  const info = await readPoolInfo(ref.chain, ref.pool, deps), chain = lpChain(info.chain);
  if (info.sqrtPriceX96 === 0n) throw new Error("This pool has no price: it was never started.");
  return {
    chain: info.chain, chainName: info.chainName, version: info.version, tokenId: null, manager: info.version === "v4" ? chain.v4.pm : chain.v3.npm, owner: getAddress(ref.wallet),
    token0: info.token0, token1: info.token1, fee: info.fee, tickSpacing: info.tickSpacing, hooks: info.hooks, pool: info.version === "v4" ? null : info.address, poolKey: info.poolKey, poolId: info.poolId,
    tickLower: 0, tickUpper: 0, liquidity: 0n, sqrtPriceX96: info.sqrtPriceX96, tick: info.tick, fees0: 0n, fees1: 0n, feesExact: true,
    principal0: 0n, principal1: 0n, inRange: false, pair: `${info.token0.symbol}/${info.token1.symbol}`,
  };
}

/** What `owner` holds of each of the position's two tokens (ETH itself for a native side). */
export async function readBalances(position, owner, deps = {}) {
  const client = deps.client ?? lpClient(position.chain);
  const one = t => t.native ? client.getBalance({ address: owner }) : client.readContract({ address: t.address, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] });
  const [balance0, balance1, eth] = await Promise.all([one(position.token0), one(position.token1), client.getBalance({ address: owner })]);
  return { balance0, balance1, eth };
}

/** A token amount as a plain number, for showing. */
export const toNumber = (raw, decimals) => parseFloat(formatUnits(BigInt(raw), decimals));
