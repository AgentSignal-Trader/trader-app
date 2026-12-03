/**
 * accumulate.mjs — run an Accumulate plan: a budget spent on one token in parts, and sold by its rules.
 *
 * The plan is built and saved on agentsignal.app (/accumulate). It is not a LONG / SHORT / FLAT
 * strategy, so it does not go through executeTrade. On each run:
 *
 *   1. the site is asked what the plan's rules read today (start, exit, gates, dip, price);
 *      it says what is true and nothing about what to do;
 *   2. `decide` works out what is due from that and from this app's own record of the plan
 *      (is a run in progress, which scheduled part is next, what is left in the reserve);
 *   3. each step is carried out through the strategy's venue, one at a time, and the record
 *      is saved after each. A step that fails stops the run; what was done stays done.
 *
 * `decide` and `applyStep` are pure and mirror the site's backtest (app/lib/accumulate.ts there):
 * keep the two in step. Two things a backtest does not have:
 *   - The app may not have run on a scheduled date (lid closed). On waking, ONE scheduled part is
 *     bought; the ones missed are not made up, their money joins the reserve for dips.
 *   - The app runs many times a day. A scheduled part happens once per date it is due, and a dip
 *     or a rip at most once a day.
 *
 * Venue: Uniswap only for now (exchanges/uniswap.mjs has buyUsd / sellUsd and keeps the ledger of
 * what the plan bought). Every limit there applies: an Automated wallet, the daily cap, the market
 * price check. Owner's yes for this runner: 2026-12-03.
 */

import { getExchange, fetchSignal, isDryRun, parseFill } from "./execution.mjs";
import { getAccumulateState, setAccumulateState, insertTrade } from "./db.mjs";

const DAY = 86_400_000;
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const money = n => "$" + Number(n).toFixed(2);

/** How a total splits: the scheduled parts, and what is left over as the reserve. */
export function tranches(totalUsd, periodDays, cadenceDays, baseUsd) {
  const count = Math.max(1, Math.ceil(periodDays / cadenceDays));
  const scheduled = baseUsd * count;
  return { count, scheduled, reserve: Math.max(0, totalUsd - scheduled) };
}

export const freshState = () => ({
  status: "idle", cycle_start: null, runs: 0, last_exit: null,
  buy_next: 0, reserve: 0, last_dip: null, spent: 0,
  sell_next: 0, sell_reserve: 0, last_sell_price: null, last_rip: null,
});

/** The record after a step. `usd` is what was really spent or sold when the step was carried out. */
export function applyStep(plan, state, step, reading, usd = step.usd) {
  const b = plan.buy, sp = plan.sell, today = reading.date, s = { ...state };
  switch (step.kind) {
    case "start": {
      const bt = tranches(b.budgetUsd, b.periodDays, b.cadenceDays, b.baseBuyUsd);
      const st = sp ? tranches(sp.totalSellUsd, sp.periodDays, sp.cadenceDays, sp.baseSellUsd) : null;
      return { ...freshState(), status: "running", cycle_start: today, runs: (state.runs ?? 0) + 1, last_exit: state.last_exit ?? null,
        reserve: b.budgetUsd - (b.baseBuyUsd > 0 ? bt.scheduled : 0), sell_reserve: sp ? sp.totalSellUsd - (sp.baseSellUsd > 0 ? st.scheduled : 0) : 0 };
    }
    case "buy": s.buy_next = step.due; s.reserve += step.missed * b.baseBuyUsd; s.spent += usd; return s;
    case "skip_buy": s.buy_next = step.due; s.reserve += (step.missed + 1) * b.baseBuyUsd; return s;
    case "dip_buy": s.reserve -= usd; s.spent += usd; s.last_dip = today; return s;
    case "sell_ref": s.last_sell_price = reading.price; return s;
    case "sell": s.sell_next = step.due; s.sell_reserve += step.missed * sp.baseSellUsd; s.last_sell_price = reading.price; return s;
    case "skip_sell": s.sell_next = step.due; s.sell_reserve += (step.missed + (step.toReserve ? 1 : 0)) * sp.baseSellUsd; return s;
    case "rip_sell": s.sell_reserve -= usd; s.last_rip = today; s.last_sell_price = reading.price; return s;
    case "exit": return { ...s, status: "idle", last_exit: today };
    default: throw new Error(`Unknown step "${step.kind}".`);
  }
}

/**
 * What is due now.  → steps, in the order to carry them out.
 *   plan     the saved plan (reading.plan)
 *   state    this app's record of it (freshState() the first time)
 *   reading  what the site says the rules read today
 *   heldUsd  what the plan holds now, in dollars at today's price
 * Each step after the first assumes the ones before it happened; the runner stops at the first that does not.
 */
export function decide(plan, state, reading, heldUsd = 0) {
  const b = plan.buy, sp = plan.sell, today = reading.date, price = reading.price;
  const steps = [];
  let s = { ...freshState(), ...state }, held = heldUsd;
  const push = step => { steps.push(step); s = applyStep(plan, s, step, reading); };

  // The exit rule ends a run: everything is sold, and nothing else happens that day.
  if (s.status === "running" && reading.exit === true) return [{ kind: "exit" }];
  if (s.status !== "running") {
    // No start rule: any day will do, but not the day of an exit and not while the exit rule is still true.
    const mayStart = (reading.start === null || reading.start === true) && reading.exit !== true && s.last_exit !== today;
    if (!mayStart) return [];
    push({ kind: "start" });
  }
  const n = dayDiff(s.cycle_start, today);

  // The scheduled buy that is due. Older ones that were missed are not made up: their money joins the reserve.
  // Only while the buy period runs: a plan that wakes after its period has ended buys nothing late.
  if (b.baseBuyUsd > 0 && n < b.periodDays) {
    const bt = tranches(b.budgetUsd, b.periodDays, b.cadenceDays, b.baseBuyUsd);
    const due = Math.min(bt.count, Math.floor(n / b.cadenceDays) + 1);
    if (s.buy_next < due) {
      const missed = due - s.buy_next - 1, usd = Math.min(b.baseBuyUsd, b.budgetUsd - s.spent);
      if (reading.buyGate === false) push({ kind: "skip_buy", usd: b.baseBuyUsd, missed, due, why: "the gate is closed" });
      else if (usd < 1) push({ kind: "skip_buy", usd: b.baseBuyUsd, missed, due, why: "the budget is spent" });
      else { push({ kind: "buy", usd, missed, due }); held += usd; }
    }
  }

  // A dip, while the buy period runs: from the reserve, once a day at most, and not inside the cooldown.
  if (b.dip && n < b.periodDays && reading.dip?.on === true && s.last_dip !== today && (s.last_dip === null || dayDiff(s.last_dip, today) >= b.dip.cooldownDays)) {
    const usd = Math.min(b.dip.buyUsd, s.reserve, b.budgetUsd - s.spent);
    if (usd >= 1) { push({ kind: "dip_buy", usd }); held += usd; }
  }

  // The sell plan, once it begins.
  if (sp) {
    const m = n - sp.startAfterDays;
    if (m >= 0 && m < sp.periodDays) {
      if (s.last_sell_price == null) push({ kind: "sell_ref" });
      // A rip is judged against the last sale before today, so a scheduled sale now does not hide it.
      const ref = s.last_sell_price, underFloor = sp.floorPrice != null && price < sp.floorPrice;
      if (sp.baseSellUsd > 0) {
        const st = tranches(sp.totalSellUsd, sp.periodDays, sp.cadenceDays, sp.baseSellUsd);
        const due = Math.min(st.count, Math.floor(m / sp.cadenceDays) + 1);
        if (s.sell_next < due) {
          const missed = due - s.sell_next - 1, skip = (why, toReserve) => push({ kind: "skip_sell", usd: sp.baseSellUsd, missed, due, why, toReserve });
          if (underFloor) skip("the price is under the floor", true);
          else if (reading.sellGate === false) skip("the gate is closed", true);
          else if (held < 0.01) skip("nothing is left to sell", false);
          else { push({ kind: "sell", usd: Math.min(sp.baseSellUsd, held), missed, due }); held -= Math.min(sp.baseSellUsd, held); }
        }
      }
      if (sp.rip && !underFloor && held >= 0.01 && price >= ref * (1 + sp.rip.risePct) && s.last_rip !== today && (s.last_rip === null || dayDiff(s.last_rip, today) >= sp.rip.cooldownDays)) {
        const usd = Math.min(sp.rip.sellUsd, s.sell_reserve, held);
        if (usd >= 1) push({ kind: "rip_sell", usd });
      }
    }
  }
  return steps;
}

const WORDS = {
  start: () => "start a run",
  buy: s => `buy ${money(s.usd)} (scheduled${s.missed ? `; ${s.missed} missed date${s.missed > 1 ? "s" : ""} go to the reserve` : ""})`,
  skip_buy: s => `skip the scheduled buy: ${s.why}`,
  dip_buy: s => `buy ${money(s.usd)} on the dip`,
  sell_ref: () => "selling begins",
  sell: s => `sell ${money(s.usd)} (scheduled)`,
  skip_sell: s => `skip the scheduled sale: ${s.why}`,
  rip_sell: s => `sell ${money(s.usd)} on the rip`,
  exit: () => "exit: sell everything",
};
export const stepWords = step => WORDS[step.kind](step);

/**
 * One run of a plan. `deps` is for tests: { exchange, reading }.
 * → { ok, action, signal }, or { ok: false, error, fetchFailed? } in the shape runStrategyOnce returns.
 */
export async function runAccumulateOnce(strategy, deps = {}) {
  const asset = String(strategy.symbol ?? "").replace(/[-/]USD$/, "");
  const reading = deps.reading ?? await fetchSignal({ ...strategy, risk: { ...(strategy.risk ?? {}), mode: "accumulate" } });
  if (!reading) return { ok: false, error: "Could not fetch the plan's reading", fetchFailed: true };
  const plan = reading.plan;
  if (!plan?.buy || !reading.date || !(reading.price > 0)) return { ok: false, error: "The site's answer for this plan could not be read." };

  let exchange;
  try { exchange = deps.exchange ?? await getExchange(strategy); } catch (e) { return { ok: false, error: e.message }; }
  if (typeof exchange.buyUsd !== "function" || typeof exchange.sellUsd !== "function") {
    return { ok: false, error: `An Accumulate plan runs on Uniswap for now. Set ${strategy.name}'s venue to "Uniswap on Base" in its settings.` };
  }

  let position;
  try { position = await exchange.getPosition(asset); } catch (e) { return { ok: false, error: e.message }; }
  const heldTokens = Math.abs(parseFloat(position?.szi ?? "0")), entry = parseFloat(position?.entryPx ?? "0");
  const state = { ...freshState(), ...(getAccumulateState(strategy.id) ?? {}) };
  const steps = decide(plan, state, reading, heldTokens * reading.price);
  const label = s => (s.status === "running" ? (dayDiff(s.cycle_start, reading.date) < plan.buy.periodDays ? "ACCUMULATING" : "HOLDING") : "IDLE");

  if (!steps.length) {
    const action = state.status === "running" ? "Nothing due today" : "Waiting for the start rule";
    console.log(`[accumulate] ${strategy.name}: ${action}`);
    return { ok: true, signal: label(state), action };
  }
  if (isDryRun()) {
    const action = `[DRY RUN] Would: ${steps.map(stepWords).join(", then ")}`;
    console.log(`[accumulate] ${strategy.name}: ${action}`);
    return { ok: true, signal: label(state), action };
  }

  const done = [];
  let s = state, held = heldTokens;
  const record = (action, fill, pnl = null, result = null) => {
    insertTrade({ strategy_id: strategy.id, action, asset, size: fill?.size ?? null, price: fill?.price ?? reading.price, leverage: 1, pnl, result });
    console.log(`[accumulate] ✅ ${action}`);
  };
  for (const step of steps) {
    try {
      let usd = step.usd;
      if (step.kind === "buy" || step.kind === "dip_buy") {
        const result = await exchange.buyUsd(asset, step.usd);            // not retried: a swap is not idempotent
        const fill = parseFill(result);
        if (!fill?.filled) throw new Error(`The buy did not fill: ${fill?.error ?? "no fill reported"}`);
        usd = result?.usd ?? fill.size * fill.price; held += fill.size;
        record(`ACCUMULATE ${step.kind === "dip_buy" ? "DIP BUY" : "BUY"} ${money(usd)} → ${fill.size} ${asset} @ ~$${fill.price.toLocaleString()}`, fill, null, result);
      } else if (step.kind === "sell" || step.kind === "rip_sell") {
        const result = await exchange.sellUsd(asset, step.usd);
        const fill = parseFill(result);
        if (result && !fill?.filled) throw new Error(`The sale did not fill: ${fill?.error ?? "no fill reported"}`);
        if (fill) {
          usd = result?.usd ?? fill.size * fill.price; held -= fill.size;
          record(`ACCUMULATE ${step.kind === "rip_sell" ? "RIP SELL" : "SELL"} ${fill.size} ${asset} @ ~$${fill.price.toLocaleString()} (${money(usd)})`, fill, entry > 0 ? Math.round((fill.price - entry) * fill.size * 100) / 100 : null, result);
        }
      } else if (step.kind === "exit") {
        const result = held > 0 ? await exchange.closePosition(asset) : null;
        const fill = parseFill(result);
        if (result && !fill?.filled) throw new Error(`The exit did not fill: ${fill?.error ?? "no fill reported"}`);
        record(fill ? `ACCUMULATE EXIT: CLOSED ${fill.size} ${asset} @ ~$${fill.price.toLocaleString()}` : `ACCUMULATE EXIT: nothing was held`, fill, fill && entry > 0 ? Math.round((fill.price - entry) * fill.size * 100) / 100 : null, result);
        held = 0;
      } else if (step.kind === "start") {
        console.log(`[accumulate] ${strategy.name}: a run starts (${money(plan.buy.budgetUsd)} over ${plan.buy.periodDays} days)`);
      } else if (step.kind === "skip_buy" || step.kind === "skip_sell") {
        console.log(`[accumulate] ${strategy.name}: ${stepWords(step)}`);
      }
      s = applyStep(plan, s, step, reading, usd);
      setAccumulateState(strategy.id, s);
      done.push(stepWords({ ...step, usd }));
    } catch (e) {
      console.warn(`[accumulate] ${strategy.name}: stopped at "${stepWords(step)}": ${e.message}`);
      return { ok: false, signal: label(s), error: e.message, action: done.length ? `Done before the error: ${done.join(", then ")}` : undefined };
    }
  }
  return { ok: true, signal: label(s), action: done.join(", then ") };
}
