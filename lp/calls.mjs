/**
 * lp/calls.mjs — the contract calls that change a position. Pure: nothing is read or sent here.
 *
 * Each builder returns one transaction:
 *   { to, abi, functionName, args, value, label, watch }
 * `label` is the sentence shown to the owner. `watch` says which event proves it
 * landed (a vault's other device sends the transaction, so the app has to
 * recognise it on chain rather than wait for a hash of its own).
 *
 * V4 actions and their fields are from v4-periphery (libraries/Actions.sol,
 * PositionManager). Each was run read-only against a real position on
 * 2026-11-30 before any was signed.
 */

import { encodeAbiParameters, encodeFunctionData, getAbiItem, parseAbi } from "viem";
import { lpChain, managerFor } from "./chains.mjs";
import { V3_NPM_ABI, V4_PM_ABI, ERC20_ABI } from "./positions.mjs";

const MAX_U128 = (1n << 128n) - 1n;
const MAX_U160 = (1n << 160n) - 1n;
const MAX_U48 = (1n << 48n) - 1n;

export const V4 = { INCREASE: 0x00, DECREASE: 0x01, MINT: 0x02, SETTLE_PAIR: 0x0d, TAKE: 0x0e, TAKE_PAIR: 0x11, CLOSE_CURRENCY: 0x12, SWEEP: 0x14 };
const POOL_KEY = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] };
const V4_FIELDS = {
  [V4.INCREASE]: [{ type: "uint256" }, { type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "bytes" }],
  [V4.DECREASE]: [{ type: "uint256" }, { type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "bytes" }],
  [V4.MINT]: [POOL_KEY, { type: "int24" }, { type: "int24" }, { type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "address" }, { type: "bytes" }],
  [V4.SETTLE_PAIR]: [{ type: "address" }, { type: "address" }],
  [V4.TAKE]: [{ type: "address" }, { type: "address" }, { type: "uint256" }],
  [V4.TAKE_PAIR]: [{ type: "address" }, { type: "address" }, { type: "address" }],
  [V4.CLOSE_CURRENCY]: [{ type: "address" }],
  [V4.SWEEP]: [{ type: "address" }, { type: "address" }],
};
/** The `unlockData` of PositionManager.modifyLiquidities: the actions, then one encoded argument list each. */
export function v4Plan(steps) {
  const actions = "0x" + steps.map(([a]) => a.toString(16).padStart(2, "0")).join("");
  const params = steps.map(([a, values]) => encodeAbiParameters(V4_FIELDS[a], values));
  return encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, params]);
}

export const PERMIT2_ABI = parseAbi([
  "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  "event Approval(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration)",
]);
export const POOL_MANAGER_EVENTS = parseAbi(["event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)"]);

const ev = (abi, name) => getAbiItem({ abi, name });
const deadlineIn = (now, minutes = 20) => BigInt(Math.floor(now / 1000) + minutes * 60);
/** The same transaction as raw calldata, for a read-only run. */
export const callData = tx => encodeFunctionData({ abi: tx.abi, functionName: tx.functionName, args: tx.args });

/**
 * The service fee (lp/fee.mjs), as V4 steps: exactly the share of each fee token to the fee address.
 * An amount of 0 means "everything owed" to a V4 TAKE, so a zero share gets no step at all.
 */
const v4FeeSteps = (p, fee) => (!fee ? [] : [[p.poolKey.currency0, fee.cut0], [p.poolKey.currency1, fee.cut1]].filter(([, cut]) => cut > 0n).map(([currency, cut]) => [V4.TAKE, [currency, fee.to, cut]]));
/** The same in V3: one `collect` for exactly the share, paid to the fee address. Before any liquidity comes out, so only fees are owed. */
const v3FeeCalls = (tokenId, fee) => (fee && (fee.cut0 > 0n || fee.cut1 > 0n)
  ? [encodeFunctionData({ abi: V3_NPM_ABI, functionName: "collect", args: [{ tokenId, recipient: fee.to, amount0Max: fee.cut0, amount1Max: fee.cut1 }] })] : []);

/**
 * Take `liquidity` out of a position and pay it, with every uncollected fee, to the owner.
 * V3: decreaseLiquidity + collect in one multicall. V4: DECREASE_LIQUIDITY + TAKE_PAIR.
 * The minimums cover the liquidity taken out; fees come on top in both versions.
 */
export function removeTx(p, { liquidity, amount0Min, amount1Min, fee = null, now = Date.now() }) {
  const tokenId = BigInt(p.tokenId), deadline = deadlineIn(now);
  const label = `Remove liquidity from ${p.pair} position #${p.tokenId} on ${p.chainName}`;
  if (p.version === "v3") {
    const collect = encodeFunctionData({ abi: V3_NPM_ABI, functionName: "collect", args: [{ tokenId, recipient: p.owner, amount0Max: MAX_U128, amount1Max: MAX_U128 }] });
    const calls = [...v3FeeCalls(tokenId, fee), ...(liquidity > 0n
      ? [encodeFunctionData({ abi: V3_NPM_ABI, functionName: "decreaseLiquidity", args: [{ tokenId, liquidity, amount0Min, amount1Min, deadline }] }), collect]
      : [collect])];
    return { to: p.manager, abi: V3_NPM_ABI, functionName: "multicall", args: [calls], value: 0n, label,
      watch: { address: p.manager, event: ev(V3_NPM_ABI, "Collect"), args: { tokenId } } };
  }
  const plan = v4Plan([
    [V4.DECREASE, [tokenId, liquidity, amount0Min, amount1Min, "0x"]],
    ...v4FeeSteps(p, fee),
    [V4.TAKE_PAIR, [p.poolKey.currency0, p.poolKey.currency1, p.owner]],
  ]);
  return { to: p.manager, abi: V4_PM_ABI, functionName: "modifyLiquidities", args: [plan, deadline], value: 0n, label, watch: v4Watch(p) };
}

/**
 * Add to a position. V3: increaseLiquidity pulls up to the desired amounts.
 * V4: INCREASE_LIQUIDITY for an exact liquidity, each currency closed (paid from the
 * wallet through Permit2, or paid out if the position's own fees more than cover it),
 * and unused ETH swept back.
 */
export function addTx(p, { liquidity, amount0, amount1, amount0Min, amount1Min, payFromFees = false, fee = null, now = Date.now() }) {
  const tokenId = BigInt(p.tokenId), deadline = deadlineIn(now);
  const label = `Add liquidity to ${p.pair} position #${p.tokenId} on ${p.chainName}`;
  if (p.version === "v3") {
    return { to: p.manager, abi: V3_NPM_ABI, functionName: "increaseLiquidity", args: [{ tokenId, amount0Desired: amount0, amount1Desired: amount1, amount0Min, amount1Min, deadline }], value: 0n, label,
      watch: { address: p.manager, event: ev(V3_NPM_ABI, "IncreaseLiquidity"), args: { tokenId } } };
  }
  const steps = [
    [V4.INCREASE, [tokenId, liquidity, amount0, amount1, "0x"]],
    ...(payFromFees ? v4FeeSteps(p, fee) : []),          // compounding: the share of the fees leaves before the rest is settled
    [V4.CLOSE_CURRENCY, [p.poolKey.currency0]],
    [V4.CLOSE_CURRENCY, [p.poolKey.currency1]],
  ];
  // In V4 the native side is always currency0. When the position's own fees pay (compounding), no ETH is sent.
  const value = p.token0.native && !payFromFees ? amount0 : 0n;
  if (value > 0n) steps.push([V4.SWEEP, [p.poolKey.currency0, p.owner]]);
  return { to: p.manager, abi: V4_PM_ABI, functionName: "modifyLiquidities", args: [v4Plan(steps), deadline], value, label, watch: v4Watch(p) };
}

/** Open a new position in the same pool as `p`, owned by `p.owner`. */
export function mintTx(p, { tickLower, tickUpper, liquidity, amount0, amount1, amount0Min, amount1Min, now = Date.now() }) {
  const deadline = deadlineIn(now);
  const label = `Open a new ${p.pair} position on ${p.chainName}`;
  if (p.version === "v3") {
    return { to: p.manager, abi: V3_NPM_ABI, functionName: "mint", value: 0n, label,
      args: [{ token0: p.token0.address, token1: p.token1.address, fee: p.fee, tickLower, tickUpper, amount0Desired: amount0, amount1Desired: amount1, amount0Min, amount1Min, recipient: p.owner, deadline }],
      watch: { address: p.manager, event: ev(V3_NPM_ABI, "Transfer"), args: { from: "0x0000000000000000000000000000000000000000", to: p.owner } } };
  }
  const steps = [
    [V4.MINT, [p.poolKey, tickLower, tickUpper, liquidity, amount0, amount1, p.owner, "0x"]],
    [V4.SETTLE_PAIR, [p.poolKey.currency0, p.poolKey.currency1]],
  ];
  const value = p.token0.native ? amount0 : 0n;
  if (value > 0n) steps.push([V4.SWEEP, [p.poolKey.currency0, p.owner]]);
  return { to: p.manager, abi: V4_PM_ABI, functionName: "modifyLiquidities", args: [v4Plan(steps), deadline], value, label,
    watch: { address: p.manager, event: ev(V4_PM_ABI, "Transfer"), args: { from: "0x0000000000000000000000000000000000000000", to: p.owner } } };
}

/** Collect a V3 position's fees to its owner. (A V4 position's fees come out with any change to it.) */
export function collectTx(p, { fee = null } = {}) {
  const tokenId = BigInt(p.tokenId), mine = { tokenId, recipient: p.owner, amount0Max: MAX_U128, amount1Max: MAX_U128 }, first = v3FeeCalls(tokenId, fee);
  return { to: p.manager, abi: V3_NPM_ABI, ...(first.length
    ? { functionName: "multicall", args: [[...first, encodeFunctionData({ abi: V3_NPM_ABI, functionName: "collect", args: [mine] })]] }
    : { functionName: "collect", args: [mine] }), value: 0n,
    label: `Collect the fees of ${p.pair} position #${p.tokenId} on ${p.chainName}`,
    watch: { address: p.manager, event: ev(V3_NPM_ABI, "Collect"), args: { tokenId } } };
}

export const SWAP_ROUTER_ABI = parseAbi([
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
]);
const V3_POOL_EVENTS = parseAbi(["event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"]);

/** Swap one of a V3 position's tokens for the other, in the position's own pool, paid to the owner. */
export function swapTx(p, { zeroForOne, amountIn, amountOutMinimum }) {
  const c = lpChain(p.chain), tin = zeroForOne ? p.token0 : p.token1, tout = zeroForOne ? p.token1 : p.token0;
  return { to: c.v3.router, abi: SWAP_ROUTER_ABI, functionName: "exactInputSingle", value: 0n,
    args: [{ tokenIn: tin.address, tokenOut: tout.address, fee: p.fee, recipient: p.owner, amountIn, amountOutMinimum, sqrtPriceLimitX96: 0n }],
    label: `Swap ${tin.symbol} for ${tout.symbol} on ${p.chainName}`,
    watch: { address: p.pool, event: V3_POOL_EVENTS[0], args: { recipient: p.owner } } };
}

function v4Watch(p) {
  const c = lpChain(p.chain);
  return { address: c.v4.poolManager, event: POOL_MANAGER_EVENTS[0], args: { id: p.poolId, sender: managerFor(c, "v4") }, salt: BigInt(p.tokenId) };
}

/** Let `spender` move exactly `amount` of a token. Exact, never unlimited: the allowance is used up by the action that follows. */
export function approveTx(chain, token, spender, amount, owner) {
  return { to: token.address, abi: ERC20_ABI, functionName: "approve", args: [spender, amount], value: 0n,
    label: `Allow Uniswap to move ${token.symbol} on ${lpChain(chain).name}`,
    watch: { address: token.address, event: ev(ERC20_ABI, "Approval"), args: { owner, spender } } };
}

/** V4 moves tokens through Permit2: the token allows Permit2, and Permit2 allows the position manager for 30 minutes. */
export function permit2ApproveTx(chain, token, amount, owner, now = Date.now()) {
  const c = lpChain(chain);
  if (amount > MAX_U160) throw new Error("That amount is larger than Permit2 can allow.");
  const expiration = BigInt(Math.floor(now / 1000) + 30 * 60);
  return { to: c.permit2, abi: PERMIT2_ABI, functionName: "approve", args: [token.address, c.v4.pm, amount, expiration > MAX_U48 ? MAX_U48 : expiration], value: 0n,
    label: `Allow the Uniswap V4 position manager to move ${token.symbol} for 30 minutes`,
    watch: { address: c.permit2, event: ev(PERMIT2_ABI, "Approval"), args: { owner, token: token.address, spender: c.v4.pm } } };
}
