/**
 * lp/history.mjs — fee collections that happened outside this app, added to the trade history.
 *
 * The Yield page totals every collection a position ever made, but the history only
 * had the ones this app sent. This reads each known Uniswap V3 position's `Collect`
 * events from its chain's position manager (exact: the event names the position) and
 * writes a COLLECT FEES row for every one the history does not have yet, dated when it
 * happened. (V4 is read another way: see `pastV4Collections`.) A collection made on Uniswap's site later is picked up the same way.
 *
 * Read only on chain. It signs nothing. Rows are written once: each carries the
 * transaction in `fill_hash`, and a transaction the app already recorded is skipped.
 *
 * Fees only. Liquidity that was taken out (`DecreaseLiquidity`) is paid by a collect too,
 * in the same transaction or a later one; that part is subtracted, and the removal itself
 * is not recorded.
 * Uniswap V4 has no collect event and its payments mix fees with liquidity. But every change to a
 * position pays out all its fees, so they are worked out from the position's own fee counter just
 * before and just after each change.
 * Dollar values are the prices at the time (DeFiLlama); a token with no price then
 * leaves the dollars off, never $0.
 */

import { parseAbi, parseAbiItem } from "viem";
import { lpChain, lpClient } from "./chains.mjs";
import { readPosition, toNumber, v4Salt } from "./positions.mjs";
import { POOL_MANAGER_EVENTS } from "./calls.mjs";
import { amountsForLiquidity } from "./math.mjs";
import { USD_TOKEN } from "./tousd.mjs";

const COLLECT = parseAbiItem("event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)");
const DECREASE = parseAbiItem("event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)");
const LLAMA = { base: "base", ethereum: "ethereum", arbitrum: "arbitrum", robinhood: "robinhood" };
const MINT = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed id)");
const INCREASE = parseAbiItem("event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)");
const V4_VIEW = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)", "function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128)"]);
const num = n => String(+Number(n).toPrecision(5));
const money = n => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");

/** Every fee collection of a V3 position: [{ hash, block, fees0, fees1 }] in the tokens' smallest units, oldest first. */
export async function pastCollections(p, deps = {}) {
  return (await v3Payments(p, deps)).payments.filter(t => t.fees0 > 0n || t.fees1 > 0n);
}

/**
 * Every payment out of a V3 position split into fees and returned principal (`back0`/`back1`), and the principal
 * removed but not paid out yet (`waiting0`/`waiting1`): the position still shows that as owed, next to its fees.
 */
async function v3Payments(p, deps = {}) {
  const client = deps.client ?? lpClient(p.chain), tokenId = BigInt(p.tokenId);
  const logs = event => client.getLogs({ address: p.manager, event, args: { tokenId }, fromBlock: 0n });
  const [collects, decreases] = await Promise.all([logs(COLLECT), logs(DECREASE)]);
  // In order of happening. A removal's tokens wait in the position until a collect pays them out, which may be a
  // later transaction: `owed` is that principal still waiting, and a collect pays it before it pays fees.
  const order = (x, y) => Number(x.blockNumber - y.blockNumber) || x.logIndex - y.logIndex;
  const all = [...decreases.map(l => ({ ...l, kind: "out" })), ...collects.map(l => ({ ...l, kind: "got" }))].sort(order);
  const by = new Map(), less = (a, b) => (a < b ? a : b);
  let owed0 = 0n, owed1 = 0n;
  for (const l of all) {
    if (l.kind === "out") { owed0 += l.args.amount0; owed1 += l.args.amount1; continue; }
    const back0 = less(l.args.amount0, owed0), back1 = less(l.args.amount1, owed1);
    owed0 -= back0; owed1 -= back1;
    const t = by.get(l.transactionHash) ?? { hash: l.transactionHash, block: l.blockNumber, fees0: 0n, fees1: 0n, back0: 0n, back1: 0n, with_removal: false };
    t.back0 += back0; t.back1 += back1;
    t.fees0 += l.args.amount0 - back0; t.fees1 += l.args.amount1 - back1; t.with_removal ||= back0 > 0n || back1 > 0n;
    by.set(l.transactionHash, t);
  }
  return { payments: [...by.values()], waiting0: owed0, waiting1: owed1 };
}

/** Logs of a whole range; a node that refuses a range as too large is asked for halves of it. */
async function logsBetween(client, query, from, to, depth = 0) {
  try { return await client.getLogs({ ...query, fromBlock: from, toBlock: to }); }
  catch (e) {
    if (depth >= 6 || to <= from) throw e;
    const mid = (from + to) / 2n;
    return [...await logsBetween(client, query, from, mid, depth + 1), ...await logsBetween(client, query, mid + 1n, to, depth + 1)];
  }
}

/**
 * The same for a V4 position `{ chain, tokenId, poolId, tickLower, tickUpper }`: the fees each change to it paid.
 * `with_removal`: liquidity was taken out in the same transaction (not counted: these are fees only).
 * Needs a node that answers for past blocks; when it cannot, this throws rather than report no fees.
 */
export async function pastV4Collections(p, deps = {}) {
  return v4FeesOf(p, await v4Changes(p, deps), deps);
}

/** Every change made to a V4 position, as the pool manager logged it. */
async function v4Changes(p, deps = {}) {
  const chain = lpChain(p.chain), client = deps.client ?? lpClient(p.chain);
  if (!chain.v4) throw new Error(`Uniswap V4 positions on ${chain.name} are not handled by the app.`);
  const salt = v4Salt(p.tokenId).toLowerCase();
  const query = { address: chain.v4.poolManager, event: POOL_MANAGER_EVENTS[0], args: { id: p.poolId, sender: chain.v4.pm } };
  // From the block the position was made: a busy pool's whole history is far more than a node answers at once.
  const [minted] = await client.getLogs({ address: chain.v4.pm, event: MINT, args: { from: "0x0000000000000000000000000000000000000000", id: BigInt(p.tokenId) }, fromBlock: 0n });
  return (await logsBetween(client, query, minted?.blockNumber ?? 0n, await client.getBlockNumber())).filter(l => l.args.salt.toLowerCase() === salt);
}

async function v4FeesOf(p, mine, deps = {}) {
  const chain = lpChain(p.chain), client = deps.client ?? lpClient(p.chain), salt = v4Salt(p.tokenId).toLowerCase();
  const at = blockNumber => client.readContract({ address: chain.v4.stateView, abi: V4_VIEW, functionName: "getPositionInfo", args: [p.poolId, chain.v4.pm, p.tickLower, p.tickUpper, salt], blockNumber });
  // One reading per block: two changes in a block are one difference.
  const blocks = new Map();
  for (const l of mine) {
    const b = blocks.get(l.blockNumber) ?? { hash: l.transactionHash, block: l.blockNumber, with_removal: false };
    b.with_removal ||= l.args.liquidityDelta < 0n;
    blocks.set(l.blockNumber, b);
  }
  const M = 1n << 256n, out = [];
  for (const b of [...blocks.values()].sort((x, y) => Number(x.block - y.block))) {
    const [before, after] = await Promise.all([at(b.block - 1n), at(b.block)]);
    const fee = i => (before[0] * ((after[i] - before[i] + M) % M)) >> 128n;
    const fees0 = fee(1), fees1 = fee(2);
    if (fees0 > 0n || fees1 > 0n) out.push({ ...b, fees0, fees1 });
  }
  return out;
}

/** A position with many deposits asks for many prices, and the price service turns some away: ask again. */
async function retried(url, tries = 4) {
  for (let i = 1; ; i++) {
    const res = await fetch(url).catch(() => null);
    if (res && res.status !== 429 && res.status < 500) return res;
    if (i >= tries) return res ?? { ok: false };
    await new Promise(r => setTimeout(r, 1000 * 2 ** (i - 1)));
  }
}

/**
 * The same for many moments in one request per 150, since a position can have hundreds of deposits.
 * → Map(timestamp → { [lowercase address]: usd }). Fails soft.
 */
async function pricesFor(chainKey, addresses, times, deps = {}) {
  const out = new Map();
  if (deps.pricesAt) { for (const t of times) out.set(t, await deps.pricesAt(chainKey, addresses, t)); return out; }
  const chain = lpChain(chainKey), usd = USD_TOKEN[chain.key]?.address.toLowerCase(), prefix = LLAMA[chain.key];
  const real = a => (BigInt(a) === 0n ? chain.weth.toLowerCase() : a.toLowerCase());
  for (const t of times) out.set(t, Object.fromEntries(addresses.filter(a => real(a) === usd).map(a => [a.toLowerCase(), 1])));
  const asked = addresses.filter(a => real(a) !== usd);
  if (!prefix || !asked.length) return out;
  for (let i = 0; i < times.length; i += 150) {
    const group = times.slice(i, i + 150);
    const coins = Object.fromEntries(asked.map(a => [`${prefix}:${real(a)}`, group]));
    const res = await retried(`https://coins.llama.fi/batchHistorical?coins=${encodeURIComponent(JSON.stringify(coins))}&searchWidth=6h`);
    if (!res.ok) continue;
    const got = (await res.json().catch(() => ({}))).coins ?? {};
    const series = new Map(Object.entries(got).map(([k, v]) => [k.toLowerCase(), v.prices ?? []]));
    for (const a of asked) {
      const points = series.get(`${prefix}:${real(a)}`) ?? [];
      for (const t of group) {
        // The point nearest the moment, and none further than six hours from it.
        let best = null;
        for (const x of points) if (!best || Math.abs(x.timestamp - t) < Math.abs(best.timestamp - t)) best = x;
        if (best && Math.abs(best.timestamp - t) <= 6 * 3600 && best.price > 0) out.get(t)[a.toLowerCase()] = best.price;
      }
    }
  }
  return out;
}

/** Dollar prices of tokens at a moment → { [lowercase address]: usd }. The chain's dollar token is $1. Fails soft. */
async function pricesAt(chainKey, addresses, timestamp, deps = {}) {
  if (deps.pricesAt) return deps.pricesAt(chainKey, addresses, timestamp);
  const out = {}, chain = lpChain(chainKey), usd = USD_TOKEN[chain.key]?.address.toLowerCase();
  const real = a => (BigInt(a) === 0n ? chain.weth.toLowerCase() : a.toLowerCase());
  for (const a of addresses) if (real(a) === usd) out[a.toLowerCase()] = 1;
  const prefix = LLAMA[chain.key];
  if (!prefix) return out;
  try {
    const res = await retried(`https://coins.llama.fi/prices/historical/${timestamp}/${[...new Set(addresses.map(real))].map(a => `${prefix}:${a}`).join(",")}`);
    if (!res.ok) return out;
    const coins = (await res.json()).coins ?? {};
    for (const a of addresses) { const price = coins[`${prefix}:${real(a)}`]?.price; if (price > 0) out[a.toLowerCase()] = price; }
  } catch { /* no prices then: amounts are still recorded */ }
  return out;
}

/** Every deposit into and withdrawal from a position, in the tokens' smallest units: [{ block, kind: "in"|"out", amount0, amount1 }]. */
async function v3Flows(p, deps) {
  const client = deps.client ?? lpClient(p.chain);
  const logs = async (event, kind) => (await client.getLogs({ address: p.manager, event, args: { tokenId: BigInt(p.tokenId) }, fromBlock: 0n }))
    .map(l => ({ block: l.blockNumber, kind, amount0: l.args.amount0, amount1: l.args.amount1 }));
  return (await Promise.all([logs(INCREASE, "in"), logs(DECREASE, "out")])).flat().sort((x, y) => Number(x.block - y.block));
}

/** V4 logs say how much liquidity changed; the tokens follow from the pool's price in that block. */
async function v4Flows(p, changes, deps) {
  const chain = lpChain(p.chain), client = deps.client ?? lpClient(p.chain), out = [];
  for (const l of changes.filter(l => l.args.liquidityDelta !== 0n)) {
    const added = l.args.liquidityDelta > 0n;
    const [sqrtPrice] = await client.readContract({ address: chain.v4.stateView, abi: V4_VIEW, functionName: "getSlot0", args: [p.poolId], blockNumber: l.blockNumber });
    const amounts = amountsForLiquidity(sqrtPrice, p.tickLower, p.tickUpper, added ? l.args.liquidityDelta : -l.args.liquidityDelta, { roundUp: added });
    out.push({ block: l.blockNumber, kind: added ? "in" : "out", ...amounts });
  }
  return out;
}

/**
 * What a position has had put in, taken out and paid in fees, each valued at the prices of its own day.
 * p = { chain, version, tokenId, token0: { address, decimals }, token1, manager (V3), poolId, tickLower, tickUpper (V4) }
 * → { openedAt, deposits, in: side, out: side, fees: side, collections, averageUsd }
 *   side = { amount0, amount1, usd0, usd1 }; a usd is null when any part of it has no price.
 *   out: principal paid out to the owner. waiting: removed and still in the position, at today's prices.
 *   averageUsd: money in the position (put in less taken out) averaged over the time it has been open.
 */
export async function positionFlows(p, deps = {}) {
  const client = deps.client ?? lpClient(p.chain);
  let flows, fees, paid = null, waiting0 = 0n, waiting1 = 0n;
  if (p.version === "v4") {
    const changes = await v4Changes(p, deps);
    [flows, fees] = [await v4Flows(p, changes, deps), await v4FeesOf(p, changes, deps)];
  } else {
    flows = await v3Flows(p, deps);
    const got = await v3Payments(p, deps);
    fees = got.payments.filter(t => t.fees0 > 0n || t.fees1 > 0n);
    paid = got.payments.filter(t => t.back0 > 0n || t.back1 > 0n);
    ({ waiting0, waiting1 } = got);
  }
  if (!flows.some(f => f.kind === "in")) throw new Error("No deposit into this position was found");
  // Every date first, then every price at once.
  const blocks = [...new Set([...flows, ...fees, ...(paid ?? [])].map(m => m.block))], times = new Map();
  for (let i = 0; i < blocks.length; i += 10)
    await Promise.all(blocks.slice(i, i + 10).map(async block => times.set(block, Number((await client.getBlock({ blockNumber: block })).timestamp))));
  const priced = await pricesFor(p.chain, [p.token0.address, p.token1.address], [...new Set(times.values())], deps);
  const dayOf = block => ({ time: times.get(block), prices: priced.get(times.get(block)) });
  const side = () => ({ amount0: 0, amount1: 0, usd0: 0, usd1: 0 });
  const put = async (to, block, raw0, raw1) => {
    const { time, prices } = dayOf(block);
    let usd = 0;
    for (const [i, token, raw] of [[0, p.token0, raw0], [1, p.token1, raw1]]) {
      const amount = toNumber(raw, token.decimals), price = prices[token.address.toLowerCase()];
      to["amount" + i] += amount;
      if (amount > 0 && !(price > 0)) { to["usd" + i] = null; usd = null; continue; }
      const value = amount > 0 ? amount * price : 0;
      if (to["usd" + i] !== null) to["usd" + i] += value;
      if (usd !== null) usd += value;
    }
    return { time, usd };
  };
  const sums = { in: side(), out: side(), fees: side() }, moves = [];
  for (const f of flows) {
    // V3 principal counts as taken out when it is paid (below); until then it is `waiting`.
    const { time, usd } = await put(f.kind === "out" && paid ? side() : sums[f.kind], f.block, f.amount0, f.amount1);
    moves.push({ time, usd: usd === null ? null : f.kind === "in" ? usd : -usd });
  }
  for (const f of fees) await put(sums.fees, f.block, f.fees0, f.fees1);
  for (const f of paid ?? []) await put(sums.out, f.block, f.back0, f.back1);
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const waiting = side();
  if (waiting0 > 0n || waiting1 > 0n) {
    const prices = await pricesAt(p.chain, [p.token0.address, p.token1.address], now, deps);
    for (const [i, token, raw] of [[0, p.token0, waiting0], [1, p.token1, waiting1]]) {
      const amount = toNumber(raw, token.decimals), price = prices[token.address.toLowerCase()];
      waiting["amount" + i] = amount;
      waiting["usd" + i] = amount === 0 ? 0 : price > 0 ? amount * price : null;
    }
  }
  const openedAt = moves[0].time;
  let averageUsd = null;
  if (moves.every(m => m.usd !== null)) {
    let held = 0, area = 0;
    moves.forEach((m, i) => { held = Math.max(0, held + m.usd); area += held * ((moves[i + 1]?.time ?? now) - m.time); });
    averageUsd = now > openedAt ? area / (now - openedAt) : held;
  }
  return { openedAt, deposits: flows.filter(f => f.kind === "in").length, ...sums, waiting, collections: fees.length, averageUsd };
}

/** Transactions the history already has for Uniswap, whoever wrote the row. */
function knownHashes(db) {
  const known = new Set();
  for (const row of db.listTradeResults("uniswap")) {
    try { const r = JSON.parse(row.result_json ?? "{}"); for (const k of ["collectHash", "hash"]) if (r[k]) known.add(String(r[k]).toLowerCase()); } catch { /* an old row */ }
  }
  return known;
}

/**
 * Add the collections the history is missing, for every V3 and V4 position the app knows (the range watcher's list).
 * → { positions, added: [{ chain, tokenId, hash, date, collected }], failed: ["Base #123: …"] }
 * `dry: true` reports what would be added and writes nothing.
 */
export async function importPastCollections(deps = {}, { dry = false } = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const refs = (deps.refs ?? db.listLpRangeStates().map(r => r.key.split(":")).filter(k => k[0] === "lp" && (k[2] === "v3" || k[2] === "v4")).map(k => ({ chain: k[1], version: k[2], tokenId: k[3] })));
  const names = new Map((deps.walletRows ?? db.listWalletBookRows()).filter(r => r.address).map(r => [String(r.address).toLowerCase(), r.name]));
  const known = knownHashes(db), added = [], failed = [];
  if (!dry) db.fillCollectPnl?.();                       // rows written before collections counted as P&L
  for (const ref of refs) {
    try {
      const p = await (deps.readPosition ?? readPosition)(ref, deps);
      const client = deps.client ?? lpClient(p.chain);
      const read = p.version === "v4" ? deps.pastV4Collections ?? pastV4Collections : deps.pastCollections ?? pastCollections;
      for (const c of await read(p, deps)) {
        const fill = `lp:${p.chain}:${p.tokenId}:${c.hash.toLowerCase()}`;
        if (known.has(c.hash.toLowerCase()) || db.hasTradeFill(fill)) continue;
        const time = Number((await client.getBlock({ blockNumber: c.block })).timestamp);
        const prices = await pricesAt(p.chain, [p.token0.address, p.token1.address], time, deps);
        const parts = [[p.token0, c.fees0], [p.token1, c.fees1]].filter(([, raw]) => raw > 0n).map(([t, raw]) => ({ sym: t.symbol, amount: toNumber(raw, t.decimals), price: prices[t.address.toLowerCase()] ?? null }));
        const priced = parts.every(x => x.price > 0), usd = priced ? parts.reduce((s, x) => s + x.amount * x.price, 0) : null;
        const collected = parts.map(x => `${num(x.amount)} ${x.sym}`).join(" + ") + (usd != null ? ` (${money(usd)})` : "");
        const when = new Date(time * 1000).toISOString();
        const row = { chain: p.chain, tokenId: p.tokenId, hash: c.hash, date: when.slice(0, 10), collected };
        if (!dry) db.insertPastTrade({ strategy_id: "uniswap", action: "COLLECT FEES", asset: p.pair, size: usd ?? 0, pnl: usd, date: row.date, created_at: when.replace("T", " ").slice(0, 19), fill_hash: fill,
          result: { tokenId: p.tokenId, chain: p.chain, version: p.version ?? "v3", wallet: names.get(p.owner.toLowerCase()) ?? short(p.owner), signedWith: "outside this app", valueUsd: usd, collectHash: c.hash, collected,
            unpriced: parts.filter(x => !(x.price > 0)).map(x => x.sym), imported: true, ...(c.with_removal ? { note: "This collection also paid out liquidity that had been removed; only the fees are counted here." } : {}) } });
        added.push(row);
      }
    } catch (e) { failed.push(`${lpChain(ref.chain).name} #${ref.tokenId}: ${String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 140)}`); }
  }
  return { positions: refs.length, added, failed };
}
