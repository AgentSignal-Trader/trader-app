/**
 * raydium/actions.mjs — managing Raydium concentrated-liquidity positions on Solana.
 *
 *   collect   fees and rewards to the wallet, liquidity untouched (a decrease of zero liquidity)
 *   remove    all or a share; removing all closes the position
 *   add       one token named, the other worked out for the position's range
 *   open      a new position in a pool: a range ± a width round the price, or the owner's own prices
 *   rerange   remove everything, then open a new range with what came out (no swap: what does
 *             not fit the new range stays in the wallet)
 *
 * Two doors: `preview` (reads and runs read-only; signs nothing) and `start` (a job the page
 * follows with `getJob`; needs confirm "CONFIRM").
 *
 * Rules (do not regress):
 *   - Owner's click only. Nothing here runs on a timer.
 *   - `start` builds everything again from the chain; it never signs a preview's numbers, and it
 *     refuses when the price moved past the owner's limit since the preview (`seen_tick`).
 *   - The Raydium library builds the transaction; this file decides whether it is signed. Each
 *     transaction is run read-only as the wallet (solana/send.mjs `simulate`) and must stay inside
 *     what the action allows (`judge`): no more of either token out than stated, no less in than
 *     the limit allows, no other token of the wallet's reduced, nobody given power over its
 *     tokens, and a bounded SOL cost.
 *   - Removals and additions carry the owner's limit (default 1%, 0.05–5%).
 *   - A history row is written only for a transaction seen on chain.
 *
 * NOTHING HAS BEEN SIGNED WITH THIS (2026-12-06). Seen live, read-only, against public positions:
 * collect, remove, add and open building and passing the read-only run.
 */
import { randomBytes } from "crypto";
import { lib, raydiumFor } from "./client.mjs";
import { readPositions, readPool, showSymbol } from "./positions.mjs";
import { solanaPrices, SOL_MINT } from "../solana/portfolio.mjs";
import * as solanaSend from "../solana/send.mjs";
import * as solanaTokens from "../solana/tokens.mjs";
import { isSolanaAddress } from "../solana/address.mjs";

export const ACTIONS = ["collect", "remove", "add", "open", "rerange"];
const DEFAULT_LIMIT_PCT = 1, MIN_LIMIT_PCT = 0.05, MAX_LIMIT_PCT = 5;
/** SOL an action may cost besides what it deposits: fees, and for a new position its accounts (a tick array is about 0.07 SOL). */
export const SOL_COST = { collect: 10_000_000n, remove: 10_000_000n, add: 10_000_000n, open: 250_000_000n };
const COMPUTE = { units: 600_000, microLamports: 50_000 };
const firstLine = e => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 240);
const human = (raw, decimals) => Number(raw.toString()) / 10 ** decimals;
const big = bn => BigInt(bn.toString());

function limitOf(options) {
  const pct = options?.limit_pct == null || options.limit_pct === "" ? DEFAULT_LIMIT_PCT : Number(options.limit_pct);
  if (!(pct >= MIN_LIMIT_PCT && pct <= MAX_LIMIT_PCT)) throw new Error(`The limit must be between ${MIN_LIMIT_PCT}% and ${MAX_LIMIT_PCT}%.`);
  return pct;
}
/** Whole-token text → base units, exactly. */
export function toRaw(text, decimals) {
  const t = String(text ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error("Enter an amount as a number.");
  const [whole, frac = ""] = t.split(".");
  if (frac.length > decimals) throw new Error(`This token has ${decimals} decimal places.`);
  return BigInt(whole + frac.padEnd(decimals, "0"));
}

/** Pool price (token B per token A) → the tick at or beyond it on the pool's spacing, rounded away from zero as Raydium does. */
export function tickOfPrice(price, decimalsA, decimalsB, spacing) {
  const raw = price * 10 ** (decimalsB - decimalsA);
  if (!(raw > 0) || !Number.isFinite(raw)) throw new Error("That is not a price.");
  const steps = Math.floor(Math.log(raw) / Math.log(1.0001)) / spacing;
  return (steps < 0 ? Math.floor(steps) : Math.ceil(steps)) * spacing;
}
export const priceOfTick = (tick, decimalsA, decimalsB) => 1.0001 ** tick * 10 ** (decimalsA - decimalsB);

/** The range asked for: `{ width_pct }` round the price, or `{ price_lower, price_upper }` (token B per token A). */
export function rangeFor(options, state, mintA, mintB) {
  const spacing = state.tickSpacing || 1, now = priceOfTick(state.tickCurrent, mintA.decimals, mintB.decimals);
  let lo, hi;
  if (options?.price_lower != null && options?.price_upper != null && options.price_lower !== "" && options.price_upper !== "") {
    lo = Number(options.price_lower); hi = Number(options.price_upper);
    if (!(lo > 0 && hi > lo)) throw new Error("The upper price must be above the lower price, and both above zero.");
  } else {
    const w = Number(options?.width_pct ?? 10);
    if (!(w >= 0.1 && w <= 90)) throw new Error("The width must be between 0.1% and 90%.");
    lo = now * (1 - w / 100); hi = now * (1 + w / 100);
  }
  let tickLower = tickOfPrice(lo, mintA.decimals, mintB.decimals, spacing), tickUpper = tickOfPrice(hi, mintA.decimals, mintB.decimals, spacing);
  if (tickUpper <= tickLower) tickUpper = tickLower + spacing;
  return { tickLower, tickUpper, priceLower: priceOfTick(tickLower, mintA.decimals, mintB.decimals), priceUpper: priceOfTick(tickUpper, mintA.decimals, mintB.decimals), priceNow: now };
}

// ── Reading what an action is about ─────────────────────────────────────────────────────

async function context(input, deps) {
  const list = await (deps.listSolanaSenders ?? solanaSend.listSolanaSenders)(deps);
  const wallet = list.find(s => s.id === String(input.wallet));
  if (!wallet) throw new Error("Choose a Solana wallet in this app. Add one in Settings → Wallets.");
  const { sdk, BN } = await lib();
  const client = await (deps.raydiumFor ?? raydiumFor)(wallet.address, deps);
  let found = null, pool;
  if (input.action === "open") {
    if (!isSolanaAddress(input.pool)) throw new Error("That is not a Raydium pool address.");
    try { pool = await (deps.readPool ?? readPool)(client, input.pool); } catch { throw new Error("No Raydium concentrated pool was found at that address."); }
    if (!pool.state?.programId?.equals?.(sdk.CLMM_PROGRAM_ID)) throw new Error("That pool does not belong to Raydium's concentrated-liquidity program.");
  } else {
    found = (await (deps.readPositions ?? readPositions)(wallet.address, deps)).find(p => p.position.nftMint.toBase58() === String(input.nft));
    if (!found) throw new Error("That position is not in this wallet.");
    pool = found.pool;
  }
  const { mintA, mintB } = pool.poolInfo;
  const priced = await (deps.prices ?? solanaPrices)([mintA.address, mintB.address], deps);
  const sym = m => showSymbol(m.address, priced, m.symbol);
  return { wallet, client, sdk, BN, found, pool, mintA, mintB, symA: sym(mintA), symB: sym(mintB), priced, limitPct: limitOf(input.options) };
}

/** Amounts for a deposit into a range, one side named. → { base, baseRaw, otherMax, expectA, expectB } */
async function sizeDeposit(c, tickLower, tickUpper, side, raw) {
  const inputA = side === "A";
  const sized = await c.sdk.PoolUtils.getLiquidityAmountOutFromAmountIn({
    poolInfo: c.pool.poolInfo, inputA, tickLower, tickUpper, amount: new c.BN(raw.toString()),
    slippage: c.limitPct / 100, add: true, amountHasFee: true, epochInfo: await c.client.fetchEpochInfo(),
  });
  // The library's own "with slippage" figures come out BELOW the plain amounts (seen live 2026-12-06), which
  // the program then refuses as too tight. The room for the price to move is added here instead.
  const room = BigInt(Math.round((1 + c.limitPct / 100) * 10_000));
  const a = big(sized.amountA.amount), b = big(sized.amountB.amount), maxA = a * room / 10_000n + 1n, maxB = b * room / 10_000n + 1n;
  return { base: inputA ? "MintA" : "MintB", baseRaw: raw, otherMax: inputA ? maxB : maxA, expectA: a, expectB: b, maxA: inputA ? raw : maxA, maxB: inputA ? maxB : raw };
}

/** What the wallet holds of the pool's two tokens. SOL counts for a wrapped-SOL side. */
async function held(c, deps) {
  const T = deps.solanaTokens ?? solanaTokens;
  const of = m => T.solanaBalance(c.wallet.address, m.address === SOL_MINT ? null : m.address, deps);
  const [a, b] = await Promise.all([of(c.mintA), of(c.mintB)]);
  return { a, b };
}

// ── Building one transaction and judging it ─────────────────────────────────────────────

/**
 * → { base64, extra, label, allow: { minA, minB, cost }, expect }   minA/minB: the least each token may change by
 * (negative = may leave the wallet), in base units.
 */
async function buildStep(kind, c, o, deps) {
  const { sdk, BN, client, pool } = c, tx = { txVersion: sdk.TxVersion.V0, computeBudgetConfig: COMPUTE };
  const pair = `${c.symA}/${c.symB}`;
  let built, allow, label, expect = {};
  if (kind === "collect" || kind === "remove") {
    const position = c.found.position, share = kind === "collect" ? 0 : o.share;
    const liquidity = share >= 1 ? position.liquidity : position.liquidity.mul(new BN(Math.round(share * 10_000))).div(new BN(10_000));
    const out = sdk.LiquidityMathUtil.getAmountsForLiquidity(pool.state.sqrtPriceX64, sdk.TickUtil.getSqrtPriceAtTick(position.tickLower), sdk.TickUtil.getSqrtPriceAtTick(position.tickUpper), liquidity, false);
    const keep = BigInt(Math.round((1 - c.limitPct / 100) * 10_000));
    const minA = big(out.amountA) * keep / 10_000n, minB = big(out.amountB) * keep / 10_000n;
    built = await client.clmm.decreaseLiquidity({
      poolInfo: pool.poolInfo, poolKeys: pool.poolKeys, ownerPosition: position,
      ownerInfo: { useSOLBalance: true, closePosition: kind === "remove" && share >= 1 },
      liquidity, amountMinA: new BN(minA.toString()), amountMinB: new BN(minB.toString()), ...tx,
    });
    allow = { minA, minB, cost: SOL_COST[kind] };
    expect = { a: big(out.amountA), b: big(out.amountB), closes: kind === "remove" && share >= 1 };
    label = kind === "collect" ? `Collect fees from ${pair}` : `Remove ${share >= 1 ? "all" : Math.round(share * 100) + "%"} of ${pair}`;
  } else if (kind === "add") {
    const position = c.found.position;
    const d = await sizeDeposit(c, position.tickLower, position.tickUpper, o.side, o.raw);
    built = await client.clmm.increasePositionFromBase({
      poolInfo: pool.poolInfo, poolKeys: pool.poolKeys, ownerPosition: position, ownerInfo: { useSOLBalance: true },
      base: d.base, baseAmount: new BN(d.baseRaw.toString()), otherAmountMax: new BN(d.otherMax.toString()), ...tx,
    });
    allow = { minA: -d.maxA, minB: -d.maxB, cost: SOL_COST.add };
    expect = { a: d.expectA, b: d.expectB };
    label = `Add to ${pair}`;
  } else if (kind === "open") {
    const d = await sizeDeposit(c, o.tickLower, o.tickUpper, o.side, o.raw);
    built = await client.clmm.openPositionFromBase({
      poolInfo: pool.poolInfo, poolKeys: pool.poolKeys, tickLower: o.tickLower, tickUpper: o.tickUpper, ownerInfo: { useSOLBalance: true },
      base: d.base, baseAmount: new BN(d.baseRaw.toString()), otherAmountMax: new BN(d.otherMax.toString()),
      withMetadata: "no-create", nft2022: true, ...tx,
    });
    allow = { minA: -d.maxA, minB: -d.maxB, cost: SOL_COST.open };
    expect = { a: d.expectA, b: d.expectB, nft: built.extInfo?.nftMint?.toBase58?.() ?? null };
    label = `Open a position in ${pair}`;
  } else throw new Error("Unknown step.");
  if (!built?.transaction?.serialize) throw new Error("This action does not fit in one Solana transaction. Nothing was signed.");
  return { base64: Buffer.from(built.transaction.serialize()).toString("base64"), extra: built.signers ?? [], label, allow, expect };
}

/**
 * Run a built step read-only and hold it to what it is allowed to do.
 * → { a, b, sol } the change in each token and in SOL (base units, signed), SOL sides folded into `sol`.
 */
export async function judge(step, c, deps = {}) {
  const S = deps.solanaSend ?? solanaSend, T = deps.solanaTokens ?? solanaTokens;
  await S.checkSigners(step.base64, c.wallet.address, step.extra);
  const solA = c.mintA.address === SOL_MINT, solB = c.mintB.address === SOL_MINT;
  const [accA, accB, others] = await Promise.all([solA ? [] : T.atasOf(c.wallet.address, c.mintA.address), solB ? [] : T.atasOf(c.wallet.address, c.mintB.address), T.everyTokenAccount(c.wallet.address, deps)]);
  const nft = c.found?.position.nftMint.toBase58();
  // The position's own token is burned when the position closes: that is not a token being taken
  const rest = others.filter(o => o.mint !== nft && o.mint !== c.mintA.address && o.mint !== c.mintB.address).map(o => o.account);
  const watched = [...new Set([...accA, ...accB, ...rest])];
  const did = await S.simulate(step.base64, c.wallet.address, watched, deps);
  const refuse = why => { throw new Error(`The transaction does not do what this action should (${why}). Nothing was signed.`); };
  if (S.grantsPower(did.logs, { ownMint: !!step.expect.nft })) refuse("it gives another party power over the wallet's tokens");
  const sum = list => list.reduce((s, a) => s + (did.tokens.get(a) ?? 0n), 0n);
  const a = solA ? null : sum(accA), b = solB ? null : sum(accB);
  if (a !== null && a < step.allow.minA) refuse(`it moves more ${c.symA} than allowed`);
  if (b !== null && b < step.allow.minB) refuse(`it moves more ${c.symB} than allowed`);
  // A wrapped-SOL side is paid in and out as SOL, together with the fees
  const solFloor = (solA ? step.allow.minA : 0n) + (solB ? step.allow.minB : 0n) - step.allow.cost;
  if (did.lamports < solFloor) refuse("it costs more SOL than allowed");
  for (const account of rest) if ((did.tokens.get(account) ?? 0n) < 0n) refuse("it takes another token from the wallet");
  return { a, b, sol: did.lamports };
}

const describe = (c, got) => [
  got.a !== null ? { symbol: c.symA, amount: human(got.a, c.mintA.decimals) } : null,
  got.b !== null ? { symbol: c.symB, amount: human(got.b, c.mintB.decimals) } : null,
  { symbol: "SOL", amount: human(got.sol, 9), note: c.mintA.address === SOL_MINT || c.mintB.address === SOL_MINT ? "the SOL side of the pool and the network cost together" : "network cost and account deposits" },
].filter(Boolean);

function stepOptions(input, c) {
  const o = input.options ?? {};
  if (input.action === "collect") return {};
  if (input.action === "remove" || input.action === "rerange") {
    const pct = input.action === "rerange" ? 100 : Number(o.percent ?? 100);
    if (!(pct > 0 && pct <= 100)) throw new Error("Remove between 1% and 100%.");
    if (c.found.position.liquidity.isZero()) throw new Error("This position holds no liquidity. Collect its fees instead.");
    return { share: pct / 100 };
  }
  const side = o.side === "B" ? "B" : "A", mint = side === "A" ? c.mintA : c.mintB;
  const raw = toRaw(o.amount, mint.decimals);
  if (raw <= 0n) throw new Error("Enter an amount above zero.");
  if (input.action === "add") return { side, raw };
  const r = rangeFor(o, c.pool.state, c.mintA, c.mintB);
  return { side, raw, ...r };
}

async function enough(c, step, deps) {
  const h = await held(c, deps);
  const need = (allowMin, have, sym, mint) => {
    const out = -allowMin + (mint.address === SOL_MINT ? step.allow.cost : 0n);
    if (allowMin < 0n && have < out) throw new Error(`This needs up to ${human(out, mint.decimals)} ${sym} and the wallet holds ${human(have, mint.decimals)}. Enter a smaller amount${sym === c.symA ? "" : ", or name the other token"}.`);
  };
  need(step.allow.minA, h.a, c.symA, c.mintA);
  need(step.allow.minB, h.b, c.symB, c.mintB);
}

const summary = c => ({
  pair: `${c.symA}/${c.symB}`, pool: c.pool.state.id.toBase58(), token_a: { symbol: c.symA, mint: c.mintA.address, decimals: c.mintA.decimals }, token_b: { symbol: c.symB, mint: c.mintB.address, decimals: c.mintB.decimals },
  fee_pct: c.pool.poolInfo.feeRate != null ? c.pool.poolInfo.feeRate * 100 : null, tick: c.pool.state.tickCurrent, spacing: c.pool.state.tickSpacing,
  price: priceOfTick(c.pool.state.tickCurrent, c.mintA.decimals, c.mintB.decimals),
  position: c.found ? { nft: c.found.position.nftMint.toBase58(), tick_lower: c.found.position.tickLower, tick_upper: c.found.position.tickUpper,
    price_lower: priceOfTick(c.found.position.tickLower, c.mintA.decimals, c.mintB.decimals), price_upper: priceOfTick(c.found.position.tickUpper, c.mintA.decimals, c.mintB.decimals),
    amount_a: human(c.found.amountA, c.mintA.decimals), amount_b: human(c.found.amountB, c.mintB.decimals), fee_a: human(c.found.feeA, c.mintA.decimals), fee_b: human(c.found.feeB, c.mintB.decimals) } : null,
});

/** A pool (`pool`) or one of the wallet's positions (`nft`), for the dialog to draw itself. Reads only. */
export async function info(input, deps = {}) {
  const c = await context({ wallet: input.wallet, nft: input.nft, pool: input.pool, action: input.nft ? "collect" : "open", options: {} }, deps);
  return { ok: true, ...summary(c) };
}
/** The wallets that can sign on Solana, without any key. */
export const wallets = async (deps = {}) => (await (deps.listSolanaSenders ?? solanaSend.listSolanaSenders)(deps)).map(w => ({ id: w.id, name: w.name, address: w.address, kind: w.kind }));

/** What an action would do. Reads and runs read-only; signs nothing. */
export async function preview(input, deps = {}) {
  if (!ACTIONS.includes(input.action)) throw new Error("Unknown action.");
  const c = await context(input, deps), o = stepOptions(input, c);
  const first = input.action === "rerange" ? "remove" : input.action;
  const step = await buildStep(first, c, o, deps);
  if (first === "add" || first === "open") await enough(c, step, deps);
  const got = await judge(step, c, deps);
  const out = {
    ok: true, action: input.action, wallet: { id: c.wallet.id, name: c.wallet.name, address: c.wallet.address, kind: c.wallet.kind, encrypted: !!c.wallet.encrypted, remembered: c.wallet.remembered ?? 0, other: c.wallet.other ?? null, mine: c.wallet.mine ?? null },
    ...summary(c), limit_pct: c.limitPct, seen_tick: c.pool.state.tickCurrent,
    steps: [step.label], does: describe(c, got), warnings: [],
  };
  if (o.tickLower != null) out.range = { tick_lower: o.tickLower, tick_upper: o.tickUpper, price_lower: o.priceLower, price_upper: o.priceUpper };
  if (input.action === "rerange") {
    const r = rangeFor(input.options, c.pool.state, c.mintA, c.mintB);
    out.range = { tick_lower: r.tickLower, tick_upper: r.tickUpper, price_lower: r.priceLower, price_upper: r.priceUpper };
    out.steps.push(`Open a new position in ${out.pair} with what came out`);
    out.warnings.push("Nothing is swapped: whatever does not fit the new range stays in the wallet. The second step is shown again, with its own figures, once the first has landed.");
  }
  if (input.action === "open" || input.action === "rerange") {
    const now = c.pool.state.tickCurrent, r = out.range;
    if (now < r.tick_lower || now >= r.tick_upper) out.warnings.push("The price is outside this range: the position would hold one token only and earn nothing until the price comes into it.");
  }
  if (c.wallet.kind === "secure_vault") out.warnings.push("A Solana transaction must be signed within about a minute of being built. Have the phone ready before you start.");
  return out;
}

// ── Jobs ────────────────────────────────────────────────────────────────────────────────

const jobs = new Map();
const publicJob = (j, deps = {}) => {
  let vault = null;
  if (j.vault_job_id) { try { vault = (deps.vaults ?? j.vaults)?.getJob(j.vault_job_id) ?? null; } catch { vault = null; } }
  return { id: j.id, status: j.status, title: j.title, steps: j.steps, step: j.step, text: j.text, vault, signer: j.signer, outcome: j.outcome };
};
export function getJob(id, deps = {}) { const j = jobs.get(String(id)); return j ? publicJob(j, deps) : null; }
export function cancelJob(id) {
  const j = jobs.get(String(id));
  if (!j) return null;
  if (j.status === "running") { j.abort.abort(); if (j.vault_job_id) { try { j.vaults?.cancelJob(j.vault_job_id); } catch { /* gone */ } } }
  return publicJob(j);
}
export function _reset() { jobs.clear(); }

async function record(action, c, got, signature, deps) {
  try {
    const db = deps.db ?? await import("../db.mjs");
    const usd = (raw, mint) => (raw === null ? 0 : Math.abs(human(raw, mint.decimals)) * (c.priced.get(mint.address)?.price ?? 0));
    const solSide = c.mintA.address === SOL_MINT ? c.mintA : c.mintB.address === SOL_MINT ? c.mintB : null;
    const value = usd(got.a, c.mintA) + usd(got.b, c.mintB) + (solSide ? usd(got.sol, solSide) : 0);
    db.insertTrade({ strategy_id: "raydium", action, asset: `${c.symA}/${c.symB}`, size: value, price: 1, leverage: 1, pnl: action === "COLLECT FEES" ? value : null, exchange: "raydium",
      result: { venue: "raydium", chain: "solana", hash: signature, pool: c.pool.state.id.toBase58(), wallet: c.wallet.name, nft: c.found?.position.nftMint.toBase58() ?? null,
        amounts: describe(c, got).map(d => ({ symbol: d.symbol, amount: d.amount })) } });
  } catch (e) { console.error("[raydium] history row:", firstLine(e)); }
}
const HISTORY = { collect: "COLLECT FEES", remove: "REMOVE LIQUIDITY", add: "ADD LIQUIDITY", open: "OPEN POSITION" };

/**
 * Start an action. { action, wallet, nft | pool, options, seen_tick, password, remember, confirm: "CONFIRM" }
 * → the job, to be followed with getJob.
 */
export async function start(input, deps = {}) {
  if (input.confirm !== "CONFIRM") throw new Error("Not confirmed.");
  if (!ACTIONS.includes(input.action)) throw new Error("Unknown action.");
  if (process.env.TRADER_DRY_RUN === "1" && !deps.allowDryRun) throw new Error("The app is running in dry-run mode: nothing is signed. Previews still work.");
  if ([...jobs.values()].some(j => j.status === "running")) throw new Error("Another Raydium action is still running. Wait for it to finish.");
  const c = await context(input, deps);
  stepOptions(input, c);                                    // refuse bad input before a job exists
  const w = c.wallet, needsPw = w.kind === "fast_vault" || (w.kind === "secure_vault" && w.encrypted);
  if (needsPw && !input.password && !w.remembered) throw new Error(w.kind === "fast_vault" ? "Enter the vault password." : "This share is encrypted. Enter its password.");
  const pair = `${c.symA}/${c.symB}`;
  const job = { id: randomBytes(8).toString("hex"), status: "running", step: 0, text: "Starting…", vault_job_id: null, outcome: null, abort: new AbortController(),
    title: { collect: "Collect fees", remove: "Remove liquidity", add: "Add liquidity", open: "Open a position", rerange: "Move range" }[input.action] + ` · ${pair}`,
    steps: input.action === "rerange" ? [`Remove all of ${pair}`, `Open a new position in ${pair}`] : [{ collect: "Collect fees", remove: "Remove liquidity", add: "Add liquidity", open: "Open the position" }[input.action]],
    signer: { kind: w.kind, name: w.name, other: w.other ?? null, mine: w.mine ?? null }, vaults: w.kind === "key" ? null : (deps.vaults ?? await import("../vaults.mjs")) };
  jobs.set(job.id, job);
  if (jobs.size > 30) jobs.delete(jobs.keys().next().value);

  (async () => {
    const links = [];
    try {
      const sender = await (deps.solanaSender ?? solanaSend.solanaSender)(w.id, { password: input.password || "", remember: !!input.remember, signal: job.abort.signal, onVaultJob: id => { job.vault_job_id = id; } }, deps);
      const doStep = async (kind, ctx, options, index) => {
        job.step = index; job.text = "Building the transaction…";
        const step = await buildStep(kind, ctx, options, deps);
        if (kind === "add" || kind === "open") await enough(ctx, step, deps);
        job.text = "Checking what it does…";
        const got = await judge(step, ctx, deps);
        if (job.abort.signal.aborted) throw new Error("Stopped. Nothing more was signed.");
        job.text = "Signing…";
        const { signature } = await sender.send(step.base64, { label: step.label, extra: step.extra });
        links.push({ label: step.label, href: solanaSend.txUrl(signature) });
        await record(HISTORY[kind], ctx, got, signature, deps);
        return { got, step };
      };
      // The price must not have run away between the owner's look and now
      if (input.seen_tick != null) {
        const moved = Math.abs(c.pool.state.tickCurrent - Number(input.seen_tick)), allowed = Math.ceil(Math.log(1 + c.limitPct / 100) / Math.log(1.0001));
        if (moved > allowed) throw new Error(`The price moved more than your ${c.limitPct}% limit since the preview. Look again. Nothing was signed.`);
      }
      let text;
      if (input.action !== "rerange") {
        const { got, step } = await doStep(input.action, c, stepOptions(input, c), 0);
        text = `Done. ${describe(c, got).filter(d => d.symbol !== "SOL" || d.amount > 0).map(d => `${d.amount > 0 ? "+" : ""}${+d.amount.toFixed(6)} ${d.symbol}`).join(", ")}.` + (step.expect.nft ? " The new position is in the wallet." : "");
      } else {
        const range = rangeFor(input.options, c.pool.state, c.mintA, c.mintB);
        const { got } = await doStep("remove", c, { share: 1 }, 0);
        // What came out, as the read-only run saw it. A SOL side arrives as SOL together with the cost, so keep a little back.
        const solSide = c.mintA.address === SOL_MINT ? "A" : c.mintB.address === SOL_MINT ? "B" : null;
        const outA = solSide === "A" ? (got.sol > SOL_COST.open ? got.sol - SOL_COST.open : 0n) : got.a ?? 0n;
        const outB = solSide === "B" ? (got.sol > SOL_COST.open ? got.sol - SOL_COST.open : 0n) : got.b ?? 0n;
        const fresh = await context({ ...input, action: "open", pool: c.pool.state.id.toBase58() }, deps);
        // Lead with the token of which everything fits; the other side is then no more than what came out
        const tryA = outA > 0n ? await sizeDeposit(fresh, range.tickLower, range.tickUpper, "A", outA).catch(() => null) : null;
        const lead = tryA && tryA.maxB <= outB ? { side: "A", raw: outA } : { side: "B", raw: outB };
        if (lead.raw <= 0n) throw new Error("The liquidity was removed and is in the wallet. The new range takes none of what came out, so no position was opened.");
        try { await doStep("open", fresh, { ...lead, ...range }, 1); }
        catch (e) { if (e?.inFlight) throw e; throw new Error(`The liquidity was removed and is in the wallet. The new position was not opened: ${firstLine(e)}`); }
        text = "Done. The old position is closed and the new one is in the wallet. Anything that did not fit the new range stays in the wallet.";
      }
      job.outcome = { kind: "success", text, links };
    } catch (e) {
      if (e?.inFlight && e.hash) links.push({ label: "Transaction", href: solanaSend.txUrl(e.hash) });
      job.outcome = { kind: e?.inFlight ? "pending" : "error", text: firstLine(e), links };
    }
    job.status = "done"; job.vault_job_id = null;
  })();
  return publicJob(job, deps);
}
