/**
 * accumulate.mjs — run an Accumulate plan: a budget spent on one token in parts, and sold by its rules.
 *
 * The plan is built and saved on agentsignal.app (/accumulate). It is not a LONG / SHORT / FLAT
 * strategy, so it does not go through executeTrade. On each run:
 *
 *   1. the site is asked what the plan's rules read now (start, exit, gates, dip, price);
 *      it says what is true and nothing about what to do;
 *   2. `decide` works out what is due from that and from this app's own record of the plan
 *      (is a run in progress, which scheduled part is next, what is left in the reserve);
 *   3. each step is carried out through the strategy's venue, one at a time, and the record
 *      is saved after each. A step that fails stops the run; what was done stays done.
 *
 * `decide` and `applyStep` are pure and mirror the site's backtest (app/lib/accumulate.ts there):
 * KEEP THE TWO IN STEP. A change to a rule in one is a change in the other.
 *
 * Time is in days and may be a part of one (buy every 0.2 days), measured from the moment a run
 * started to the moment of the reading. Selling is by share of what is held, never dollars: a rip
 * fires whenever the price is far enough above the average price paid, with no date to wait for.
 *
 * Three things a backtest does not have:
 *   - The app may not have run when a scheduled part was due (lid closed). On waking, ONE scheduled
 *     buy is made; the ones missed are not made up, their money joins the reserve for dips.
 *     A scheduled sale that was missed IS made up: the schedule's point is to end at nothing held.
 *   - The app runs many times an hour. A scheduled part happens once per time it is due, and a dip
 *     buy or a rip sale at most once an hour whatever the plan's wait says (prices are hourly).
 *   - Nothing scheduled is bought after the buy period has ended.
 *
 * Venue: Uniswap only for now (exchanges/uniswap.mjs has buyUsd / sellShare and keeps the ledger of
 * what the plan bought, which is where the average price paid comes from). Every limit there
 * applies: an Automated wallet, the daily cap, the market price check.
 * Owner's yes for this runner: 2026-12-03.
 */

import { getExchange, fetchSignal, isDryRun, parseFill } from "./execution.mjs";
import { getAccumulateState, setAccumulateState, insertTrade, setStrategySymbol } from "./db.mjs";

const DAY = 86_400_000, HOUR = 3_600_000;
/** A part is due a hair early rather than a run late: 0.2 days is not a whole number of milliseconds in floating point. */
const EPS = 1e-9;
const money = n => "$" + Number(n).toFixed(2);
const pct = share => `${+(share * 100).toFixed(1)}%`;
/** A token amount for the history: eight figures, not eighteen. */
const amt = n => +Number(n).toPrecision(8);

/** The moment of a reading, in milliseconds. An older answer without `time` is read as the start of its day. */
export const readingTime = reading => { const t = Date.parse(reading.time ?? ""); return Number.isFinite(t) ? t : Date.parse(reading.date); };
/** How many parts a schedule has. The allowance keeps 3 days every 0.2 days at 15 parts. */
export const partCount = (periodDays, cadenceDays) => Math.max(1, Math.ceil(periodDays / cadenceDays - EPS));
/** How a budget splits: the scheduled parts, and what is left over as the reserve for dips. */
export function tranches(totalUsd, periodDays, cadenceDays, baseUsd) {
  const count = partCount(periodDays, cadenceDays), scheduled = baseUsd * count;
  return { count, scheduled, reserve: Math.max(0, totalUsd - scheduled) };
}

export const freshState = () => ({
  status: "idle", cycle_start: null, cycle_start_ms: null, runs: 0, last_exit: null,
  buy_next: 0, reserve: 0, last_dip_ms: null, spent: 0,
  sell_next: 0, last_rip_ms: null, last_rip_price: null, set_aside: 0,
});

/**
 * The record after a step.
 * `done` is what really happened when the step was carried out: { usd } for a buy, { usd, paid, all } for a
 * sale (`paid` is what the tokens sold had cost, `all` that nothing is held after it). Without it the step's
 * own estimate is used, which is how `decide` looks ahead.
 */
export function applyStep(plan, state, step, reading, done = step) {
  const b = plan.buy, now = readingTime(reading), s = { ...state };
  // What a sale brings in: back to the reserve dips are bought from, by the plan's choice.
  const afterSale = () => {
    const usd = done.usd ?? 0, paid = done.paid ?? 0, reuse = plan.sell?.reuse ?? "none";
    const back = reuse === "all" ? usd : reuse === "principal" ? Math.min(usd, paid) : 0;
    s.reserve += back; s.set_aside = (s.set_aside ?? 0) + usd - back;
  };
  switch (step.kind) {
    case "start": {
      const bt = tranches(b.budgetUsd, b.periodDays, b.cadenceDays, b.baseBuyUsd);
      return { ...freshState(), status: "running", cycle_start: reading.date, cycle_start_ms: now, runs: (state.runs ?? 0) + 1, last_exit: state.last_exit ?? null,
        reserve: b.budgetUsd - (b.baseBuyUsd > 0 ? bt.scheduled : 0) };
    }
    case "buy": s.buy_next = step.due; s.reserve += step.missed * b.baseBuyUsd; s.spent += done.usd; return s;
    case "skip_buy": s.buy_next = step.due; s.reserve += (step.missed + 1) * b.baseBuyUsd; return s;
    case "dip_buy": s.reserve -= done.usd; s.spent += done.usd; s.last_dip_ms = now; return s;
    case "rip_sell": afterSale(); s.last_rip_ms = now; s.last_rip_price = done.all ? null : reading.price; return s;
    case "sell": afterSale(); s.sell_next = step.due; if (done.all) s.last_rip_price = null; return s;
    case "skip_sell": s.sell_next = step.due; return s;
    case "exit": return { ...s, status: "idle", last_exit: reading.date, last_rip_price: null };
    default: throw new Error(`Unknown step "${step.kind}".`);
  }
}

/**
 * The record as it stands given what is really held. With nothing held, the price of the last rip sale means
 * nothing any more (the rest was sold some other way, or moved away): the next rip is measured from the next buys.
 * The runner applies this before it decides, so the record it saves agrees with what `decide` assumed.
 */
export function seenHoldings(state, held, price) {
  return (held?.tokens ?? 0) * price < 0.01 && state.last_rip_price != null ? { ...state, last_rip_price: null } : state;
}

/**
 * What is due now.  → steps, in the order to carry them out.
 *   plan     the saved plan (reading.plan)
 *   state    this app's record of it (freshState() the first time)
 *   reading  what the site says the rules read now
 *   held     what the plan holds: { tokens, entry } (entry = the average price paid, from the venue's ledger)
 * Each step after the first assumes the ones before it happened; the runner stops at the first that does not.
 */
export function decide(plan, state, reading, held = { tokens: 0, entry: 0 }) {
  const b = plan.buy, sp = plan.sell, price = reading.price, now = readingTime(reading);
  const steps = [];
  let s = seenHoldings({ ...freshState(), ...state }, held, price), tokens = held.tokens ?? 0, cost = tokens * (held.entry ?? 0);
  const push = (step, done) => { steps.push(step); s = applyStep(plan, s, step, reading, done ?? step); };
  const waited = (since, days) => since == null || now - since + 1 >= Math.max(days * DAY, HOUR);

  // The exit rule ends a run: everything is sold, and nothing else happens.
  if (s.status === "running" && reading.exit === true) return [{ kind: "exit" }];
  if (s.status !== "running") {
    // No start rule: any time will do, but not the day of an exit and not while the exit rule is still true.
    const mayStart = (reading.start === null || reading.start === true) && reading.exit !== true && s.last_exit !== reading.date;
    if (!mayStart) return [];
    push({ kind: "start" });
  }
  const n = (now - s.cycle_start_ms) / DAY;

  // The scheduled buy that is due, while the buy period runs. Older ones that were missed are not made up.
  if (b.baseBuyUsd > 0 && n < b.periodDays) {
    const count = partCount(b.periodDays, b.cadenceDays), due = Math.min(count, Math.floor(n / b.cadenceDays + EPS) + 1);
    if (s.buy_next < due) {
      const missed = due - s.buy_next - 1;
      if (reading.buyGate === false) push({ kind: "skip_buy", usd: b.baseBuyUsd, missed, due, why: "the gate is closed" });
      else { push({ kind: "buy", usd: b.baseBuyUsd, missed, due }); tokens += b.baseBuyUsd / price; cost += b.baseBuyUsd; }
    }
  }

  // A dip, while the buy period runs: from the reserve, and not inside the wait.
  if (b.dip && n < b.periodDays && reading.dip?.on === true && waited(s.last_dip_ms, b.dip.cooldownDays)) {
    const usd = Math.min(b.dip.buyUsd, s.reserve);
    if (usd >= 1) { push({ kind: "dip_buy", usd }); tokens += usd / price; cost += usd; }
  }

  if (sp) {
    const floorOk = sp.floorPrice == null || price >= sp.floorPrice;
    const sold = share => { const t = share >= 1 ? tokens : tokens * share, paid = share >= 1 ? cost : cost * share; tokens -= t; cost -= paid; return { usd: t * price, paid, all: tokens * price < 0.01 }; };

    // A rip, whenever something is held: the price is far enough above the average price paid
    // (or above the last rip sale). No date to wait for.
    if (sp.rip && floorOk && tokens * price >= 0.01 && cost > 0 && waited(s.last_rip_ms, sp.rip.cooldownDays)) {
      const ref = s.last_rip_price ?? cost / tokens;
      // The allowance is for floating point: 1200 × 1.2 is a hair over 1440, and a price of exactly 1440 is a 20% rise.
      if (price >= ref * (1 + sp.rip.risePct) * (1 - EPS)) push({ kind: "rip_sell", share: sp.rip.sellPct }, sold(sp.rip.sellPct));
    }

    // The schedule: what is held, in equal parts. Parts whose time passed while the app was not running are
    // sold together now, so the schedule still ends at nothing held.
    if (sp.schedule) {
      const m = n - sp.schedule.startAfterDays, parts = partCount(sp.schedule.periodDays, sp.schedule.cadenceDays);
      const due = m + EPS >= 0 ? Math.min(parts, Math.floor(m / sp.schedule.cadenceDays + EPS) + 1) : 0;
      if (s.sell_next < due) {
        const share = (due - s.sell_next) / (parts - s.sell_next);
        if (tokens * price < 0.01) push({ kind: "skip_sell", due, why: "nothing is left to sell" });
        else if (!floorOk) push({ kind: "skip_sell", due, why: "the price is under the floor" });
        else if (reading.sellGate === false) push({ kind: "skip_sell", due, why: "the gate is closed" });
        else push({ kind: "sell", share, due }, sold(share));
      }
    }
  }
  return steps;
}

const WORDS = {
  start: () => "start a run",
  buy: s => `buy ${money(s.usd)} (scheduled${s.missed ? `; ${s.missed} missed go${s.missed > 1 ? "" : "es"} to the reserve` : ""})`,
  skip_buy: s => `skip the scheduled buy: ${s.why}`,
  dip_buy: s => `buy ${money(s.usd)} on the dip`,
  sell: s => `sell ${pct(s.share)} of what is held (scheduled)`,
  skip_sell: s => `skip the scheduled sale: ${s.why}`,
  rip_sell: s => `sell ${pct(s.share)} of what is held on the rip`,
  exit: () => "exit: sell everything",
};
export const stepWords = step => WORDS[step.kind](step);

/**
 * One run of a plan. `deps` is for tests: { exchange, reading }.
 * → { ok, action, signal }, or { ok: false, error, fetchFailed? } in the shape runStrategyOnce returns.
 */
export async function runAccumulateOnce(strategy, deps = {}) {
  const reading = deps.reading ?? await fetchSignal({ ...strategy, risk: { ...(strategy.risk ?? {}), mode: "accumulate" } });
  if (!reading) return { ok: false, error: "Could not fetch the plan's reading", fetchFailed: true };
  const plan = reading.plan;
  if (!plan?.buy || !reading.date || !(reading.price > 0)) return { ok: false, error: "The site's answer for this plan could not be read." };
  // A plan saved before selling was by share has dollar fields this runner no longer reads. Refuse it rather than never sell.
  if (plan.sell && (plan.sell.totalSellUsd != null || plan.sell.baseSellUsd != null || plan.sell.rip?.sellUsd != null)) {
    return { ok: false, error: `${strategy.name} was saved with an older sell plan (dollar amounts). Open it on agentsignal.app/accumulate and save it again.` };
  }

  // WHAT IS BOUGHT COMES FROM THE PLAN, never from this app's own row for the strategy. On 2026-12-03 the owner's first
  // plan, for ETH, bought cbBTC: the add form's symbol had been left at its default (BTC-USD) and the runner believed it.
  // The readings (price, dip, rip) are all for the plan's asset, so anything else would also be judged by the wrong price.
  const asset = String(plan.asset ?? "").toUpperCase();
  if (!asset) return { ok: false, error: "The plan does not say what to buy." };
  const symbol = `${asset}-USD`;
  // "ETH", "ETH-USD" and "ETH/USDC" all mean ETH: the owner's own wording is left alone. Only another asset is corrected.
  const rowAsset = String(strategy.symbol ?? "").toUpperCase().replace(/[-/]USD[CT]?$/, "");
  if (rowAsset !== asset && !isDryRun()) {
    console.warn(`[accumulate] ${strategy.name}: this app had it down as ${strategy.symbol}; the plan is for ${asset}. Corrected.`);
    try { setStrategySymbol(strategy.id, symbol); } catch { /* the run still uses the plan's asset */ }
  }
  strategy = { ...strategy, symbol, token_address: null };
  let exchange;
  try { exchange = deps.exchange ?? await getExchange(strategy); } catch (e) { return { ok: false, error: e.message }; }
  if (typeof exchange.buyUsd !== "function" || typeof exchange.sellShare !== "function") {
    return { ok: false, error: `An Accumulate plan runs on Uniswap for now. Set ${strategy.name}'s venue to "Uniswap on Base" in its settings.` };
  }

  let position;
  try { position = await exchange.getPosition(asset); } catch (e) { return { ok: false, error: e.message }; }
  let tokens = Math.abs(parseFloat(position?.szi ?? "0")), entry = parseFloat(position?.entryPx ?? "0");
  const state = seenHoldings({ ...freshState(), ...(getAccumulateState(strategy.id) ?? {}) }, { tokens }, reading.price);
  const steps = decide(plan, state, reading, { tokens, entry });
  const now = readingTime(reading);
  const label = s => (s.status === "running" ? ((now - s.cycle_start_ms) / DAY < plan.buy.periodDays ? "ACCUMULATING" : "HOLDING") : "IDLE");

  if (!steps.length) {
    const action = state.status === "running" ? "Nothing due now" : "Waiting for the start rule";
    console.log(`[accumulate] ${strategy.name}: ${action}`);
    return { ok: true, signal: label(state), action };
  }
  if (isDryRun()) {
    const action = `[DRY RUN] Would: ${steps.map(stepWords).join(", then ")}`;
    console.log(`[accumulate] ${strategy.name}: ${action}`);
    return { ok: true, signal: label(state), action };
  }

  const done = [];
  let s = state;
  const record = (action, fill, pnl = null, result = null) => {
    insertTrade({ strategy_id: strategy.id, action, asset, size: fill?.size ?? null, price: fill?.price ?? reading.price, leverage: 1, pnl, result });
    console.log(`[accumulate] ✅ ${action}`);
  };
  const gain = fill => (entry > 0 ? Math.round((fill.price - entry) * fill.size * 100) / 100 : null);
  for (const step of steps) {
    try {
      let what = step;
      if (step.kind === "buy" || step.kind === "dip_buy") {
        const result = await exchange.buyUsd(asset, step.usd);            // not retried: a swap is not idempotent
        const fill = parseFill(result);
        if (!fill?.filled) throw new Error(`The buy did not fill: ${fill?.error ?? "no fill reported"}`);
        const usd = result?.usd ?? fill.size * fill.price;
        entry = (entry * tokens + usd) / (tokens + fill.size); tokens += fill.size;
        what = { ...step, usd };
        record(`ACCUMULATE ${step.kind === "dip_buy" ? "DIP BUY" : "BUY"} ${money(usd)} → ${amt(fill.size)} ${asset} @ ~$${fill.price.toLocaleString()}`, fill, null, result);
      } else if (step.kind === "sell" || step.kind === "rip_sell") {
        const result = await exchange.sellShare(asset, step.share);
        const fill = parseFill(result);
        if (result && !fill?.filled) throw new Error(`The sale did not fill: ${fill?.error ?? "no fill reported"}`);
        if (fill) {
          const usd = result?.usd ?? fill.size * fill.price;
          tokens = Math.max(0, tokens - fill.size);
          what = { ...step, usd, paid: entry * fill.size, all: step.share >= 1 || tokens * reading.price < 0.01 };
          record(`ACCUMULATE ${step.kind === "rip_sell" ? "RIP SELL" : "SELL"} ${amt(fill.size)} ${asset} @ ~$${fill.price.toLocaleString()} (${money(usd)})`, fill, gain(fill), result);
        } else what = { ...step, usd: 0, paid: 0, all: true };
      } else if (step.kind === "exit") {
        const result = tokens > 0 ? await exchange.closePosition(asset) : null;
        const fill = parseFill(result);
        if (result && !fill?.filled) throw new Error(`The exit did not fill: ${fill?.error ?? "no fill reported"}`);
        record(fill ? `ACCUMULATE EXIT: CLOSED ${amt(fill.size)} ${asset} @ ~$${fill.price.toLocaleString()}` : `ACCUMULATE EXIT: nothing was held`, fill, fill ? gain(fill) : null, result);
        tokens = 0;
      } else if (step.kind === "start") {
        console.log(`[accumulate] ${strategy.name}: a run starts (${money(plan.buy.budgetUsd)} over ${plan.buy.periodDays} days)`);
      } else console.log(`[accumulate] ${strategy.name}: ${stepWords(step)}`);
      s = applyStep(plan, s, step, reading, what);
      setAccumulateState(strategy.id, s);
      done.push(stepWords(what));
    } catch (e) {
      console.warn(`[accumulate] ${strategy.name}: stopped at "${stepWords(step)}": ${e.message}`);
      return { ok: false, signal: label(s), error: e.message, action: done.length ? `Done before the error: ${done.join(", then ")}` : undefined };
    }
  }
  return { ok: true, signal: label(s), action: done.join(", then ") };
}
