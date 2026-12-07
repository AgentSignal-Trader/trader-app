/**
 * lp/autoclose.mjs — a limit order that earns until it is filled.
 *
 * A position the owner has armed is watched. Once the price is wholly past the far
 * edge of its range it holds only the other token: that is the fill, and the
 * position is removed. Part way through, it is left alone, earning fees.
 *
 * Rules (do not regress):
 *   - Only a position the owner armed. This is the one liquidity action that runs
 *     on a timer (owner, 2026-12-04).
 *   - The removal asks the chain for no less than the FULLY filled amount. If the
 *     price has slipped back into the range by the time it lands, the chain
 *     refuses it and the position stays armed.
 *   - Signs unattended only from an Automated wallet (a key wallet, or a Fast Vault
 *     the owner allowed). Anything else is told, never signed.
 *   - Paused trading and dry-run sign nothing.
 *   - While a removal is sent and not seen, nothing else is sent for that position.
 *   - Tokens stay as they come out. Nothing is swapped.
 */

import { lpClient, txLink } from "./chains.mjs";
import { readPosition, toNumber } from "./positions.mjs";
import { amountsForLiquidity, sqrtRatioAtTick, priceAtTick } from "./math.mjs";
import { removeTx } from "./calls.mjs";
import { poolFee } from "./fee.mjs";
import { signerFor, dryRun, sendWithKey, vaultRun, netChanges } from "./send.mjs";
import { usdPrices } from "./prices.mjs";

export const FILLED = "lp_limit_filled", NEEDS_YOU = "lp_limit_waiting", FAILING = "lp_limit_failed";
const PENDING_MS = 30 * 60_000, FAILS_BEFORE_ALERT = 3;
const num = n => String(+Number(n).toPrecision(5));

export const limitKey = (chain, version, tokenId) => `lp:${chain}:${version}:${tokenId}`;

/** "up": filled once the tick is at or over the top edge. "down": once it is under the bottom edge. */
export const isFilled = (p, direction) => (direction === "up" ? p.tick >= p.tickUpper : p.tick < p.tickLower);
/** The side a position outside its range will be filled from, or null when the price is inside it. */
export const directionFrom = p => (p.tick < p.tickLower ? "up" : p.tick >= p.tickUpper ? "down" : null);

/** The least the removal of a fully filled position pays: all of the token it turned into, less one smallest unit. */
export function fullFill(p, direction) {
  const edge = sqrtRatioAtTick(direction === "up" ? p.tickUpper : p.tickLower);
  const at = amountsForLiquidity(edge, p.tickLower, p.tickUpper, p.liquidity);
  const less = v => (v > 0n ? v - 1n : 0n);
  return direction === "up" ? { amount0Min: 0n, amount1Min: less(at.amount1), got: at.amount1 } : { amount0Min: less(at.amount0), amount1Min: 0n, got: at.amount0 };
}

/** Which token is sold, which bought, and the price, in the words an owner uses (dollars, then ETH, are what things are priced in). */
export function terms(p, direction) {
  const rank = t => (/^(USDC|USDG|USDT|DAI)/i.test(t.symbol) ? 2 : /^W?ETH$/i.test(t.symbol) ? 1 : 0);
  const [base, quote] = rank(p.token0) > rank(p.token1) ? [p.token1, p.token0] : [p.token0, p.token1];
  const received = direction === "up" ? p.token1 : p.token0, given = direction === "up" ? p.token0 : p.token1;
  const side = received === quote ? "SOLD" : "BOUGHT";
  // The average price of a range fully passed through is the geometric middle of its two edges.
  const middle = priceAtTick((p.tickLower + p.tickUpper) / 2, p.token0.decimals, p.token1.decimals);
  const price = base === p.token0 ? middle : 1 / middle;
  return { side, base, quote, received, given, price, priceText: `${num(price)} ${quote.symbol} per ${base.symbol}` };
}

/** How the app could close this owner's position with nobody at the screen. → { signer } | { reason } */
async function unattended(p, deps) {
  const signer = await (deps.signerFor ?? signerFor)(p.owner, p.chain, deps);
  if (!signer.kind) return { reason: signer.reason };
  const book = deps.book ?? (await import("./../wallet-book.mjs")).walletBook();
  const entries = book.filter(e => e.address === p.owner.toLowerCase());
  const name = signer.name ?? "the wallet";
  if (signer.kind === "key") return entries.some(e => e.role === "automated") ? { signer } : { reason: `${name} is not set to Automated (Settings → Wallets).` };
  const e = entries.find(x => x.role === "automated" && x.unattended);
  return e ? { signer } : { reason: `${name} is a vault that may not sign unattended.` };
}

const describe = (row, p) => {
  const t = terms(p, row.direction);
  return `${p.pair} position #${p.tokenId} on ${p.chainName}: ${t.side === "SOLD" ? "sell" : "buy"} ${t.base.symbol} at about ${t.priceText}`;
};

/** Watch this position. `direction` is needed only while the price is inside the range. */
export async function arm(ref, { direction = null } = {}, deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const p = await (deps.readPosition ?? readPosition)(ref, deps);
  if (!p.tokenId || p.liquidity === 0n) throw new Error("This position holds no liquidity.");
  const side = directionFrom(p) ?? (direction === "up" || direction === "down" ? direction : null);
  if (!side) throw new Error("The price is inside the range: choose which way it has to pass through.");
  if (directionFrom(p) && direction && direction !== side) throw new Error("The price is already past that edge.");
  const key = limitKey(p.chain, p.version, p.tokenId);
  const row = { key, chain: p.chain, version: p.version, token_id: p.tokenId, direction: side, pending: null, failures: 0 };
  db.saveLpLimit(row);
  for (const code of [NEEDS_YOU, FAILING]) db.resolveAlert(key, code);
  const who = await unattended(p, deps);
  return { armed: true, direction: side, text: describe(row, p), warning: who.signer ? null : `You will be told when it fills, but the app will not close it: ${who.reason}` };
}

export async function disarm(ref, deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const key = limitKey(ref.chain, ref.version, ref.tokenId);
  if (db.getLpLimit(key)?.pending) throw new Error("A removal has already been sent for this position. Wait for it to land or time out.");
  db.deleteLpLimit(key);
  for (const code of [NEEDS_YOU, FAILING]) db.resolveAlert(key, code);
  return { armed: false };
}

/** For the Manage dialog. Reads only. */
export async function status(ref, deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const p = await (deps.readPosition ?? readPosition)(ref, deps);
  const row = db.getLpLimit(limitKey(p.chain, p.version, p.tokenId));
  const who = await unattended(p, deps);
  const choices = (directionFrom(p) ? [directionFrom(p)] : ["up", "down"]).map(d => ({ direction: d, text: describe({ direction: d }, p) }));
  return { armed: !!row, direction: row?.direction ?? null, text: row ? describe(row, p) : null, pending: !!row?.pending, has_liquidity: p.liquidity > 0n, choices,
    note: who.signer ? null : `You will be told when it fills, but the app will not close it: ${who.reason}` };
}

export async function list(deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  return db.listLpLimits().map(r => ({ chain: r.chain, version: r.version, token_id: r.token_id, direction: r.direction, pending: !!r.pending }));
}

async function filled(db, row, p, signer, sent, deps) {
  const t = terms(p, row.direction), full = fullFill(p.liquidity > 0n ? p : { ...p, liquidity: BigInt(row.pending?.liquidity ?? 0) }, row.direction);
  const prices = await (deps.usdPrices ?? usdPrices)(p.chain, [p.token0.address, p.token1.address]).catch(() => ({}));
  const moved = sent.receipt ? await (deps.netChanges ?? netChanges)(p.chain, sent.receipt, p.owner, [p.token0, p.token1], deps).catch(() => [null, null]) : [null, null];
  const usdOf = (token, raw) => (prices[token.address.toLowerCase()] > 0 && raw != null ? toNumber(raw, token.decimals) * prices[token.address.toLowerCase()] : null);
  // What came out over the filled amount is fees (both tokens).
  const i = row.direction === "up" ? 1 : 0;
  const fees = moved.every(m => m != null) ? [0, 1].map(n => (n === i ? moved[n] - full.got : moved[n])).map(v => (v > 0n ? v : 0n)) : null;
  const feeUsd = fees ? [p.token0, p.token1].reduce((sum, token, n) => sum + (usdOf(token, fees[n]) ?? 0), 0) : null;
  const gotText = `${num(toNumber(full.got, t.received.decimals))} ${t.received.symbol}`;
  const result = { tokenId: p.tokenId, chain: p.chain, version: p.version, wallet: signer?.name ?? null, hash: sent.hash ?? null, received: gotText, averagePrice: t.priceText };
  const trade = (action, size, pnl) => db.insertTrade({ strategy_id: "uniswap", action, asset: p.pair, size: size ?? 0, price: 1, leverage: 1, pnl, result });
  trade(`LIMIT ${t.side}`, usdOf(t.received, full.got), null);
  if (feeUsd > 0) trade("COLLECT FEES", feeUsd, feeUsd);
  db.deleteLpLimit(row.key);
  for (const code of [NEEDS_YOU, FAILING]) db.resolveAlert(row.key, code);
  const message = `Filled: ${t.side === "SOLD" ? "sold" : "bought"} ${t.base.symbol} at about ${t.priceText}, ${gotText} received. ${p.pair} position #${p.tokenId} on ${p.chainName} is closed.`
    + (sent.hash ? ` ${txLink(p.chain, sent.hash)}` : "");
  db.raiseAlert({ strategy_id: row.key, code: FILLED, level: "warning", message });
  return message;
}

/** A removal sent and not seen: has it landed, or may it be given up on? */
async function settlePending(db, row, p, deps) {
  const client = deps.client ?? lpClient(p.chain);
  const receipt = row.pending.hash ? await client.getTransactionReceipt({ hash: row.pending.hash }).catch(() => null) : null;
  if (p.liquidity === 0n) { await filled(db, row, p, { name: row.pending.wallet }, { hash: row.pending.hash, receipt }, deps); return "filled"; }
  if (receipt?.status === "reverted" || (deps.now?.() ?? Date.now()) - row.pending.at > PENDING_MS) { db.saveLpLimit({ ...row, pending: null }); return "armed"; }
  return "pending";
}

async function checkOne(db, row, { paused, dry }, deps) {
  const read = () => (deps.readPosition ?? readPosition)({ chain: row.chain, version: row.version, tokenId: row.token_id }, deps);
  const p = await read();
  if (row.pending) return settlePending(db, row, p, deps);
  if (p.liquidity === 0n) { db.deleteLpLimit(row.key); db.resolveAlert(row.key, NEEDS_YOU); db.resolveAlert(row.key, FAILING); return "gone"; }   // closed by hand
  if (!isFilled(p, row.direction)) { db.resolveAlert(row.key, NEEDS_YOU); return "waiting"; }

  const who = paused ? { reason: "trading is paused." } : dry ? { reason: "the app is in dry-run mode." } : await unattended(p, deps);
  if (!who.signer) {
    db.raiseAlert({ strategy_id: row.key, code: NEEDS_YOU, level: "critical",
      message: `Your range has filled but is still open, and turns back if the price returns. ${describe(row, p)}. Not closed automatically: ${who.reason} Close it with Manage → Remove 100%.` });
    return "needs_you";
  }

  const full = fullFill(p, row.direction), signer = who.signer;
  // The service fee on the fees it earned (lp/fee.mjs), as on a removal made by hand
  const tx = removeTx(p, { liquidity: p.liquidity, amount0Min: full.amount0Min, amount1Min: full.amount1Min, fee: await poolFee("exit", p, deps), now: deps.now?.() ?? Date.now() });
  const pending = { at: deps.now?.() ?? Date.now(), hash: null, wallet: signer.name, liquidity: p.liquidity.toString() };
  try {
    await (deps.dryRun ?? dryRun)(p.chain, tx, p.owner, deps);
    db.saveLpLimit({ ...row, pending });                          // written before anything is sent
    let sent;
    if (signer.kind === "key") sent = await (deps.sendWithKey ?? sendWithKey)(p.chain, tx, signer.key, deps);
    else {
      const sign = deps.signUnattended ?? (await import("../vaults.mjs")).signUnattended;
      const r = await sign(signer.share.id, deps.run ?? vaultRun(p.chain, tx, deps));
      if (!r.seen && r.failed) throw new Error(r.note);
      sent = { hash: r.hash ?? null, receipt: r.receipt ?? null, confirmed: !!r.seen };
    }
    if (!sent.confirmed) { db.saveLpLimit({ ...row, pending: { ...pending, hash: sent.hash } }); return "pending"; }
    await filled(db, { ...row, pending }, p, signer, sent, deps);
    return "filled";
  } catch (e) {
    // The price coming back is not a failure: the chain refused a half-filled close, as it should.
    const now = await read().catch(() => null);
    if (now && !isFilled(now, row.direction)) { db.saveLpLimit({ ...row, pending: null }); return "waiting"; }
    const failures = row.failures + 1;
    db.saveLpLimit({ ...row, pending: null, failures });
    if (failures >= FAILS_BEFORE_ALERT) db.raiseAlert({ strategy_id: row.key, code: FAILING, level: "critical",
      message: `Your range has filled but closing it has failed ${failures} times. ${describe(row, p)}. Last reason: ${String(e.message).slice(0, 200)}` });
    return "failed";
  }
}

let busy = false;
/** Look at every armed position once. → [{ key, outcome }] */
export async function checkLimits({ paused = false, env = process.env } = {}, deps = {}) {
  if (busy) return [];                       // a removal can outlast the timer
  busy = true;
  try {
    const db = deps.db ?? await import("../db.mjs"), out = [];
    for (const row of db.listLpLimits()) {
      try { out.push({ key: row.key, outcome: await checkOne(db, row, { paused, dry: env.TRADER_DRY_RUN === "1" }, deps) }); }
      catch (e) { out.push({ key: row.key, outcome: "not_read", error: String(e.message).split("\n")[0] }); }
    }
    return out;
  } finally { busy = false; }
}
