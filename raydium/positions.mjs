/**
 * raydium/positions.mjs — a wallet's Raydium concentrated-liquidity positions. Read only.
 *
 * A position is an NFT in the wallet. For each: the two token amounts at the pool's price now,
 * the fees not yet collected (worked out from the pool's and the two edge ticks' fee counters,
 * as the program does), reward tokens owed, and the range for the gauge. Raydium's ticks are
 * Uniswap's (price = 1.0001^tick), so the gauge takes them as they are.
 *
 * Needs ALCHEMY_API_KEY with Solana on (finding the NFTs is an indexed lookup). Without it the
 * read throws, and the caller shows that as an error, never as "no positions".
 */
import { SOL_CHAIN_ID } from "../solana/address.mjs";
import { solanaPrices, tidySymbol, SOL_MINT } from "../solana/portfolio.mjs";
import { lib, raydiumFor, canList } from "./client.mjs";

const num = (bn, decimals) => Number(bn.toString()) / 10 ** decimals;

/** The pool as the library reads it from the chain. */
export async function readPool(client, poolId) {
  const info = await client.clmm.getPoolInfoFromRpc(poolId);
  return { poolInfo: info.poolInfo, poolKeys: info.poolKeys, state: info.computePoolInfo };
}

async function tickStates(client, state, ticks) {
  const { sdk } = await lib();
  const { TickArrayUtil, getPdaTickArrayAddress, TickArrayLayout } = sdk;
  const starts = [...new Set(ticks.map(t => TickArrayUtil.getTickArrayStartIndex(t, state.tickSpacing)))];
  const accounts = await client.connection.getMultipleAccountsInfo(starts.map(s => getPdaTickArrayAddress(state.programId, state.id, s).publicKey));
  const arrays = new Map(starts.map((s, i) => [s, accounts[i] ? TickArrayLayout.decode(accounts[i].data) : null]));
  return ticks.map(t => {
    const array = arrays.get(TickArrayUtil.getTickArrayStartIndex(t, state.tickSpacing));
    if (!array) throw new Error("a tick of the range could not be read");
    return array.ticks[TickArrayUtil.getTickOffsetInArray(t, state.tickSpacing)];
  });
}

/** Everything about the wallet's positions, in the library's own numbers. → [{ position, pool, amountA, amountB, feeA, feeB, rewards }] */
export async function readPositions(owner, deps = {}) {
  if (!(deps.canList ?? canList)(deps.env)) throw new Error("reading Raydium positions needs an Alchemy key with Solana switched on");
  const { sdk } = await lib();
  const client = await (deps.raydiumFor ?? raydiumFor)(owner, deps);
  const held = (await client.clmm.getOwnerPositionInfo({ programId: sdk.CLMM_PROGRAM_ID })).filter(p => !p.liquidity.isZero() || !p.tokenFeesOwedA.isZero() || !p.tokenFeesOwedB.isZero());
  const pools = new Map();
  for (const id of new Set(held.map(p => p.poolId.toBase58()))) pools.set(id, await readPool(client, id));
  const out = [];
  for (const position of held) {
    const pool = pools.get(position.poolId.toBase58()), { state } = pool;
    const [lower, upper] = await tickStates(client, state, [position.tickLower, position.tickUpper]);
    const { amountA, amountB } = sdk.LiquidityMathUtil.getAmountsForLiquidity(state.sqrtPriceX64, sdk.TickUtil.getSqrtPriceAtTick(position.tickLower), sdk.TickUtil.getSqrtPriceAtTick(position.tickUpper), position.liquidity, false);
    const fees = sdk.PositionUtils.GetPositionFees(state, position, lower, upper);
    let owed = [];
    try { owed = sdk.PositionUtils.GetPositionRewards(state, position, lower, upper); } catch { /* rewards are shown when they can be worked out */ }
    const rewards = owed.map((amount, i) => ({ amount, mint: state.rewardInfos?.[i]?.tokenMint?.toBase58?.() ?? null })).filter(r => r.mint && r.mint !== "11111111111111111111111111111111" && !r.amount.isZero());
    out.push({ position, pool, amountA, amountB, feeA: fees.tokenFeeAmountA, feeB: fees.tokenFeeAmountB, rewards });
  }
  return out;
}

export const showSymbol = (mint, priced, given) => (mint === SOL_MINT ? "SOL" : given || tidySymbol(mint, priced.get(mint)?.symbol));

/** The same positions as wallet holdings (kind `lp-cl`), for the Dashboard, the totals and the Yield page. */
export async function raydiumHoldings(owner, deps = {}) {
  const list = await (deps.readPositions ?? readPositions)(owner, deps);
  if (!list.length) return [];
  const mints = new Set();
  for (const p of list) { mints.add(p.pool.poolInfo.mintA.address); mints.add(p.pool.poolInfo.mintB.address); for (const r of p.rewards) mints.add(r.mint); }
  const priced = await (deps.prices ?? solanaPrices)([...mints], deps);
  return list.map(({ position, pool, amountA, amountB, feeA, feeB, rewards }) => {
    const { mintA, mintB } = pool.poolInfo, state = pool.state;
    const symA = showSymbol(mintA.address, priced, mintA.symbol), symB = showSymbol(mintB.address, priced, mintB.symbol);
    const part = (symbol, mint, bn, decimals) => { const amount = num(bn, decimals), price = priced.get(mint)?.price ?? null; return { symbol, mint, amount, usdValue: price != null ? amount * price : amount === 0 ? 0 : null }; };
    const sides = [part(symA, mintA.address, amountA, mintA.decimals), part(symB, mintB.address, amountB, mintB.decimals)];
    const fees = [part(`${symA} fees`, mintA.address, feeA, mintA.decimals), part(`${symB} fees`, mintB.address, feeB, mintB.decimals)].filter(f => f.amount > 0);
    const extra = rewards.map(r => { const d = priced.get(r.mint)?.decimals; return d == null ? null : part(`${showSymbol(r.mint, priced)} rewards`, r.mint, r.amount, d); }).filter(Boolean).filter(f => f.amount > 0);
    const parts = [...sides.filter(s => s.amount > 0), ...fees, ...extra];
    const total = parts.some(x => x.usdValue === null) ? null : parts.reduce((s, x) => s + x.usdValue, 0);
    const owedUsd = [...fees, ...extra].reduce((s, x) => s + (x.usdValue ?? 0), 0);
    const inRange = state.tickCurrent >= position.tickLower && state.tickCurrent < position.tickUpper;
    const nft = position.nftMint.toBase58();
    return {
      chainId: SOL_CHAIN_ID, id: `${SOL_CHAIN_ID}:raydium:${nft}`, kind: "lp-cl", contract: null, manual: false, tokenId: nft, nftMint: nft,
      venue: "raydium", pool: state.id.toBase58(), feeRate: pool.poolInfo.feeRate ?? null,
      symbol: `${symA}/${symB}`, name: `Raydium ${symA}/${symB} ${nft.slice(0, 4)}…`, amount: null, priceUsd: null, usdValue: total, parts,
      range: { tickLower: position.tickLower, tickUpper: position.tickUpper, currentTick: state.tickCurrent, inRange },
      note: [inRange ? "In range" : "Out of range", owedUsd >= 0.01 ? `$${owedUsd.toFixed(2)} uncollected` : "", total === null ? "No price for part of it" : ""].filter(Boolean).join(" · "),
    };
  });
}
