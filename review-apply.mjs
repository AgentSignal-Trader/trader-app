/**
 * review-apply.mjs — put one tested variation from a review into effect, on the
 * owner's click, and undo it.
 *
 * This is the only part of the review feature that changes anything. What it
 * changes: the strategy's rules and risk settings on agentsignal.app (as the
 * account that owns the strategy), and the matching settings in this app. What
 * it never does: place, change or cancel an order.
 *
 * It is never called on a timer or by Claude. The page shows exactly what will
 * change and what that means for an open position (previewApply) before the
 * owner confirms, and everything it replaces is kept on the review so it can be
 * put back (undoApply).
 *
 * A changed sell rule takes effect at the app's next check, including on a
 * position that is open now. Leverage, stop-loss and take-profit apply from the
 * next position: an open position keeps the stop order already on the exchange.
 */

import {
  getStrategy, getReview, getLatestReview, upsertStrategy, setReviewApplied, getTradingWallet,
  setReviewWatching, getActiveChange, getActiveWatch,
} from "./db.mjs";
import { toSiteStrategy, replayRule, patchOf, sameData } from "./review.mjs";

export { patchOf };

const RULE_KEYS = ["long_entry", "long_exit", "short_entry", "short_exit", "entry", "exit"];
/** Risk settings that also live in this app, where its value overrides the site's. */
const APP_KEYS = ["leverage", "sl_pct", "tp_pct", "trail_pct"];
const RISK_LABEL = { leverage: "Leverage", sl_pct: "Stop-loss %", tp_pct: "Take-profit %", trail_pct: "Take-profit trail %" };

const same = sameData;
const DAY = 86_400_000;
const utcMs = text => Date.parse(String(text).replace(" ", "T") + "Z");

/**
 * How long a change is given before it is judged, and before another is offered.
 * Fixed when the change is made, so the goalposts cannot move afterwards.
 */
export const CONTRACT = { trades: 10, days: 30 };

/** Pure. Where a change stands against its contract. */
export function contractStatus(contract, { trades = 0, startedMs, now = Date.now() }) {
  const c = contract ?? CONTRACT;
  const days = Math.max(0, Math.floor((now - startedMs) / DAY));
  const due = trades >= c.trades || days >= c.days;
  return { ...c, trades_so_far: trades, days_so_far: days, due, open: !due };
}
const hasConds = r => Array.isArray(r?.conditions) && r.conditions.length > 0;
const nowText = () => new Date().toISOString().slice(0, 19).replace("T", " ");

// ── Pure helpers ─────────────────────────────────────────────────────────────

export const patchIsEmpty = p => !p || (!Object.keys(p.rules ?? {}).length && !Object.keys(p.risk ?? {}).length);

/** The site's strategy with a patch laid over it. */
export function applyPatch(site, patch) {
  const out = { ...site, risk: { ...(site.risk ?? {}) } };
  for (const [k, v] of Object.entries(patch.rules ?? {})) out[k] = v;
  for (const [k, v] of Object.entries(patch.risk ?? {})) out.risk[k] = v;
  return out;
}

const rulesOf = site => Object.fromEntries(RULE_KEYS.map(k => [k, site?.[k] ?? null]));
/** The four rule sets the engine trades on, as a review's snapshot stores them. */
const tradedRules = site => ({
  long_entry: site?.long_entry ?? site?.entry ?? null,
  long_exit: site?.long_exit ?? site?.exit ?? null,
  short_entry: site?.short_entry ?? null,
  short_exit: site?.short_exit ?? null,
});

// ── Talking to agentsignal.app as the owner ──────────────────────────────────

/**
 * Headers that identify this app to the site: the account's API key when one is
 * set, and a signed proof of the trading wallet when its key is held here (not
 * for a Vultisig vault). The signature is over a short dated message; it moves
 * no funds and authorises nothing but this request.
 */
export async function siteAuthHeaders() {
  const headers = {};
  const key = process.env.AGENT_API_KEY?.trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  try {
    if (process.env.VAULT_ACTIVE !== "true") {
      const pk = getTradingWallet()?.key || process.env.AGENT_PRIVATE_KEY;
      if (pk) {
        const { privateKeyToAccount } = await import("viem/accounts");
        const account = privateKeyToAccount(pk);
        const message = `AgentSignal API request|wallet:${account.address}|ts:${Date.now()}`;
        headers["X-Wallet-Address"] = account.address;
        headers["X-Wallet-Message"] = message;
        headers["X-Wallet-Signature"] = await account.signMessage({ message });
      }
    }
  } catch { /* the API key alone may be enough */ }
  return headers;
}

async function siteUrl() {
  return (await import("./execution.mjs")).getSignalUrl();
}

/** The strategy as the site has it now, with `owner: { kind, label, yours }`. */
export async function fetchOwned(strategyId, deps = {}) {
  if (deps.fetchOwned) return deps.fetchOwned(strategyId);
  const res = await fetch(`${await siteUrl()}/api/strategy/${encodeURIComponent(strategyId)}`, { headers: await siteAuthHeaders(), signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`agentsignal.app answered ${res.status} for this strategy`);
  return res.json();
}

async function putStrategy(strategyId, body, deps = {}) {
  if (deps.putStrategy) return deps.putStrategy(strategyId, body);
  const res = await fetch(`${await siteUrl()}/api/strategy/${encodeURIComponent(strategyId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...(await siteAuthHeaders()) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `agentsignal.app answered ${res.status}`);
  return data;
}

/** A PUT replaces the whole strategy, so everything not being changed is sent back as it was. */
function putBody(def, site) {
  const empty = { operator: "AND", conditions: [] };
  return {
    name: def.name,
    description: def.description ?? null,
    universe: site.universe,
    entry: site.entry ?? empty,
    exit: site.exit ?? empty,
    long_entry: site.long_entry ?? null,
    long_exit: site.long_exit ?? null,
    short_entry: site.short_entry ?? null,
    short_exit: site.short_exit ?? null,
    risk: site.risk ?? {},
    exchange: def.exchange ?? "hyperliquid",
    is_public: def.is_public ?? false,
  };
}

function setAppSettings(strategy, values) {
  const keys = Object.keys(values).filter(k => APP_KEYS.includes(k));
  if (!keys.length) return;
  const next = { ...strategy };
  for (const k of keys) next[k] = values[k];
  if (next.leverage == null) next.leverage = 1;
  upsertStrategy(next);
}

// ── Preview ──────────────────────────────────────────────────────────────────

function loadRow(reviewId, index) {
  const review = getReview(Number(reviewId));
  if (!review) throw new Error("Review not found");
  // "watch" = the change this review started watching, applied later from its own record
  const fromWatch = index === "watch";
  const row = fromWatch
    ? (review.watching && !review.watching.ended_at ? { ...review.watching, small_sample: false, trades: null } : null)
    : review.facts?.site?.variations?.rows?.[Number(index)];
  if (!row) throw new Error(fromWatch ? "This review is not watching a change" : "That variation is not part of this review");
  if (patchIsEmpty(row.patch)) throw new Error("That variation changes nothing that can be applied");
  const strategy = getStrategy(review.strategy_id);
  if (!strategy) throw new Error("Strategy not found");
  return { review, row, strategy, fromWatch };
}

/** Why a change may not be applied right now, or null. Shared by the preview and the apply. */
function refusal({ review, strategy, fromWatch, site, def }) {
  const active = getActiveChange(strategy.id);
  if (active) {
    const st = contractStatus(active.applied.contract, { startedMs: utcMs(active.applied.at) });
    // Trades are not counted here; time alone can end the wait, and a review reports the trade count.
    if (st.open && !active.applied.judged_at) {
      return `A change applied on ${active.applied.at} UTC is still on trial (${st.days_so_far} of ${st.days} days). Undo it first, or wait for it to be judged, before changing the rules again.`;
    }
  }
  if (!fromWatch && getLatestReview(strategy.id)?.id !== review.id) return "A newer review exists. Apply from the latest one.";
  if (review.applied && !review.applied.undone_at) return "A change from this review is already applied. Undo it first, or run a new review.";
  if (review.snapshot?.rules && !same(review.snapshot.rules, tradedRules(site))) {
    return fromWatch
      ? "The rules on agentsignal.app have changed since you started watching this, so the comparison no longer applies. Stop watching and run a new review."
      : "The rules on agentsignal.app have changed since this review. Run a new review first.";
  }
  if (!def.owner) return "agentsignal.app did not say which account owns this strategy, so this app cannot confirm it may change it. Try again later.";
  if (!def.owner.yours) return `This strategy belongs to ${def.owner.label}, which is not the account this app is connected to. Sign in to that account on agentsignal.app to change it, or put that account's API key in Settings.`;
  return null;
}

/** Is the sell rule true right now for the position that is open? null = cannot tell. */
async function sellRuleNow(strategy, exitRules, deps) {
  try {
    const engine = deps.engine ?? await import("./execution.mjs");
    const exchange = deps.exchange ?? await engine.getExchange(strategy);
    const asset = strategy.symbol.replace(/-USD$/, "").replace(/\/USD$/, "");
    const position = await exchange.getPosition(asset);
    const szi = parseFloat(position?.szi ?? "0");
    if (!szi) return { open: false };
    const side = szi > 0 ? "long" : "short";
    const entry = parseFloat(position.entryPx);
    const mid = await exchange.getMidPrice(asset);
    const move = entry && mid ? +((mid / entry - 1) * (side === "long" ? 1 : -1) * 100).toFixed(1) : null;
    const out = { open: true, side, move_pct: move, rule_true_now: null };
    if (side !== "long" || !hasConds(exitRules) || typeof exchange.getCandles !== "function") return out;
    const interval = exitRules.conditions.find(c => c.interval)?.interval ?? engine.minutesToInterval(strategy.interval_minutes ?? 60);
    const raw = await exchange.getCandles(asset, interval, 120);
    const candles = raw.map(k => ({ t: Number(k.t), h: parseFloat(k.h), l: parseFloat(k.l), c: parseFloat(k.c) }));
    if (!candles.length) return out;
    // Judge on the live price, as the app's own check does.
    if (mid) candles[candles.length - 1] = { ...candles.at(-1), c: mid, h: Math.max(candles.at(-1).h, mid), l: Math.min(candles.at(-1).l, mid) };
    const r = replayRule({ rules: exitRules, candles, fromMs: candles.at(-1).t, positions: [{ side, open_ms: 0, close_ms: null, entry_price: entry }], side });
    out.rule_true_now = r ? r.true_candles > 0 : null;
    return out;
  } catch {
    return { open: null };
  }
}

/**
 * Everything the owner should see before confirming. Changes nothing.
 * { label, changes, site: [...], app: [...], owner, can_apply, blocked?, position, effects: [...] }
 */
export async function previewApply(reviewId, index, deps = {}) {
  const { review, row, strategy, fromWatch } = loadRow(reviewId, index);
  const def = await fetchOwned(strategy.id, deps);
  const site = toSiteStrategy(def);
  const owner = def.owner ?? { kind: "none", label: "unknown", yours: false };
  const patch = row.patch;
  const blocked = refusal({ review, strategy, fromWatch, site, def });

  const siteChanges = [
    ...Object.keys(patch.rules ?? {}).map(k => ({ what: { long_entry: "Buy rule", long_exit: "Sell rule", short_entry: "Short entry rule", short_exit: "Short exit rule", entry: "Buy rule", exit: "Sell rule" }[k] })),
    ...Object.entries(patch.risk ?? {}).map(([k, v]) => ({ what: RISK_LABEL[k] ?? k, from: site.risk?.[k] ?? null, to: v })),
  ];
  const appChanges = Object.entries(patch.risk ?? {}).filter(([k]) => APP_KEYS.includes(k))
    .map(([k, v]) => ({ what: RISK_LABEL[k], from: strategy[k] ?? null, to: v }));

  const newExit = patch.rules?.long_exit ?? patch.rules?.exit ?? null;
  const position = await sellRuleNow(strategy, newExit ?? site.long_exit ?? site.exit, deps);
  const effects = [];
  if (position.open) {
    const where = `${position.move_pct >= 0 ? "+" : ""}${position.move_pct}%`;
    if (newExit) {
      if (position.rule_true_now === true) effects.push({ level: "problem", text: `A ${position.side} is open at ${where}. With this change the sell rule is true right now, so the app will close that position at its next check.` });
      else if (position.rule_true_now === false) effects.push({ level: "note", text: `A ${position.side} is open at ${where}. The new sell rule is not true right now, so nothing closes immediately. It is checked at every run from now on.` });
      else effects.push({ level: "caution", text: `A ${position.side} is open at ${where}. The new sell rule applies to it from the next check; this app could not work out whether it is true right now.` });
    }
    if (appChanges.length) effects.push({ level: "note", text: "The open position keeps the stop order already on the exchange, its leverage and its take-profit level. The new values apply from the next position." });
  } else if (position.open === false) {
    effects.push({ level: "note", text: "No position is open. The change applies from the next check." });
  } else {
    effects.push({ level: "caution", text: "The position could not be read from the exchange, so the effect on an open position is not shown." });
  }
  if (row.small_sample) effects.push({ level: "caution", text: `This variation is based on ${row.trades} simulated trades, which is weak evidence.` });
  effects.push({ level: "note", text: `This change will be judged after ${CONTRACT.trades} closed positions or ${CONTRACT.days} days, whichever comes first. Until then the review reports how it is doing and offers no other change. You can undo it at any time.` });
  effects.push({ level: "note", text: "The test behind this was a simulation on past prices. It does not predict what happens next." });

  return {
    review_id: review.id, index: fromWatch ? "watch" : Number(index), strategy: strategy.name,
    label: row.label, changes: row.changes,
    site: siteChanges, app: appChanges,
    owner, can_apply: !blocked, blocked, position, effects,
  };
}

// ── Apply and undo ───────────────────────────────────────────────────────────

/** Apply one variation. Throws with a readable message if it must not be applied. */
export async function applyVariation(reviewId, index, deps = {}) {
  const { review, row, strategy, fromWatch } = loadRow(reviewId, index);
  const def = await fetchOwned(strategy.id, deps);
  const site = toSiteStrategy(def);
  const no = refusal({ review, strategy, fromWatch, site, def });
  if (no) throw new Error(no);

  const patch = row.patch;
  const next = applyPatch(site, patch);
  const before = {
    site: { rules: rulesOf(site), risk: Object.fromEntries(Object.keys(patch.risk ?? {}).map(k => [k, site.risk?.[k] ?? null])) },
    app: Object.fromEntries(APP_KEYS.filter(k => k in (patch.risk ?? {})).map(k => [k, strategy[k] ?? null])),
  };

  await putStrategy(strategy.id, putBody(def, next), deps);            // the site first: if it refuses, nothing here has changed
  setAppSettings(strategy, patch.risk ?? {});

  const applied = {
    at: nowText(), index: fromWatch ? "watch" : Number(index), label: row.label, changes: row.changes,
    before,
    after: { site: { rules: rulesOf(next) } },
    contract: { ...CONTRACT },
    undone_at: null,
  };
  setReviewApplied(review.id, applied);
  // The rules have changed, so anything being watched was measured against rules that are gone.
  const watch = getActiveWatch(strategy.id);
  if (watch) setReviewWatching(watch.id, { ...watch.watching, ended_at: nowText(), ended_because: fromWatch && watch.id === review.id ? "applied" : "rules changed" });
  return applied;
}

/** Put back what applyVariation replaced. Refuses if the rules were changed again since. */
export async function undoApply(reviewId, deps = {}) {
  const review = getReview(Number(reviewId));
  if (!review) throw new Error("Review not found");
  const applied = review.applied;
  if (!applied || applied.undone_at) throw new Error("There is nothing to undo on this review");
  const strategy = getStrategy(review.strategy_id);
  if (!strategy) throw new Error("Strategy not found");

  const def = await fetchOwned(strategy.id, deps);
  const site = toSiteStrategy(def);
  if (!def.owner?.yours) throw new Error(`This strategy belongs to ${def.owner?.label ?? "another account"}, which is not the account this app is connected to.`);
  if (!same(rulesOf(site), applied.after.site.rules)) {
    throw new Error("The rules on agentsignal.app were changed again after this was applied, so it cannot be undone automatically. Edit them on agentsignal.app.");
  }

  const restored = { ...site, risk: { ...(site.risk ?? {}), ...applied.before.site.risk } };
  for (const [k, v] of Object.entries(applied.before.site.rules)) restored[k] = v;
  await putStrategy(strategy.id, putBody(def, restored), deps);
  setAppSettings(strategy, applied.before.app ?? {});

  const done = { ...applied, undone_at: nowText() };
  setReviewApplied(review.id, done);
  return done;
}


// ── Watching a change instead of applying it ─────────────────────────────────

/**
 * Start watching one variation: nothing changes, but from now on each review
 * simulates it next to the rules that are trading, on prices that did not exist
 * when it was chosen. That is the fair test a backtest cannot give.
 */
export function watchVariation(reviewId, index) {
  const { review, row, strategy } = loadRow(reviewId, index);
  if (getLatestReview(strategy.id)?.id !== review.id) throw new Error("A newer review exists. Watch from the latest one.");
  const current = getActiveWatch(strategy.id);
  if (current) throw new Error(`This strategy is already watching a change since ${current.watching.at} UTC. Stop watching that one first.`);
  const watching = { at: nowText(), index: Number(index), label: row.label, changes: row.changes, patch: row.patch, contract: { ...CONTRACT }, ended_at: null };
  setReviewWatching(review.id, watching);
  return watching;
}

export function stopWatching(reviewId) {
  const review = getReview(Number(reviewId));
  if (!review?.watching || review.watching.ended_at) throw new Error("This review is not watching a change");
  const done = { ...review.watching, ended_at: nowText(), ended_because: "stopped" };
  setReviewWatching(review.id, done);
  return done;
}

// ── How a change is doing (read by review.mjs) ───────────────────────────────

async function siteCompare(entries, fromDay, deps = {}) {
  if (deps.siteCompare) return deps.siteCompare(entries, fromDay);
  const res = await fetch(`${await siteUrl()}/api/scalper/check`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ compare: { from: fromDay, strategies: entries } }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.compare) throw new Error(data.error ?? `agentsignal.app answered ${res.status}`);
  return data.compare;
}
const day = text => String(text).slice(0, 10);
const rowOf = (cmp, id) => cmp?.rows?.find(r => r.id === id) ?? null;

/**
 * The applied change still in force, against its contract, with the fair
 * comparison: the rules that were replaced and the rules that replaced them,
 * simulated over the same days since the switch. Returns null when there is none.
 * `asTraded` is the strategy as it trades now (site rules with this app's settings).
 */
export async function changeFacts(strategy, asTraded, positions, now, deps = {}) {
  const review = getActiveChange(strategy.id);
  if (!review) return null;
  const a = review.applied;
  const startedMs = utcMs(a.at);
  const closed = (positions ?? []).filter(p => p.close_ms != null && p.close_ms >= startedMs && (p.open_ms == null || p.open_ms >= startedMs));
  const status = contractStatus(a.contract, { trades: closed.length, startedMs, now });
  // Enough trades can end the trial before its days are up. Record that, so the
  // apply check (which only knows the date) agrees with what the review reports.
  if (status.due && !a.judged_at) setReviewApplied(review.id, { ...a, judged_at: nowText() });
  const out = {
    review_id: review.id, applied_at: a.at, label: a.label, changes: a.changes,
    contract: status,
    real: { closed: closed.length, won: closed.filter(p => (p.pnl ?? 0) > 0).length, pnl_usd: Math.round(closed.reduce((s, p) => s + (p.pnl ?? 0), 0) * 100) / 100 },
    comparison: null,
  };
  if (asTraded) {
    // The rules as they were: what was replaced on the site, with this app's old settings over them.
    const before = { ...asTraded, risk: { ...(asTraded.risk ?? {}), ...(a.before?.site?.risk ?? {}) } };
    for (const [k, v] of Object.entries(a.before?.site?.rules ?? {})) { if (v) before[k] = v; else delete before[k]; }
    for (const [k, v] of Object.entries(a.before?.app ?? {})) if (v != null) before.risk[k] = v;
    try {
      const cmp = await siteCompare([{ id: "after", strategy: asTraded }, { id: "before", strategy: before }], day(a.at), deps);
      out.comparison = { from: cmp.from, to: cmp.to, after: rowOf(cmp, "after"), before: rowOf(cmp, "before") };
    } catch (e) { out.comparison_error = e.message; }
  }
  return out;
}

/**
 * The change being watched, simulated next to the rules that are trading, over
 * the days since the watch began. Returns null when nothing is being watched.
 */
export async function watchFacts(strategy, asTraded, tradedRulesNow, now, deps = {}) {
  const review = getActiveWatch(strategy.id);
  if (!review) return null;
  const w = review.watching;
  const startedMs = utcMs(w.at);
  const out = { review_id: review.id, since: w.at, label: w.label, changes: w.changes, comparison: null, void: false };
  if (review.snapshot?.rules && tradedRulesNow && !same(review.snapshot.rules, tradedRulesNow)) {
    out.void = true;                       // measured against rules that have since been changed
    out.contract = contractStatus(w.contract, { startedMs, now });
    return out;
  }
  let trades = 0;
  if (asTraded) {
    try {
      const cmp = await siteCompare([{ id: "current", strategy: asTraded }, { id: "watched", strategy: applyPatch(asTraded, w.patch) }], day(w.at), deps);
      out.comparison = { from: cmp.from, to: cmp.to, current: rowOf(cmp, "current"), watched: rowOf(cmp, "watched") };
      trades = Math.max(out.comparison.current?.trades ?? 0, out.comparison.watched?.trades ?? 0);
    } catch (e) { out.comparison_error = e.message; }
  }
  out.contract = contractStatus(w.contract, { trades, startedMs, now });
  return out;
}

export { tradedRules };
