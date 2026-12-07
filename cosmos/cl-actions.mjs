/**
 * cosmos/cl-actions.mjs — Osmosis concentrated-liquidity positions: open, add, collect, remove.
 *
 *   open      a new position in a pool: a range (± a width round the price, or the owner's own two
 *             prices), and an amount of ONE token; the other is worked out from the range
 *   add       more into a position, the same way. On Osmosis this REPLACES the position with a new
 *             one of a new number (the chain withdraws and creates again); its rewards are paid out
 *   collect   spread rewards and incentives to the wallet, liquidity untouched
 *   remove    a share of the liquidity, or all of it (all closes the position and pays its rewards)
 *
 * Two doors, as everywhere on Cosmos here: preview(action, signer, ask) reads and signs nothing;
 * run(action, signer, ask) reads everything again, prices the fee, signs, sends and waits
 * (cosmos/tx.mjs: the node's chain id checked, simulated, fee capped, "sent, not seen" reported as
 * unconfirmed and never as done).
 *
 * Rules (do not regress):
 *   - Owner's click only (the route asks for confirm "CONFIRM"). Nothing on a timer.
 *   - Never more than typed, never more than held: the chain is given exactly the two amounts
 *     worked out, and takes at most those.
 *   - Opening and adding carry a floor (the amounts less the owner's limit, default 1%): if the
 *     price has moved further the chain refuses. run() also refuses when the pool's tick has moved
 *     past that limit since the preview (`seen_tick`).
 *   - Only the wallet's own position: one whose address is not the signer's is refused.
 *   - No swap. What does not fit the range stays in the wallet.
 *
 * The messages are written field by field (cosmjs-types has no Osmosis messages), from
 * osmosis/concentratedliquidity/v1beta1/tx.proto. Each was run through the chain's simulation
 * on 2026-12-07 (see CLAUDE.md). NOTHING SIGNED WITH THIS YET.
 *
 * Osmosis ticks are not Uniswap's (cosmos/cl-positions.mjs tickToPrice): equal steps within each
 * power of ten. A price here is token1 per token0 in their smallest units.
 */
import { BinaryWriter } from "cosmjs-types/binary";
import { OSMOSIS } from "./chains.mjs";
import { estimate, signAndSend } from "./tx.mjs";
import { osmosisPrices } from "./portfolio.mjs";
import { tickToPrice } from "./cl-positions.mjs";

const TYPE = "/osmosis.concentratedliquidity.v1beta1.";
const ASSET_LIST = "https://raw.githubusercontent.com/osmosis-labs/assetlists/main/osmosis-1/generated/frontend/assetlist.json";
export const ACTIONS = ["open", "add", "collect", "remove"];
const ADD_ROUNDING = 1000n;                // smallest units always left as room in an addition's floor
const num = n => String(+Number(n).toPrecision(6));

async function getJson(fetcher, url) {
  const res = await fetcher(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) {
    let why = ""; try { why = (await res.json())?.message ?? ""; } catch {}
    throw new Error(why ? String(why).slice(0, 200) : `Osmosis did not answer (HTTP ${res.status}).`);
  }
  return res.json();
}
const rest = (fetcher, path) => getJson(fetcher, OSMOSIS.rest + path);

// ── Ticks and amounts ────────────────────────────────────────────────────────
/** The tick at a price (the inverse of tickToPrice), not yet on the pool's spacing. */
export function priceToTick(price, exponentAtPriceOne = -6) {
  if (!(price > 0)) throw new Error("A price must be above zero.");
  const perDecade = 9 * 10 ** -exponentAtPriceOne;
  let decade = Math.floor(Math.log10(price));
  if (10 ** decade > price) decade--; else if (10 ** (decade + 1) <= price) decade++;      // log10 is a hair off at exact powers of ten
  return Math.round(decade * perDecade + (price - 10 ** decade) / 10 ** (exponentAtPriceOne + decade));
}
const MIN_TICK = -108_000_000, MAX_TICK = 342_000_000;
const snap = (tick, spacing, up) => Math.min(MAX_TICK, Math.max(MIN_TICK, (up ? Math.ceil(tick / spacing) : Math.floor(tick / spacing)) * spacing));

/** The two ticks of a range, on the pool's spacing. `ask`: { widthPct } round the price, or { priceLower, priceUpper } in token1 per token0 as people say it. */
export function rangeFor(pool, ask) {
  const scale = 10 ** (pool.token1.decimals - pool.token0.decimals);          // people's price × scale = the chain's raw price
  let lo, hi;
  if (ask.priceLower != null && ask.priceLower !== "" || ask.priceUpper != null && ask.priceUpper !== "") {
    lo = Number(ask.priceLower); hi = Number(ask.priceUpper);
    if (!(lo > 0) || !(hi > 0)) throw new Error("Enter both prices of the range, above zero.");
    if (ask.inverted) [lo, hi] = [1 / hi, 1 / lo];
    if (!(lo < hi)) throw new Error("The lowest price must be under the highest.");
    lo *= scale; hi *= scale;
  } else {
    const w = Number(ask.widthPct ?? 10);
    if (!(w >= 0.1 && w <= 90)) throw new Error("The range's width must be between 0.1% and 90% either side of the price.");
    lo = pool.rawPrice * (1 - w / 100); hi = pool.rawPrice * (1 + w / 100);
  }
  const lower = snap(priceToTick(lo, pool.exponent), pool.spacing, false);
  let upper = snap(priceToTick(hi, pool.exponent), pool.spacing, true);
  if (upper <= lower) upper = lower + pool.spacing;
  return { lower, upper };
}

/**
 * What a range takes, from an amount of one of its tokens (smallest units, as numbers).
 * → { amount0, amount1 }. A range wholly above the price takes token0 only, wholly below token1 only.
 */
export function amountsFor(pool, lower, upper, side, amount) {
  const c = pool.sqrtPrice, a = Math.sqrt(tickToPrice(lower, pool.exponent)), b = Math.sqrt(tickToPrice(upper, pool.exponent));
  if (c <= a) { if (side !== 0) throw new Error(`This range is above the price: it takes ${pool.token0.symbol} only.`); return { amount0: amount, amount1: 0 }; }
  if (c >= b) { if (side !== 1) throw new Error(`This range is below the price: it takes ${pool.token1.symbol} only.`); return { amount0: 0, amount1: amount }; }
  const per0 = c * b / (b - c), per1 = 1 / (c - a);                            // liquidity per unit of each token
  const L = side === 0 ? amount * per0 : amount * per1;
  return { amount0: side === 0 ? amount : L / per0, amount1: side === 1 ? amount : L / per1 };
}

// ── Messages (osmosis/concentratedliquidity/v1beta1/tx.proto) ────────────────
const coinBytes = (denom, amount) => { const w = BinaryWriter.create(); w.uint32(10).string(denom); w.uint32(18).string(String(amount)); return w.finish(); };
/** A decimal as the chain writes it inside a message: an integer of 18 decimal places. "12.5" → "12500000000000000000" */
export function dec18(text) {
  const [whole, frac = ""] = String(text).split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(frac)) throw new Error("A liquidity figure could not be read.");
  return (BigInt(whole) * 10n ** 18n + BigInt((frac + "0".repeat(18)).slice(0, 18))).toString();
}
export function createPositionMsg({ poolId, sender, lower, upper, coins, min0, min1 }) {
  const w = BinaryWriter.create();
  w.uint32(8).uint64(BigInt(poolId));                                         // 1 pool_id
  w.uint32(18).string(sender);                                                // 2 sender
  w.uint32(24).int64(BigInt(lower));                                          // 3 lower_tick
  w.uint32(32).int64(BigInt(upper));                                          // 4 upper_tick
  for (const c of [...coins].sort((x, y) => (x.denom < y.denom ? -1 : 1))) w.uint32(42).bytes(coinBytes(c.denom, c.amount));   // 5 tokens_provided, in denom order as sdk.Coins requires
  w.uint32(50).string(String(min0));                                          // 6 token_min_amount0
  w.uint32(58).string(String(min1));                                          // 7 token_min_amount1
  return { typeUrl: TYPE + "MsgCreatePosition", value: w.finish() };
}
export function addToPositionMsg({ positionId, sender, amount0, amount1, min0, min1 }) {
  const w = BinaryWriter.create();
  w.uint32(8).uint64(BigInt(positionId));                                     // 1 position_id
  w.uint32(18).string(sender);                                                // 2 sender
  w.uint32(26).string(String(amount0));                                       // 3 amount0
  w.uint32(34).string(String(amount1));                                       // 4 amount1
  w.uint32(42).string(String(min0));                                          // 5 token_min_amount0
  w.uint32(50).string(String(min1));                                          // 6 token_min_amount1
  return { typeUrl: TYPE + "MsgAddToPosition", value: w.finish() };
}
export function withdrawPositionMsg({ positionId, sender, liquidity }) {
  const w = BinaryWriter.create();
  w.uint32(8).uint64(BigInt(positionId));                                     // 1 position_id
  w.uint32(18).string(sender);                                                // 2 sender
  w.uint32(26).string(String(liquidity));                                     // 3 liquidity_amount, a decimal written as an 18-place integer
  return { typeUrl: TYPE + "MsgWithdrawPosition", value: w.finish() };
}
const collectMsg = name => ({ positionId, sender }) => {
  const ids = BinaryWriter.create(); ids.uint64(BigInt(positionId));
  const w = BinaryWriter.create();
  w.uint32(10).bytes(ids.finish());                                           // 1 position_ids, packed
  w.uint32(18).string(sender);                                                // 2 sender
  return { typeUrl: TYPE + name, value: w.finish() };
};
export const collectSpreadMsg = collectMsg("MsgCollectSpreadRewards"), collectIncentivesMsg = collectMsg("MsgCollectIncentives");

// ── Reading ──────────────────────────────────────────────────────────────────
async function assets(fetcher) {
  const list = await getJson(fetcher, ASSET_LIST);
  return new Map((list.assets ?? []).map(a => [a.coinMinimalDenom, { symbol: a.symbol, decimals: a.decimals }]));
}
const tokenOf = (list, denom) => {
  if (denom === OSMOSIS.denom) return { denom, symbol: OSMOSIS.symbol, decimals: OSMOSIS.decimals };
  const a = list.get(denom);
  if (!a) throw new Error("A token of this pool is not on Osmosis' list, so the app cannot tell its decimals. Nothing was done.");
  return { denom, ...a };
};

/** A concentrated pool, with its tokens named. Refuses anything that is not one. */
export async function readPool(poolId, { fetcher = fetch } = {}) {
  if (!/^[0-9]+$/.test(String(poolId ?? ""))) throw new Error("An Osmosis pool is named by its number.");
  const [{ pool }, list] = await Promise.all([rest(fetcher, `/osmosis/poolmanager/v1beta1/pools/${poolId}`), assets(fetcher)]);
  if (!pool || pool.current_sqrt_price == null || pool.token0 == null) throw new Error(`Pool ${poolId} is not a concentrated pool. Only those can be opened here.`);
  const token0 = tokenOf(list, pool.token0), token1 = tokenOf(list, pool.token1), sqrtPrice = Number(pool.current_sqrt_price);
  if (!(sqrtPrice > 0)) throw new Error(`Pool ${poolId} has no price yet (nobody has put liquidity in it).`);
  const rawPrice = sqrtPrice * sqrtPrice;
  return { id: String(pool.id), token0, token1, pair: `${token0.symbol}/${token1.symbol}`, spacing: Number(pool.tick_spacing), exponent: Number(pool.exponent_at_price_one),
    tick: Number(pool.current_tick), sqrtPrice, rawPrice, price: rawPrice / 10 ** (token1.decimals - token0.decimals), fee: Number(pool.spread_factor) };
}

async function readPosition(positionId, signer, { fetcher }) {
  if (!/^[0-9]+$/.test(String(positionId ?? ""))) throw new Error("A position is named by its number.");
  const { position: p } = await rest(fetcher, `/osmosis/concentratedliquidity/v1beta1/position_by_id?position_id=${positionId}`);
  if (!p?.position) throw new Error(`Position ${positionId} was not found.`);
  if (p.position.address !== signer.address) throw new Error("That position belongs to another address. Nothing was done.");
  const pool = await readPool(p.position.pool_id, { fetcher });
  const owed = [...(p.claimable_spread_rewards ?? []).map(c => ({ ...c, kind: "spread" })), ...(p.claimable_incentives ?? []).map(c => ({ ...c, kind: "incentive" }))].filter(c => Number(c.amount) > 0);
  return { id: String(p.position.position_id), pool, lower: Number(p.position.lower_tick), upper: Number(p.position.upper_tick), liquidity: p.position.liquidity,
    held0: BigInt(p.asset0?.amount ?? "0"), held1: BigInt(p.asset1?.amount ?? "0"), owed };
}
const balanceOf = (fetcher, address, denom) =>
  rest(fetcher, `/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(denom)}`).then(d => BigInt(d?.balance?.amount ?? "0"));

// ── Plans ────────────────────────────────────────────────────────────────────
const limitOf = ask => { const s = Number(ask.slippagePct ?? 1); if (!(s >= 0.05 && s <= 5)) throw new Error("The price limit must be between 0.05% and 5%."); return s / 100; };
const people = (t, raw) => Number(raw) / 10 ** t.decimals;
const rangeWords = (pool, lower, upper) => {
  const say = tick => num(tickToPrice(tick, pool.exponent) / 10 ** (pool.token1.decimals - pool.token0.decimals));
  return `${say(lower)} to ${say(upper)} ${pool.token1.symbol} per ${pool.token0.symbol}`;
};
function checkSeen(pool, seenTick, limit) {
  if (seenTick == null || seenTick === "") return;
  const moved = Math.abs(tickToPrice(pool.tick, pool.exponent) / tickToPrice(Number(seenTick), pool.exponent) - 1);
  if (moved > limit) throw new Error(`The price has moved ${(moved * 100).toFixed(2)}% since you looked, more than your ${limit * 100}% limit. Nothing was signed. Open it again for current numbers.`);
}

/** The deposit for open and add: exact amounts of both tokens, never more than held, and the floor the chain enforces. */
async function deposit(signer, pool, lower, upper, ask, { fetcher }) {
  const limit = limitOf(ask), side = Number(ask.side) === 1 ? 1 : 0, t = side ? pool.token1 : pool.token0;
  const [have0, have1] = await Promise.all([balanceOf(fetcher, signer.address, pool.token0.denom), balanceOf(fetcher, signer.address, pool.token1.denom)]);
  const typed = Number(String(ask.amount ?? "").replace(/,/g, ""));
  if (!(typed > 0)) throw new Error(`Enter an amount of ${t.symbol}.`);
  const want = amountsFor(pool, lower, upper, side, typed * 10 ** t.decimals);
  const amount0 = BigInt(Math.floor(want.amount0)), amount1 = BigInt(Math.floor(want.amount1));
  if (amount0 <= 0n && amount1 <= 0n) throw new Error("That amount is too small.");
  for (const [tok, need, have] of [[pool.token0, amount0, have0], [pool.token1, amount1, have1]])
    if (need > have) throw new Error(`This needs ${num(people(tok, need))} ${tok.symbol} and the wallet holds ${num(people(tok, have))} on Osmosis.`);
  const floor = v => BigInt(Math.floor(Number(v) * (1 - limit)));
  return { limit, amount0, amount1, min0: floor(amount0), min1: floor(amount1), have0, have1 };
}

async function build(action, signer, ask, { fetcher }) {
  if (signer.chain !== OSMOSIS) throw new Error("These positions are on Osmosis.");
  const sender = signer.address;
  if (action === "open") {
    const pool = await readPool(ask.pool, { fetcher }), { lower, upper } = rangeFor(pool, ask);
    const d = await deposit(signer, pool, lower, upper, ask, { fetcher });
    checkSeen(pool, ask.seen_tick, d.limit);
    const coins = [[pool.token0, d.amount0], [pool.token1, d.amount1]].filter(([, a]) => a > 0n).map(([t, a]) => ({ denom: t.denom, amount: a }));
    return { pool, d, title: "Open a position", messages: [createPositionMsg({ poolId: pool.id, sender, lower, upper, coins, min0: d.min0, min1: d.min1 })],
      lines: [["Pool", `${pool.pair}, pool ${pool.id}, ${+(pool.fee * 100).toFixed(4)}% fee`], ["Range", rangeWords(pool, lower, upper)],
        ["In range now", pool.tick >= lower && pool.tick < upper ? "yes" : "no: it earns nothing until the price is inside it"],
        ["Goes in", [[pool.token0, d.amount0], [pool.token1, d.amount1]].filter(([, a]) => a > 0n).map(([t, a]) => `${num(people(t, a))} ${t.symbol}`).join(" + ")],
        ["At least", `${(100 - d.limit * 100)}% of that, or the chain refuses`]],
      record: { action: "OPEN POSITION", extra: { pool: pool.id, range: rangeWords(pool, lower, upper) } } };
  }
  const pos = await readPosition(ask.position, signer, { fetcher }), pool = pos.pool;
  if (action === "add") {
    const d = await deposit(signer, pool, pos.lower, pos.upper, ask, { fetcher });
    checkSeen(pool, ask.seen_tick, d.limit);
    // The chain takes the old position out and makes a new one from (what came out + what is added). Its floor on each token
    // is what came out plus the figure sent here. Taking out rounds each side down by a unit or so, and a unit lost on one
    // side shrinks the other in proportion (seen 2026-12-07: 44 units short on a side of 265 million when the other held
    // 4 million). The floor leaves room for that, so a sound addition is not refused for rounding.
    const room = (v, held, other) => { const lost = held * 4n / (other > 0n ? other : 1n) + ADD_ROUNDING; return v > lost ? v - lost : 0n; };
    return { pool, pos, d, title: "Add liquidity", messages: [addToPositionMsg({ positionId: pos.id, sender, amount0: d.amount0, amount1: d.amount1,
      min0: room(d.min0, pos.held0, pos.held1 + d.amount1), min1: room(d.min1, pos.held1, pos.held0 + d.amount0) })],
      lines: [["Position", `#${pos.id}, ${pool.pair}, pool ${pool.id}`], ["Range", rangeWords(pool, pos.lower, pos.upper)],
        ["Goes in", [[pool.token0, d.amount0], [pool.token1, d.amount1]].filter(([, a]) => a > 0n).map(([t, a]) => `${num(people(t, a))} ${t.symbol}`).join(" + ")],
        ["At least", `${(100 - d.limit * 100)}% of that, or the chain refuses`]],
      notes: ["On Osmosis, adding replaces the position with a new one that has a new number, and pays out its waiting rewards."],
      record: { action: "ADD LIQUIDITY", extra: { pool: pool.id, position: pos.id } } };
  }
  if (action === "collect") {
    if (!pos.owed.length) throw new Error("There is nothing to collect right now.");
    const kinds = new Set(pos.owed.map(c => c.kind));
    return { pool, pos, title: "Collect rewards", messages: [...(kinds.has("spread") ? [collectSpreadMsg({ positionId: pos.id, sender })] : []), ...(kinds.has("incentive") ? [collectIncentivesMsg({ positionId: pos.id, sender })] : [])],
      lines: [["Position", `#${pos.id}, ${pool.pair}, pool ${pool.id}`], ["Liquidity", "stays in the position"]], owed: pos.owed,
      record: { action: "COLLECT FEES", extra: { pool: pool.id, position: pos.id }, income: true } };
  }
  if (action === "remove") {
    const pct = Number(ask.percent ?? 100);
    if (!(pct > 0 && pct <= 100)) throw new Error("Choose how much to remove: more than 0% and at most 100%.");
    const all = BigInt(dec18(pos.liquidity));
    if (all <= 0n) throw new Error("This position holds no liquidity.");
    const liquidity = pct === 100 ? all : all * BigInt(Math.round(pct * 100)) / 10_000n;
    const out0 = pos.held0 * BigInt(Math.round(pct * 100)) / 10_000n, out1 = pos.held1 * BigInt(Math.round(pct * 100)) / 10_000n;
    return { pool, pos, title: "Remove liquidity", messages: [withdrawPositionMsg({ positionId: pos.id, sender, liquidity })],
      lines: [["Position", `#${pos.id}, ${pool.pair}, pool ${pool.id}`], ["Comes out, about", [[pool.token0, out0], [pool.token1, out1]].filter(([, a]) => a > 0n).map(([t, a]) => `${num(people(t, a))} ${t.symbol}`).join(" + ") || "nothing"]],
      notes: [pct === 100 ? "Removing everything closes the position and pays out its waiting rewards." : "The rewards stay with the position. Collect them separately.",
        "The tokens come out at the pool's price at that moment; Osmosis sets no floor on a withdrawal."],
      out: [out0, out1], owed: pct === 100 ? pos.owed : [],
      record: { action: "REMOVE LIQUIDITY", extra: { pool: pool.id, position: pos.id, percent: pct } } };
  }
  throw new Error("Unknown action.");
}

async function plan(action, signer, ask, { fetcher }) {
  if (!ACTIONS.includes(action)) throw new Error("Unknown action.");
  const b = await build(action, signer, ask, { fetcher }), pool = b.pool;
  const list = await assets(fetcher);
  const owed = (b.owed ?? []).map(c => { const t = list.get(c.denom) ?? (c.denom === OSMOSIS.denom ? OSMOSIS : null); return { denom: c.denom, symbol: t?.symbol ?? "a token not on Osmosis' list", amount: t ? Number(c.amount) / 10 ** t.decimals : null }; });
  const denoms = [pool.token0.denom, pool.token1.denom, OSMOSIS.denom, ...owed.map(o => o.denom)];
  const prices = await osmosisPrices(denoms, { fetcher }).catch(() => new Map());
  const est = await estimate(signer, b.messages, { fetcher, priceUsd: prices.get(OSMOSIS.denom) ?? null }).catch(e => {
    if (/slippage bound/.test(String(e?.message))) throw new Error(action === "add" ? "The chain would refuse this: the amount is too small against the position's size (rounding eats it), or the price moved past your limit. Try a larger amount." : "The chain would refuse this now: the price has moved past your limit. Nothing was signed.");
    throw e;
  });
  const osmo = await balanceOf(fetcher, signer.address, OSMOSIS.denom);
  // OSMO going into the position cannot also pay the fee
  const spent = b.d ? (pool.token0.denom === OSMOSIS.denom ? b.d.amount0 : pool.token1.denom === OSMOSIS.denom ? b.d.amount1 : 0n) : 0n;
  const canPay = osmo >= BigInt(est.feeUnits) + spent;
  const usdOf = pairs => { let s = 0; for (const [denom, amount] of pairs) { const p = prices.get(denom); if (p == null || amount == null) return null; s += amount * p; } return s; };
  const value = b.d ? usdOf([[pool.token0.denom, people(pool.token0, b.d.amount0)], [pool.token1.denom, people(pool.token1, b.d.amount1)]])
    : b.out ? usdOf([[pool.token0.denom, people(pool.token0, b.out[0])], [pool.token1.denom, people(pool.token1, b.out[1])]])
    : usdOf(owed.map(o => [o.denom, o.amount]));
  const lines = [...b.lines];
  if (owed.length) lines.push([action === "collect" ? "You receive" : "Rewards paid out", owed.map(o => (o.amount != null ? num(o.amount) + " " : "") + o.symbol).join(" + ")]);
  if (value != null) lines.push(["Worth about", "$" + value.toFixed(2)]);
  lines.push(["Network fee", `${num(est.fee)} ${est.feeSymbol ?? "OSMO"}${est.feeUsd != null ? ` ($${est.feeUsd.toFixed(est.feeUsd < 0.01 ? 4 : 2)})` : ""}`]);
  const notes = [...(b.notes ?? [])];
  if (!canPay) notes.unshift(`The wallet holds too little OSMO for the network fee (${num(est.fee)} OSMO needed${spent > 0n ? " on top of what goes into the position" : ""}).`);
  return { b, est, value, told: { ok: true, action, title: b.title, wallet: signer.name, address: signer.address, pair: pool.pair, pool: pool.id, position: b.pos?.id ?? null,
    tick: pool.tick, price: num(pool.price), price_unit: `${pool.token1.symbol} per ${pool.token0.symbol}`, symbols: [pool.token0.symbol, pool.token1.symbol],
    lines, notes, value_usd: value, can_start: canPay, signs_with: signer.signs_with ?? "key" } };
}

/** What it would do and cost. Signs nothing. */
export async function preview(action, signer, ask = {}, { fetcher = fetch } = {}) {
  return (await plan(action, signer, ask, { fetcher })).told;
}

/** Do it: everything read and priced again, signed, sent, waited for. → the preview's fields plus hash, confirmed, ok, done, record. */
export async function run(action, signer, ask = {}, { fetcher = fetch, send = signAndSend } = {}) {
  if (process.env.TRADER_DRY_RUN === "1") throw new Error("Dry run: nothing is signed.");
  const p = await plan(action, signer, ask, { fetcher });
  if (!p.told.can_start) throw new Error(p.told.notes[0]);
  const result = await send(signer, p.est, { fetcher });
  return { ...p.told, ...result, done: !!(result.confirmed && result.ok), fee: p.est.fee, fee_usd: p.est.feeUsd ?? null, record: { ...p.b.record, value_usd: p.value } };
}

/** For the open dialog: the pool, and what the wallet holds of its two tokens. Reads only. */
export async function poolFor(signer, poolId, { fetcher = fetch } = {}) {
  const pool = await readPool(poolId, { fetcher });
  const [have0, have1] = await Promise.all([balanceOf(fetcher, signer.address, pool.token0.denom), balanceOf(fetcher, signer.address, pool.token1.denom)]);
  return { ok: true, pool: pool.id, pair: pool.pair, symbols: [pool.token0.symbol, pool.token1.symbol], fee_pct: +(pool.fee * 100).toFixed(4), tick: pool.tick,
    price: num(pool.price), price_unit: `${pool.token1.symbol} per ${pool.token0.symbol}`, held: [people(pool.token0, have0), people(pool.token1, have1)], wallet: signer.name, address: signer.address };
}
