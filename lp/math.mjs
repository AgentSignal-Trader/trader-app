/**
 * lp/math.mjs — the arithmetic of a concentrated liquidity position, in whole numbers.
 *
 * The same sums the Uniswap contracts do (TickMath, SqrtPriceMath, LiquidityAmounts),
 * with BigInt, so a preview says what the chain will say. Uniswap V3 and V4 share
 * this maths. Nothing here reads the chain or knows about a wallet.
 */

export const Q96 = 1n << 96n;
export const MIN_TICK = -887272, MAX_TICK = 887272;
const MAX_U256 = (1n << 256n) - 1n;

const TICK_STEPS = [
  0xfff97272373d413259a46990580e213an, 0xfff2e50f5f656932ef12357cf3c7fdccn, 0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n, 0xff2ea16466c96a3843ec78b326b52861n,
  0xfe5dee046a99a2a811c461f1969c3053n, 0xfcbe86c7900a88aedcffc83b479aa3a4n, 0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n, 0xd097f3bdfd2022b8845ad8f792aa5825n,
  0xa9f746462d870fdf8a65dc1f90e061e5n, 0x70d869a156d2a1b890bb3df62baf32f7n, 0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n, 0x2216e584f5fa1ea926041bedfe98n,
  0x48a170391f7dc42444e8fa2n,
];

/** sqrt(1.0001^tick) × 2^96, as TickMath.getSqrtRatioAtTick gives it. */
export function sqrtRatioAtTick(tick) {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`Tick ${tick} is outside what a pool allows.`);
  const abs = BigInt(Math.abs(tick));
  let ratio = (abs & 1n) ? 0xfffcb933bd6fad37aa2d162d1a594001n : 1n << 128n;
  TICK_STEPS.forEach((m, i) => { if (abs & (2n << BigInt(i))) ratio = (ratio * m) >> 128n; });
  if (tick > 0) ratio = MAX_U256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

/** The tick whose price is at or just under this sqrt price (TickMath.getTickAtSqrtRatio). */
export function tickAtSqrtRatio(sqrtPriceX96) {
  let lo = MIN_TICK, hi = MAX_TICK;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (sqrtRatioAtTick(mid) <= sqrtPriceX96) lo = mid; else hi = mid - 1;
  }
  return lo;
}

const mulDivUp = (a, b, d) => { const p = a * b; return p / d + (p % d === 0n ? 0n : 1n); };

/**
 * What `liquidity` in [tickLower, tickUpper] is made of at this price.
 * Rounded down: what taking it out pays. With `roundUp`, what putting it in costs.
 */
export function amountsForLiquidity(sqrtPriceX96, tickLower, tickUpper, liquidity, { roundUp = false } = {}) {
  const a = sqrtRatioAtTick(tickLower), b = sqrtRatioAtTick(tickUpper);
  const p = sqrtPriceX96 < a ? a : sqrtPriceX96 > b ? b : sqrtPriceX96;
  const L = BigInt(liquidity);
  const amt0 = (lo, hi) => roundUp ? mulDivUp(mulDivUp(L << 96n, hi - lo, hi), 1n, lo) : ((L << 96n) * (hi - lo) / hi) / lo;
  const amt1 = (lo, hi) => roundUp ? mulDivUp(L, hi - lo, Q96) : L * (hi - lo) / Q96;
  return { amount0: p < b ? amt0(p, b) : 0n, amount1: p > a ? amt1(a, p) : 0n };
}

/** The most liquidity these two amounts can make in the range at this price (LiquidityAmounts). */
export function liquidityForAmounts(sqrtPriceX96, tickLower, tickUpper, amount0, amount1) {
  const a = sqrtRatioAtTick(tickLower), b = sqrtRatioAtTick(tickUpper);
  const from0 = (lo, hi) => BigInt(amount0) * (lo * hi / Q96) / (hi - lo);
  const from1 = (lo, hi) => BigInt(amount1) * Q96 / (hi - lo);
  if (sqrtPriceX96 <= a) return from0(a, b);
  if (sqrtPriceX96 >= b) return from1(a, b);
  const l0 = from0(sqrtPriceX96, b), l1 = from1(a, sqrtPriceX96);
  return l0 < l1 ? l0 : l1;
}

/** `amount` less `bps` hundredths of a percent, rounded down. The least a transaction will accept. */
export const lessBps = (amount, bps) => BigInt(amount) * BigInt(10_000 - bps) / 10_000n;

/** A share of a whole, in hundredths of a percent. 10000 is all of it, exactly. */
export const shareOf = (amount, bps) => bps >= 10_000 ? BigInt(amount) : BigInt(amount) * BigInt(bps) / 10_000n;

/** Price of token0 in token1, in whole tokens, from a sqrt price. For showing, not for sums. */
export function priceFromSqrt(sqrtPriceX96, decimals0, decimals1) {
  const r = Number(sqrtPriceX96) / 2 ** 96;
  return r * r * 10 ** (decimals0 - decimals1);
}
export const priceAtTick = (tick, decimals0, decimals1) => Math.pow(1.0001, tick) * 10 ** (decimals0 - decimals1);

/** The tick nearest a price that a pool with this spacing can use. */
export function tickForPrice(price, decimals0, decimals1, spacing, { up = false } = {}) {
  if (!(price > 0)) throw new Error("A price must be above zero.");
  const raw = Math.log(price / 10 ** (decimals0 - decimals1)) / Math.log(1.0001);
  const t = (up ? Math.ceil(raw / spacing) : Math.floor(raw / spacing)) * spacing;
  const min = Math.ceil(MIN_TICK / spacing) * spacing, max = Math.floor(MAX_TICK / spacing) * spacing;
  return Math.min(max, Math.max(min, t));
}

/**
 * The range between two prices, each moved to the nearest tick the pool allows and at least one spacing wide.
 * Prices are of token0 in token1; with `inverted`, of token1 in token0.
 */
export function rangeBetween(priceA, priceB, decimals0, decimals1, spacing, { inverted = false } = {}) {
  if (!(priceA > 0 && priceB > 0 && Number.isFinite(priceA) && Number.isFinite(priceB))) throw new Error("A price must be above zero.");
  if (priceA === priceB) throw new Error("The lowest and highest price are the same.");
  const min = Math.ceil(MIN_TICK / spacing) * spacing, max = Math.floor(MAX_TICK / spacing) * spacing;
  const tick = price => {
    const p = inverted ? 1 / price : price;
    const t = Math.round(Math.log(p / 10 ** (decimals0 - decimals1)) / Math.log(1.0001) / spacing) * spacing;
    return Math.min(max, Math.max(min, t));
  };
  let [lower, upper] = [tick(priceA), tick(priceB)].sort((a, b) => a - b);
  if (upper === lower) { if (upper + spacing <= max) upper += spacing; else lower -= spacing; }
  return { tickLower: lower, tickUpper: upper };
}

/**
 * A range of `widthPct` percent either side of the current price, on the pool's tick spacing.
 * Always at least one spacing wide and always containing the current tick.
 */
export function rangeAround(tick, spacing, widthPct) {
  if (!(widthPct > 0)) throw new Error("The width of a range must be above zero.");
  const span = Math.log(1 + widthPct / 100) / Math.log(1.0001);
  const min = Math.ceil(MIN_TICK / spacing) * spacing, max = Math.floor(MAX_TICK / spacing) * spacing;
  let lower = Math.floor((tick - span) / spacing) * spacing, upper = Math.ceil((tick + span) / spacing) * spacing;
  if (upper <= tick) upper += spacing;                       // the upper edge is not part of the range
  lower = Math.max(min, lower); upper = Math.min(max, upper);
  if (upper <= lower) upper = lower + spacing;
  return { tickLower: lower, tickUpper: upper };
}

/** Fees a position has earned since it was last touched (fee growth is a counter that wraps). */
export function feesOwed(feeGrowthInside, feeGrowthInsideLast, liquidity) {
  const diff = (BigInt(feeGrowthInside) - BigInt(feeGrowthInsideLast)) & MAX_U256;
  return (diff * BigInt(liquidity)) >> 128n;
}

/**
 * How much of one token to swap for the other so that what is held fits a range at this price.
 * `feePips` is the pool's fee in millionths; the sum allows for it, not for the swap moving the price.
 * → { zeroForOne, amountIn, expectedOut }. amountIn 0n when the holdings already fit.
 */
export function swapForRange(sqrtPriceX96, tickLower, tickUpper, held0, held1, feePips) {
  const unit = amountsForLiquidity(sqrtPriceX96, tickLower, tickUpper, 1n << 96n, { roundUp: true });
  const r0 = unit.amount0, r1 = unit.amount1, h0 = BigInt(held0), h1 = BigInt(held1);
  const num = sqrtPriceX96 * sqrtPriceX96, den = 1n << 192n, M = 1_000_000n, keep = M - BigInt(feePips);
  const out01 = s => swapOut(sqrtPriceX96, true, s, feePips), out10 = s => swapOut(sqrtPriceX96, false, s, feePips);
  if (r0 === 0n) return { zeroForOne: true, amountIn: h0, expectedOut: out01(h0) };          // the range takes only token1
  if (r1 === 0n) return { zeroForOne: false, amountIn: h1, expectedOut: out10(h1) };         // the range takes only token0
  const excess0 = h0 * r1 - h1 * r0;
  if (excess0 > 0n) { const s = excess0 * den * M / (r1 * den * M + r0 * num * keep); return { zeroForOne: true, amountIn: s, expectedOut: out01(s) }; }
  if (excess0 < 0n) { const s = -excess0 * M * num / (r0 * M * num + r1 * keep * den); return { zeroForOne: false, amountIn: s, expectedOut: out10(s) }; }
  return { zeroForOne: true, amountIn: 0n, expectedOut: 0n };
}

/** What swapping `amountIn` pays at this price after the pool's fee, before any move in the price. */
export function swapOut(sqrtPriceX96, zeroForOne, amountIn, feePips) {
  const num = sqrtPriceX96 * sqrtPriceX96, den = 1n << 192n, M = 1_000_000n, keep = M - BigInt(feePips), a = BigInt(amountIn);
  return zeroForOne ? a * num * keep / (den * M) : a * den * keep / (num * M);
}
