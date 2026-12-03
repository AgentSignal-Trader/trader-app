/**
 * lp/history.mjs — fee collections that happened outside this app, added to the trade history.
 *
 * The Yield page totals every collection a position ever made, but the history only
 * had the ones this app sent. This reads each known Uniswap V3 position's `Collect`
 * events from its chain's position manager (exact: the event names the position) and
 * writes a COLLECT FEES row for every one the history does not have yet, dated when it
 * happened. A collection made on Uniswap's site later is picked up the same way.
 *
 * Read only on chain. It signs nothing. Rows are written once: each carries the
 * transaction in `fill_hash`, and a transaction the app already recorded is skipped.
 *
 * Fees only. Liquidity that was taken out (`DecreaseLiquidity`) is paid by a collect too,
 * in the same transaction or a later one; that part is subtracted, and the removal itself
 * is not recorded.
 * Uniswap V4 is not covered: its events do not say what part of a payment was fees.
 * Dollar values are the prices at the time (DeFiLlama); a token with no price then
 * leaves the dollars off, never $0.
 */

import { parseAbiItem } from "viem";
import { lpChain, lpClient } from "./chains.mjs";
import { readPosition, toNumber } from "./positions.mjs";
import { USD_TOKEN } from "./tousd.mjs";

const COLLECT = parseAbiItem("event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)");
const DECREASE = parseAbiItem("event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)");
const LLAMA = { base: "base", ethereum: "ethereum", arbitrum: "arbitrum" };
const num = n => String(+Number(n).toPrecision(5));
const money = n => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");

/** Every fee collection of a V3 position: [{ hash, block, fees0, fees1 }] in the tokens' smallest units, oldest first. */
export async function pastCollections(p, deps = {}) {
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
    const t = by.get(l.transactionHash) ?? { hash: l.transactionHash, block: l.blockNumber, fees0: 0n, fees1: 0n, with_removal: false };
    t.fees0 += l.args.amount0 - back0; t.fees1 += l.args.amount1 - back1; t.with_removal ||= back0 > 0n || back1 > 0n;
    by.set(l.transactionHash, t);
  }
  return [...by.values()].filter(t => t.fees0 > 0n || t.fees1 > 0n);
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
    const res = await fetch(`https://coins.llama.fi/prices/historical/${timestamp}/${[...new Set(addresses.map(real))].map(a => `${prefix}:${a}`).join(",")}`);
    if (!res.ok) return out;
    const coins = (await res.json()).coins ?? {};
    for (const a of addresses) { const price = coins[`${prefix}:${real(a)}`]?.price; if (price > 0) out[a.toLowerCase()] = price; }
  } catch { /* no prices then: amounts are still recorded */ }
  return out;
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
 * Add the collections the history is missing, for every V3 position the app knows (the range watcher's list).
 * → { positions, added: [{ chain, tokenId, hash, date, collected }], failed: ["Base #123: …"] }
 * `dry: true` reports what would be added and writes nothing.
 */
export async function importPastCollections(deps = {}, { dry = false } = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const refs = (deps.refs ?? db.listLpRangeStates().map(r => r.key.split(":")).filter(k => k[0] === "lp" && k[2] === "v3").map(k => ({ chain: k[1], version: "v3", tokenId: k[3] })));
  const names = new Map((deps.walletRows ?? db.listWalletBookRows()).filter(r => r.address).map(r => [String(r.address).toLowerCase(), r.name]));
  const known = knownHashes(db), added = [], failed = [];
  if (!dry) db.fillCollectPnl?.();                       // rows written before collections counted as P&L
  for (const ref of refs) {
    try {
      const p = await (deps.readPosition ?? readPosition)(ref, deps);
      const client = deps.client ?? lpClient(p.chain);
      for (const c of await (deps.pastCollections ?? pastCollections)(p, deps)) {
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
          result: { tokenId: p.tokenId, chain: p.chain, version: "v3", wallet: names.get(p.owner.toLowerCase()) ?? short(p.owner), signedWith: "outside this app", valueUsd: usd, collectHash: c.hash, collected,
            unpriced: parts.filter(x => !(x.price > 0)).map(x => x.sym), imported: true, ...(c.with_removal ? { note: "This collection also paid out liquidity that had been removed; only the fees are counted here." } : {}) } });
        added.push(row);
      }
    } catch (e) { failed.push(`${lpChain(ref.chain).name} #${ref.tokenId}: ${String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 140)}`); }
  }
  return { positions: refs.length, added, failed };
}
