/**
 * review.mjs — a strategy review: what actually happened, and why.
 *
 * Everything here is arithmetic on records. No AI is involved in producing the
 * numbers or the findings, so a review works on a machine without Claude Code
 * and reads the same every time. (analyst.mjs can add a plain-language summary
 * on top; it is handed these facts and cannot change them.)
 *
 * What a review looks at, for one strategy:
 *   - the exchange's own fills, not the app's trade log. A stop order that fires
 *     on the exchange is not in the app's log, and neither is anything that
 *     happened while the app was not running.
 *   - how often the app actually ran, and the gaps.
 *   - whether the exit rule was ever true while a position was open, and how
 *     close it came ("needs RSI 80; the highest it reached was 66").
 *   - where settings in this app differ from the strategy on agentsignal.app,
 *     and where the stop order on the exchange differs from the stop setting.
 *   - the site's rule check and variation test over a much longer history.
 *   - what changed since the previous review, and how trading went after it.
 *
 * A review reads. It never places, changes or cancels an order, and it never
 * changes a rule or a setting.
 */

import {
  getStrategy, getRunTimes, getTradesSince, insertReview, getReview, getLatestReview,
} from "./db.mjs";

const DAY = 86_400_000;
const DEFAULT_WINDOW_DAYS = 30;
/**
 * Raised whenever a review gains something a reader would miss on an older one
 * (a verdict, the trial of an applied change, …). The page compares a saved
 * review's number with this and says when it is worth running again.
 */
export const REVIEW_FORMAT = 4;
const INTERVAL_MS = {
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "8h": 28_800_000,
  "12h": 43_200_000, "1d": 86_400_000,
};

const num = v => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
const r1 = n => (n == null ? null : Math.round(n * 10) / 10);
const r2 = n => (n == null ? null : Math.round(n * 100) / 100);
const parse = v => { try { return typeof v === "string" ? JSON.parse(v) : (v ?? null); } catch { return null; } };
/** Same defaults as agentsignal.app: RSI 14, SMA and EMA 50. */
const periodOf = c => parseInt(c.period ?? (String(c.field ?? "").toLowerCase() === "rsi" ? 14 : 50));
const hasConds = r => Array.isArray(r?.conditions) && r.conditions.length > 0;
const utcMs = text => Date.parse(String(text).replace(" ", "T") + (String(text).endsWith("Z") ? "" : "Z"));
const isoMin = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const sqlTime = ms => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const assetOf = strategy => strategy.symbol.replace(/-USD$/, "").replace(/\/USD$/, "");

// ── Positions from the exchange's fills ──────────────────────────────────────

/**
 * Pure. Turn fills for one coin into positions: each opened (possibly added to)
 * and then closed, or still open. Fills must be oldest first.
 * A position that was already open before the first fill has `open_ms: null`
 * and, where it can be worked out from the closing fill, an entry price.
 */
export function positionsFromFills(fills, coin) {
  const out = [];
  let cur = null;
  const finish = (t) => {
    cur.close_ms = t;
    cur.exit_price = cur._exitNotional / cur._closedSize;
    // Opened or added to before the window: the realised P&L gives the entry back.
    if (cur.entry_price == null && cur._closedSize) {
      cur.entry_price = cur.exit_price - (cur.pnl / cur._closedSize) * (cur.side === "long" ? 1 : -1);
    }
    out.push(cur);
    cur = null;
  };
  for (const f of fills ?? []) {
    if (String(f.coin).toUpperCase() !== String(coin).toUpperCase()) continue;
    const sz = num(f.sz) ?? 0, px = num(f.px) ?? 0, t = Number(f.time);
    const dir = String(f.dir ?? "");
    const start = num(f.startPosition) ?? 0;
    const fee = num(f.fee) ?? 0;
    const closedPnl = num(f.closedPnl) ?? 0;
    const opening = /^Open (Long|Short)/.exec(dir);
    const closing = /^Close (Long|Short)/.exec(dir);

    if (opening) {
      const side = opening[1].toLowerCase();
      if (!cur) {
        // startPosition != 0 means this adds to a position opened before the window.
        const before = Math.abs(start);
        cur = {
          side, open_ms: before ? null : t, entry_price: before ? null : px,
          size: before + sz, adds: before ? 1 : 0, pnl: 0, fees: fee, liquidated: false,
          _cost: before ? null : px * sz, _closedSize: 0, _exitNotional: 0,
        };
      } else {
        cur.adds += 1;
        cur.size += sz;
        cur.fees += fee;
        if (cur._cost != null) { cur._cost += px * sz; cur.entry_price = cur._cost / cur.size; }
      }
    } else if (closing) {
      const side = closing[1].toLowerCase();
      if (!cur) {
        // Opened before the window. The fill's own P&L gives the entry price back.
        const size = Math.abs(start) || sz;
        const dirSign = side === "long" ? 1 : -1;
        cur = {
          side, open_ms: null, entry_price: sz ? px - (closedPnl / sz) * dirSign : null,
          size, adds: 0, pnl: 0, fees: 0, liquidated: false,
          _cost: null, _closedSize: 0, _exitNotional: 0,
        };
      }
      cur.pnl += closedPnl;
      cur.fees += fee;
      cur._closedSize += sz;
      cur._exitNotional += px * sz;
      if (f.liquidation) cur.liquidated = true;
      if (cur._closedSize >= cur.size - 1e-9) finish(t);
    }
  }
  if (cur) { cur.close_ms = null; cur.exit_price = null; out.push(cur); }
  return out.map(p => {
    const { _cost, _closedSize, _exitNotional, ...rest } = p;
    const sign = p.side === "long" ? 1 : -1;
    const move = p.entry_price && p.exit_price ? (p.exit_price / p.entry_price - 1) * sign * 100 : null;
    const r4 = n => (n == null ? null : Math.round(n * 1e4) / 1e4);
    return { ...rest, entry_price: r4(rest.entry_price), exit_price: r4(rest.exit_price), size: r4(rest.size), move_pct: r2(move), pnl: r2(p.pnl), fees: r2(p.fees) };
  });
}

/**
 * Pure. Say how each closed position ended, by matching it to the app's own
 * trade log. A close the app has no record of happened on the exchange itself:
 * a stop order firing, or someone closing it by hand there.
 *   rule      — the app closed it on an exit rule or signal
 *   trail     — the app's take-profit trail closed it
 *   manual    — closed from the app's own buttons
 *   liquidated
 *   exchange  — closed on the exchange with no app record
 */
export function labelEndings(positions, appTrades) {
  const closes = (appTrades ?? [])
    .filter(t => /^(CLOSED|TRAIL STOP|LIQUIDATED)/.test(String(t.action)))
    .map(t => ({ ms: utcMs(t.created_at), action: String(t.action) }));
  return positions.map(p => {
    if (p.close_ms == null) return { ...p, ended: "open" };
    if (p.liquidated) return { ...p, ended: "liquidated" };
    const hit = closes.find(c => Math.abs(c.ms - p.close_ms) <= 3 * 60_000);
    if (!hit) return { ...p, ended: "exchange" };
    if (hit.action.startsWith("TRAIL STOP")) return { ...p, ended: "trail" };
    if (hit.action.startsWith("LIQUIDATED")) return { ...p, ended: "liquidated" };
    if (hit.action.includes("[manual]")) return { ...p, ended: "manual" };
    return { ...p, ended: "rule" };
  });
}

// ── How much the app actually ran ────────────────────────────────────────────

/** Pure. `times` are run timestamps (ms), oldest first. */
export function uptimeFacts(times, intervalMinutes, fromMs, toMs) {
  const iv = Math.max(1, intervalMinutes) * 60_000;
  const inWindow = (times ?? []).filter(t => t >= fromMs && t <= toMs);
  if (!inWindow.length) return { runs: 0, expected_runs: Math.floor((toMs - fromMs) / iv), ran_pct: 0, first_run: null, gaps: [], longest_gap_hours: null };
  // Judge from the first recorded run: before it the strategy may not have existed here.
  const start = Math.max(fromMs, inWindow[0]);
  const expected = Math.max(1, Math.floor((toMs - start) / iv) + 1);
  const slots = new Set(inWindow.map(t => Math.floor(t / iv)));
  const threshold = Math.max(2.5 * iv, 90 * 60_000);
  const gaps = [];
  const edges = [...inWindow, toMs];
  for (let i = 1; i < edges.length; i++) {
    const d = edges[i] - edges[i - 1];
    if (d > threshold) gaps.push({ from: isoMin(edges[i - 1]), to: isoMin(edges[i]), hours: r1(d / 3_600_000), from_ms: edges[i - 1], to_ms: edges[i] });
  }
  gaps.sort((a, b) => b.hours - a.hours);
  return {
    runs: inWindow.length,
    expected_runs: expected,
    ran_pct: Math.min(100, r1((slots.size / expected) * 100)),
    first_run: isoMin(inWindow[0]),
    gaps: gaps.slice(0, 5),
    longest_gap_hours: gaps[0]?.hours ?? null,
    hours_missed: r1(gaps.reduce((s, g) => s + g.hours, 0)),
  };
}

// ── Replaying the rules over what really happened ────────────────────────────

function rsiOf(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= period; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
  let ag = g / period, al = l / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (period - 1) + Math.max(d, 0)) / period;
    al = (al * (period - 1) + Math.max(-d, 0)) / period;
  }
  return al === 0 ? 100 : 100 - 100 / (1 + ag / al);
}
const smaOf = (v, p) => (v.length < p ? null : v.slice(-p).reduce((a, b) => a + b, 0) / p);
function emaOf(v, p) {
  if (v.length < p) return null;
  const k = 2 / (p + 1);
  let e = v.slice(0, p).reduce((a, b) => a + b, 0) / p;
  for (let i = p; i < v.length; i++) e = v[i] * k + e * (1 - k);
  return e;
}

const OPS = {
  gte: (a, b) => a >= b, ">=": (a, b) => a >= b,
  lte: (a, b) => a <= b, "<=": (a, b) => a <= b,
  gt: (a, b) => a > b, ">": (a, b) => a > b,
  lt: (a, b) => a < b, "<": (a, b) => a < b,
};
const OP_TEXT = { gte: "≥", lte: "≤", gt: ">", lt: "<", ">=": "≥", "<=": "≤", ">": ">", "<": "<" };
const INDICATORS = new Set(["rsi", "sma", "ema"]);
const PRICE = new Set(["close", "price", "last", "mark"]);
const ENTRY_RELATIVE = new Set(["pct_above_entry", "pct_below_entry"]);

function conditionName(c) {
  const f = String(c.field ?? "close").toLowerCase();
  const iv = c.interval ? `, ${c.interval}` : "";
  if (f === "rsi") return `RSI(${periodOf(c)}${iv})`;
  if (f === "sma") return `SMA(${periodOf(c)}${iv})`;
  if (f === "ema") return `EMA(${periodOf(c)}${iv})`;
  if (f === "pct_above_entry") return "gain since entry";
  if (f === "pct_below_entry") return "loss since entry";
  if (PRICE.has(f)) return "price";
  return f;
}
export function conditionText(c) {
  const f = String(c.field ?? "").toLowerCase();
  const unit = ENTRY_RELATIVE.has(f) ? "%" : "";
  return `${conditionName(c)} ${OP_TEXT[c.op] ?? c.op} ${c.value}${unit}`;
}

/**
 * Pure. Evaluate one rule set on every candle in the window.
 * `candles`: [{ t, h, l, c }] oldest first, including warm-up before `fromMs`.
 * `positions`: only needed for an exit rule (gain/loss since entry).
 * Returns null when the rule uses something this replay cannot work out
 * (the site's check covers those).
 */
export function replayRule({ rules, candles, fromMs, positions = null, side = "long" }) {
  if (!hasConds(rules)) return null;
  const conds = rules.conditions;
  const fields = conds.map(c => String(c.field ?? "close").toLowerCase());
  if (!fields.every(f => INDICATORS.has(f) || PRICE.has(f) || ENTRY_RELATIVE.has(f))) return null;

  const closes = candles.map(k => k.c);
  // Closes handed to each indicator: enough for the longest period (SMA(200) needs 200).
  const span = Math.max(100, 3 * Math.max(0, ...conds.map(periodOf)));
  const stats = conds.map(c => ({ text: conditionText(c), true_candles: 0, candles: 0, min: null, max: null, entry_relative: ENTRY_RELATIVE.has(String(c.field).toLowerCase()) }));
  const perPosition = positions ? positions.map(() => ({ candles_held: 0, rule_true_candles: 0, best_gain_pct: null, worst_drop_pct: null })) : null;
  let total = 0, ruleTrue = 0;

  for (let i = 0; i < candles.length; i++) {
    const k = candles[i];
    if (k.t < fromMs) continue;
    const upto = closes.slice(Math.max(0, i - span + 1), i + 1);
    const closeMs = k.t + (candles[1] ? candles[1].t - candles[0].t : 0);
    // An exit rule only means something while a position on that side is open.
    const pi = positions ? positions.findIndex(p => p.side === side && (p.open_ms ?? -Infinity) <= closeMs && (p.close_ms == null || p.close_ms > k.t)) : -1;
    const pos = pi >= 0 ? positions[pi] : null;
    if (positions && !pos) continue;
    total++;

    const results = conds.map((c, ci) => {
      const f = String(c.field ?? "close").toLowerCase();
      const period = periodOf(c);
      const sign = side === "long" ? 1 : -1;
      let actual = null;
      if (f === "rsi") actual = rsiOf(upto, period);
      else if (f === "sma") actual = smaOf(upto, period);
      else if (f === "ema") actual = emaOf(upto, period);
      else if (PRICE.has(f)) actual = k.c;
      else if (ENTRY_RELATIVE.has(f)) {
        if (!pos?.entry_price) return false;
        const gain = (k.c / pos.entry_price - 1) * sign * 100;
        actual = f === "pct_above_entry" ? gain : -gain;
      }
      if (actual == null) return false;
      const s = stats[ci];
      s.candles++;
      s.min = s.min == null ? actual : Math.min(s.min, actual);
      s.max = s.max == null ? actual : Math.max(s.max, actual);
      const ok = (OPS[c.op] ?? (() => false))(actual, Number(c.value));
      if (ok) s.true_candles++;
      return ok;
    });
    const all = rules.operator === "AND" ? results.every(Boolean) : results.some(Boolean);
    if (all) ruleTrue++;

    if (pos && perPosition) {
      const pp = perPosition[pi];
      pp.candles_held++;
      if (all) pp.rule_true_candles++;
      if (pos.entry_price) {
        const sign = side === "long" ? 1 : -1;
        const best = ((side === "long" ? k.h : k.l) / pos.entry_price - 1) * sign * 100;
        const worst = ((side === "long" ? k.l : k.h) / pos.entry_price - 1) * sign * 100;
        pp.best_gain_pct = pp.best_gain_pct == null ? best : Math.max(pp.best_gain_pct, best);
        pp.worst_drop_pct = pp.worst_drop_pct == null ? worst : Math.min(pp.worst_drop_pct, worst);
      }
    }
  }

  return {
    operator: rules.operator,
    candles: total,
    true_candles: ruleTrue,
    true_pct: total ? r1((ruleTrue / total) * 100) : null,
    conditions: stats.map(s => ({
      text: s.text, entry_relative: s.entry_relative,
      true_pct: s.candles ? r1((s.true_candles / s.candles) * 100) : null,
      lowest: r2(s.min), highest: r2(s.max),
    })),
    per_position: perPosition?.map(p => ({ ...p, best_gain_pct: r1(p.best_gain_pct), worst_drop_pct: r1(p.worst_drop_pct) })) ?? null,
  };
}

/**
 * Pure. What each condition of a rule read on the last candle that had closed
 * when a position opened: the values the rule was looking at when it bought.
 * A condition this cannot work out has `value: null`. Returns null when there
 * is no candle before `atMs`.
 */
export function readingsAt({ rules, candles, atMs }) {
  if (!hasConds(rules) || atMs == null || !candles?.length) return null;
  const step = candles[1] ? candles[1].t - candles[0].t : 0;
  let i = -1;
  for (let j = 0; j < candles.length; j++) { if (candles[j].t + step <= atMs) i = j; else break; }
  if (i < 0) return null;
  const span = Math.max(100, 3 * Math.max(0, ...rules.conditions.map(periodOf)));
  const upto = candles.slice(Math.max(0, i - span + 1), i + 1).map(k => k.c);
  const conditions = rules.conditions
    .filter(c => !ENTRY_RELATIVE.has(String(c.field ?? "").toLowerCase()))
    .map(c => {
      const f = String(c.field ?? "close").toLowerCase();
      const period = periodOf(c);
      let actual = null;
      if (f === "rsi") actual = rsiOf(upto, period);
      else if (f === "sma") actual = smaOf(upto, period);
      else if (f === "ema") actual = emaOf(upto, period);
      else if (PRICE.has(f)) actual = candles[i].c;
      const met = actual == null ? null : (OPS[c.op] ?? (() => false))(actual, Number(c.value));
      return { name: conditionName(c), text: conditionText(c), value: r2(actual), met };
    });
  return { candle: isoMin(candles[i].t), conditions };
}

// ── Settings that disagree ───────────────────────────────────────────────────

/** Pure. Where this app's settings differ from the strategy on the site, and
 *  where the stop order resting on the exchange differs from the stop setting. */
export function settingsMismatches({ strategy, siteRisk = {}, position = null, stops = [] }) {
  const out = [];
  const pairs = [
    ["take_profit", "Take-profit", strategy.tp_pct, siteRisk.tp_pct, "%"],
    ["trail", "Take-profit trail", strategy.trail_pct, siteRisk.trail_pct, "%"],
    ["stop_loss", "Stop-loss", strategy.sl_pct, siteRisk.sl_pct ?? siteRisk.stop_loss_pct, "%"],
    ["leverage", "Leverage", strategy.leverage, siteRisk.leverage, "x"],
  ];
  for (const [code, label, here, site, unit] of pairs) {
    const a = num(here), b = num(site);
    if (a == null || b == null || a === b) continue;
    out.push({ code, label, app: a, site: b, unit,
      message: `${label} is ${a}${unit} in this app and ${b}${unit} on agentsignal.app. The app's value is the one used; backtests on the site use the site's value.` });
  }

  const szi = num(position?.szi) ?? 0;
  const entry = num(position?.entryPx);
  if (szi !== 0 && entry) {
    const wanted = num(strategy.sl_pct_adaptive) ?? num(strategy.sl_pct) ?? num(siteRisk.sl_pct);
    if (!stops.length) {
      out.push({ code: "no_stop_order", label: "Stop order", app: wanted, site: null, unit: "%",
        message: `A position is open and there is no stop order resting on the exchange${wanted != null ? ` (the stop setting is ${wanted}%)` : ""}.` });
    } else if (wanted != null) {
      const s = stops[0];
      const dist = Math.abs(s.triggerPrice / entry - 1) * 100;
      if (Math.abs(dist - wanted) > 0.5) {
        out.push({ code: "stop_order_differs", label: "Stop order", app: wanted, site: null, unit: "%", order_pct: r1(dist),
          message: `The stop order on the exchange is ${r1(dist)}% from the entry price ($${s.triggerPrice}). The stop setting is ${wanted}%. The order on the exchange is the one that acts.` });
      }
    }
  }
  return out;
}

// ── The site's long-history check ────────────────────────────────────────────

/** The strategy as the site's rule check wants it. */
export function toSiteStrategy(def) {
  if (!def) return null;
  const s = { name: def.name ?? "Strategy", universe: parse(def.universe) ?? def.universe, exchange: def.exchange ?? undefined, risk: parse(def.risk) ?? {} };
  for (const k of ["entry", "exit", "long_entry", "long_exit", "short_entry", "short_exit"]) {
    const v = parse(def[k]);
    if (v) s[k] = v;
  }
  return s;
}

// The account's API key, so an alpha plan gets its own hourly allowance on the site. Sent to the site only.
export const siteHeaders = () => {
  const key = process.env.AGENT_API_KEY?.trim();
  return { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
};

async function fetchSiteCheck(siteStrategy, baseUrl) {
  const res = await fetch(`${baseUrl}/api/scalper/check`, {
    method: "POST",
    headers: siteHeaders(),
    body: JSON.stringify({ strategy: siteStrategy, variations: true }),
    signal: AbortSignal.timeout(75_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `agentsignal.app answered ${res.status}`);
  return data;
}

/** Keep what a reader needs; drop each variation's full strategy object. */
function trimSite(data) {
  if (!data?.check) return null;
  const v = data.variations;
  const row = x => ({ id: x.id, label: x.label, changes: x.changes, trades: x.trades, win_rate: x.win_rate, total_trades_pct: x.total_trades_pct,
    max_drawdown_pct: x.max_drawdown_pct, stops: x.stops, period_returns_pct: x.period_returns_pct, beat_current_in: x.beat_current_in, small_sample: x.small_sample,
    // Leverage taken out, so rows with different leverage compare (newer site versions)
    leverage: x.leverage, price_total_pct: x.price_total_pct, price_drawdown_pct: x.price_drawdown_pct, price_period_pct: x.price_period_pct,
    held_up: x.held_up, weak: x.weak });
  return {
    from: data.check.from, to: data.check.to, interval: data.check.interval,
    rules: data.check.rules, outcomes: data.check.outcomes, warnings: data.check.warnings,
    variations: v ? { periods: v.periods, current: row(v.current), rows: v.variations.map(row), caveats: v.caveats, verdict: v.verdict ?? null } : null,
    variations_error: data.variations_error ?? null,
  };
}

// ── What a variation changes ─────────────────────────────────────────────────

const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])]))
  : v ?? null);
/** Equal as data, whatever order the keys come in (the site's database reorders them). */
export const sameData = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

const RULE_KEYS = ["long_entry", "long_exit", "short_entry", "short_exit", "entry", "exit"];

/** Pure. What `changed` differs from `base` in: whole rule sets, and single risk settings. */
export function patchOf(base, changed) {
  const patch = { rules: {}, risk: {} };
  for (const k of RULE_KEYS) if (changed?.[k] && !sameData(base?.[k], changed[k])) patch.rules[k] = changed[k];
  const a = base?.risk ?? {}, b = changed?.risk ?? {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!sameData(a[k], b[k])) patch.risk[k] = b[k] ?? null;
  return patch;
}

// ── Since the last review ────────────────────────────────────────────────────

/** Pure. What a later review compares against. */
export function snapshotOf(strategy, siteStrategy) {
  return {
    rules: siteStrategy ? {
      long_entry: siteStrategy.long_entry ?? siteStrategy.entry ?? null,
      long_exit: siteStrategy.long_exit ?? siteStrategy.exit ?? null,
      short_entry: siteStrategy.short_entry ?? null,
      short_exit: siteStrategy.short_exit ?? null,
    } : null,
    site_risk: siteStrategy ? {
      leverage: siteStrategy.risk?.leverage ?? null, sl_pct: siteStrategy.risk?.sl_pct ?? null,
      tp_pct: siteStrategy.risk?.tp_pct ?? null, trail_pct: siteStrategy.risk?.trail_pct ?? null,
    } : null,
    app: {
      leverage: strategy.leverage ?? null, position_size_usd: strategy.position_size_usd ?? null,
      sl_pct: strategy.sl_pct ?? null, tp_pct: strategy.tp_pct ?? null, trail_pct: strategy.trail_pct ?? null,
      interval_minutes: strategy.interval_minutes ?? null,
    },
  };
}

const ruleText = rs => (hasConds(rs) ? rs.conditions.map(conditionText).join(rs.operator === "AND" ? " and " : " or ") : "none");

/** Pure. What differs between two snapshots, in words. */
export function describeChanges(before, after) {
  const out = [];
  if (!before || !after) return out;
  const names = { long_entry: "Buy rule", long_exit: "Sell rule", short_entry: "Short entry rule", short_exit: "Short exit rule" };
  if (before.rules && after.rules) {
    for (const k of Object.keys(names)) {
      const a = ruleText(before.rules[k]), b = ruleText(after.rules[k]);
      if (a !== b) out.push(`${names[k]}: was "${a}", now "${b}".`);
    }
  }
  const labels = { leverage: "leverage", sl_pct: "stop-loss %", tp_pct: "take-profit %", trail_pct: "trail %", position_size_usd: "position size (USD)", interval_minutes: "check interval (minutes)" };
  for (const [where, title] of [["app", "In this app"], ["site_risk", "On agentsignal.app"]]) {
    const a = before[where], b = after[where];
    if (!a || !b) continue;
    for (const k of Object.keys(labels)) {
      if (!(k in a) && !(k in b)) continue;
      if ((a[k] ?? null) !== (b[k] ?? null)) out.push(`${title}: ${labels[k]} was ${a[k] ?? "not set"}, now ${b[k] ?? "not set"}.`);
    }
  }
  return out;
}

const tally = list => ({
  closed: list.length,
  won: list.filter(p => (p.pnl ?? 0) > 0).length,
  pnl_usd: r2(list.reduce((s, p) => s + (p.pnl ?? 0), 0)),
});

// ── Findings ─────────────────────────────────────────────────────────────────

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Pure. Turn the facts into sentences a person can act on.
 * level: problem | caution | note | good
 */
export function buildFindings(facts) {
  const f = [];
  const add = (level, code, message) => f.push({ level, code, message });
  const days = facts.window_days;
  const closed = facts.positions.filter(p => p.ended !== "open");
  const span = `the last ${days} days`;

  // 1. Exits: did the rule ever get a chance?
  const ex = facts.exit_rule;
  if (ex && ex.candles > 0) {
    if (ex.true_candles === 0) {
      const blocker = ex.conditions.filter(c => c.true_pct !== null).sort((a, b) => a.true_pct - b.true_pct)[0];
      const need = blocker ? ` "${blocker.text}" was the part that never happened: over that time it ranged from ${blocker.lowest} to ${blocker.highest}.` : "";
      add("problem", "exit_never_true", `Your sell rule was never true while a position was open in ${span}.${need}`);
    } else if (ex.true_pct < 3) {
      add("caution", "exit_rarely_true", `Your sell rule was true on ${ex.true_pct}% of the checks made while a position was open.`);
    }
    if (ex.operator === "AND" && ex.conditions.length > 1 && ex.true_pct < 3) {
      add("note", "exit_needs_all", `The sell rule needs all ${ex.conditions.length} of its conditions at once. With "any one" instead, each condition could close the position alone.`);
    }
  } else if (facts.exit_rule_unchecked) {
    add("note", "exit_unchecked", `The sell rule uses something this app cannot replay locally (${facts.exit_rule_unchecked}). The longer check from agentsignal.app below covers it.`);
  }

  // 2. Entries
  const en = facts.entry_rule;
  if (en && en.true_pct != null && en.true_pct >= 40) {
    add("caution", "entry_too_often", `Your buy rule was true on ${en.true_pct}% of candles in ${span}. It buys again almost as soon as a position closes, including right after a stop-loss.`);
  }

  // 3. How positions ended
  if (closed.length) {
    const by = k => closed.filter(p => p.ended === k).length;
    const onExchange = by("exchange"), liq = by("liquidated"), rule = by("rule"), trail = by("trail"), manual = by("manual");
    const parts = [];
    if (rule) parts.push(`${rule} by the app on a rule or signal`);
    if (trail) parts.push(`${trail} by the take-profit trail`);
    if (onExchange) parts.push(`${onExchange} on the exchange itself (a stop order, or closed by hand there)`);
    if (manual) parts.push(`${manual} from the app's buttons`);
    if (liq) parts.push(`${liq} liquidated`);
    const t = tally(closed);
    add(t.pnl_usd < 0 ? "caution" : "note", "how_positions_ended",
      `${plural(closed.length, "position")} closed in ${span}: ${parts.join(", ")}. ${t.won} made money. Result: ${t.pnl_usd >= 0 ? "+" : "−"}$${Math.abs(t.pnl_usd).toFixed(2)} before fees.`);

    const losingStops = closed.filter(p => p.ended === "exchange" && (p.pnl ?? 0) < 0);
    if (losingStops.length >= 3 && losingStops.length / closed.length >= 0.6) {
      add("problem", "stops_dominate", `${losingStops.length} of ${closed.length} positions ended at a loss on the exchange, which is what a stop-loss does.`);
    }
    // Longest run of losing closes
    let run = 0, worst = 0;
    for (const p of closed) { if ((p.pnl ?? 0) < 0) { run++; worst = Math.max(worst, run); } else run = 0; }
    if (worst >= 3) add("caution", "losing_streak", `The longest run was ${worst} losing positions in a row.`);
    if (liq) add("problem", "liquidated", `${plural(liq, "position")} ${liq === 1 ? "was" : "were"} liquidated.`);

    if (facts.unlogged_closes > 0) {
      add("note", "unlogged_closes", `${plural(facts.unlogged_closes, "close")} on the exchange ${facts.unlogged_closes === 1 ? "is" : "are"} not in this app's trade history. The History page under-counts for this strategy.`);
    }
  } else if (!facts.positions.length && !facts.fills_error) {
    add("note", "no_positions", `No position was opened in ${span}.`);
  }

  // 4. The open position
  const open = facts.positions.find(p => p.ended === "open");
  if (open && facts.position?.open) {
    const p = facts.position;
    const best = open.replay?.best_gain_pct;
    add("note", "open_position",
      `A ${p.side} is open: ${p.move_from_entry_pct >= 0 ? "+" : ""}${p.move_from_entry_pct}% from entry` +
      (p.unrealized_pnl_usd != null ? ` (${p.unrealized_pnl_usd >= 0 ? "+" : "−"}$${Math.abs(p.unrealized_pnl_usd).toFixed(2)})` : "") +
      (best != null ? `. The best it has been is +${best}%` : "") +
      (facts.take_profit_pct != null ? `. Take-profit is set at +${facts.take_profit_pct}%` : "") + ".");
    if (best != null && facts.take_profit_pct != null && best < facts.take_profit_pct && best >= facts.take_profit_pct - 1) {
      add("caution", "tp_near_miss", `The open position reached +${best}% and the take-profit needs +${facts.take_profit_pct}%. It missed by ${r1(facts.take_profit_pct - best)} points.`);
    }
  }

  // 5. Was the app running?
  const up = facts.uptime;
  if (up && up.runs > 0) {
    if (up.ran_pct < 90 || (up.longest_gap_hours ?? 0) >= 6) {
      const g = up.gaps[0];
      add(up.ran_pct < 70 ? "caution" : "note", "uptime",
        `The app ran ${up.ran_pct}% of its scheduled checks since ${up.first_run} UTC.` +
        (g ? ` The longest gap was ${g.hours} hours (${g.from} to ${g.to} UTC).` : "") +
        ` While it is not running, sell rules and the take-profit trail are not checked. A stop order on the exchange still works.`);
    } else {
      add("good", "uptime_ok", `The app ran ${up.ran_pct}% of its scheduled checks. Missed runs are not the cause of anything above.`);
    }
    if (facts.exit_true_during_gaps === 0 && up.gaps.length && ex) {
      add("note", "gaps_cost_nothing", `The sell rule was not true during any of the gaps, so no sell was missed because the app was off.`);
    } else if (facts.exit_true_during_gaps > 0) {
      add("problem", "missed_exit", `The sell rule was true on ${plural(facts.exit_true_during_gaps, "candle")} while the app was not running. Those sells were missed.`);
    }
  } else if (up) {
    add("caution", "never_ran", `There is no record of this strategy running in ${span}.`);
  }

  // 6. Settings that disagree — the stop order first, the rest as one finding
  const mm = facts.mismatches ?? [];
  for (const m of mm.filter(x => x.code === "no_stop_order" || x.code === "stop_order_differs")) {
    add(m.code === "no_stop_order" ? "problem" : "caution", `mismatch_${m.code}`, m.message);
  }
  const settingDiffs = mm.filter(x => x.code !== "no_stop_order" && x.code !== "stop_order_differs");
  if (settingDiffs.length) {
    f.push({
      level: "caution", code: "settings_differ",
      message: `${plural(settingDiffs.length, "setting")} in this app ${settingDiffs.length === 1 ? "differs" : "differ"} from the strategy on agentsignal.app. The app's values are the ones used; backtests on the site use the site's.`,
      details: settingDiffs.map(m => `${m.label}: ${m.app}${m.unit} here, ${m.site}${m.unit} on the site`),
    });
  }

  // 7. The longer history from the site, as one finding. Warnings that only
  //    repeat what the recent record already showed are left out.
  const site = facts.site;
  if (site) {
    const months = Math.max(1, Math.round((Date.parse(site.to) - Date.parse(site.from)) / (30 * DAY)));
    const have = new Set(f.map(x => x.code));
    const repeats = w =>
      (/long_exit_(never|rarely)_true|long_exit_and/.test(w.code) && (have.has("exit_never_true") || have.has("exit_rarely_true"))) ||
      (w.code === "long_entry_too_often" && have.has("entry_too_often"));
    const longer = (site.warnings ?? []).filter(w => (w.level === "problem" || w.level === "caution") && !repeats(w));
    if (longer.length) {
      f.push({
        level: longer.some(w => w.level === "problem") ? "problem" : "caution", code: "longer_history",
        message: `The same rules over ${months} months of price history (simulated, not your trades):`,
        details: longer.map(w => w.message),
      });
    }
    const v = site.variations;
    if (v?.verdict) {
      // The site's own reading of the table, by fixed rules (at most one row named).
      const best = v.rows.find(r => r.id && r.id === v.verdict.best_id);
      const level = { one_held_up: "note", all_lost: "problem", nothing_better: "good", no_clear: "note", no_variations: "note" }[v.verdict.kind] ?? "note";
      f.push({
        level, code: `verdict_${v.verdict.kind}`,
        message: `Tested on ${months} months of past prices (simulated): ${v.verdict.text}`,
        ...(best ? { details: best.changes } : {}),
      });
    } else if (v) {
      const all3 = v.rows.filter(r => r.beat_current_in === 3);
      if (!v.rows.length) {
        add("note", "no_variations", "No standard variation applies to these rules.");
      } else if (!all3.length) {
        add("note", "no_clear_improvement", `${plural(v.rows.length, "variation")} of your rules ${v.rows.length === 1 ? "was" : "were"} tested on ${months} months of prices. None did better than your current rules in all three periods. There is no clear improvement to make from these.`);
      } else {
        const best = all3.slice().sort((a, b) => (a.small_sample ? 1 : 0) - (b.small_sample ? 1 : 0) || b.total_trades_pct - a.total_trades_pct)[0];
        add("note", "variation_held_up",
          `${plural(all3.length, "variation")} did better than your current rules in all three periods tested. For example: ${best.changes.join("; ")}.` +
          (best.small_sample ? ` That one is based on only ${plural(best.trades, "trade")}, which is weak evidence.` : "") +
          ` Past results do not predict future ones.`);
      }
    }
  } else if (facts.site_error) {
    add("note", "site_unavailable", `The longer history check from agentsignal.app did not run (${facts.site_error}). Everything above comes from this app's own records.`);
  }

  // 8. A change on trial, and a change being watched
  const sim = r => (r ? `${plural(r.trades, "trade")} for ${r.price_total_pct > 0 ? "+" : ""}${r.price_total_pct}%` : "no result");
  const ch = facts.change;
  if (ch) {
    const c = ch.contract;
    const real = `In your account since then: ${plural(ch.real.closed, "position")} closed${ch.real.closed ? `, ${ch.real.won} won, ${ch.real.pnl_usd >= 0 ? "+" : "−"}$${Math.abs(ch.real.pnl_usd).toFixed(2)}` : ""}.`;
    const cmp = ch.comparison;
    const simulated = cmp
      ? ` On the same prices (simulated, leverage taken out): the new rules made ${sim(cmp.after)}; the rules they replaced would have made ${sim(cmp.before)}.`
      : "";
    if (c.open) {
      f.push({ level: "note", code: "change_on_trial",
        message: `A change you applied on ${ch.applied_at} UTC is on trial. It is judged after ${plural(c.trades, "closed position")} or ${c.days} days, whichever comes first; so far ${c.trades_so_far} closed and ${plural(c.days_so_far, "day")}. ${real}${simulated} No other change is offered until then.`,
        details: ch.changes });
    } else {
      const better = cmp?.after && cmp?.before ? cmp.after.price_total_pct > cmp.before.price_total_pct : null;
      const few = (cmp?.after?.trades ?? 0) < 5 ? " That is still very few trades to judge by." : "";
      f.push({ level: better === false ? "caution" : "note", code: "change_judged",
        message: `The change you applied on ${ch.applied_at} UTC has had its trial (${c.trades_so_far} closed positions, ${plural(c.days_so_far, "day")}). ${real}${simulated}` +
          (better === true ? ` Over this stretch the new rules did better.${few}` : better === false ? ` Over this stretch the rules you replaced would have done better.${few}` : "") +
          ` You can keep it, or undo it from the review where you applied it.`,
        details: ch.changes });
    }
  }
  const wt = facts.watch;
  if (wt) {
    const c = wt.contract;
    const cmp = wt.comparison;
    if (wt.void) {
      f.push({ level: "caution", code: "watch_void",
        message: `You started watching a change on ${wt.since} UTC, but the rules have been changed since, so the comparison no longer means anything. Stop watching it on that review.`, details: wt.changes });
    } else {
      const simulated = cmp
        ? `On prices since then (simulated, leverage taken out): the watched change made ${sim(cmp.watched)}; your current rules made ${sim(cmp.current)}.`
        : "The comparison could not be run this time.";
      if (c.open) {
        f.push({ level: "note", code: "watching",
          message: `You have been watching a change since ${wt.since} UTC without applying it. ${simulated} It is judged after ${plural(c.trades, "simulated trade")} or ${c.days} days; so far ${c.trades_so_far} and ${plural(c.days_so_far, "day")}.`,
          details: wt.changes });
      } else {
        const better = cmp?.watched && cmp?.current ? cmp.watched.price_total_pct > cmp.current.price_total_pct : null;
        f.push({ level: "note", code: "watch_judged",
          message: `The change you have been watching since ${wt.since} UTC has had its trial (${plural(c.days_so_far, "day")}). ${simulated}` +
            (better === true ? " On prices it had never seen, the watched change did better. That is stronger evidence than the original test." : better === false ? " On prices it had never seen, your current rules did better." : "") +
            " You can apply it or stop watching it from the review where you started.",
          details: wt.changes });
      }
    }
  }

  // 9. Since the last review
  const since = facts.since_last_review;
  if (since) {
    if (since.changes.length) {
      add("note", "changes_since", `Since the last review (${since.previous_at} UTC): ${since.changes.join(" ")}`);
      if (since.after.closed >= 1 || since.before.closed >= 1) {
        add("note", "after_change", `Before that review, over the same length of time: ${plural(since.before.closed, "position")} closed, ${since.before.won} won, $${since.before.pnl_usd}. Since: ${plural(since.after.closed, "position")} closed, ${since.after.won} won, $${since.after.pnl_usd}.` +
          (since.after.closed < 10 ? ` ${plural(since.after.closed, "position")} is too few to say the change worked or not.` : ""));
      }
    } else {
      add("note", "no_changes_since", `Nothing in the rules or settings has changed since the last review (${since.previous_at} UTC).`);
    }
  }

  if (facts.fills_error) add("caution", "fills_unavailable", `The exchange's trade records could not be read (${facts.fills_error}), so positions and results are missing from this review.`);
  return f;
}

// ── Putting a review together ────────────────────────────────────────────────

/**
 * Gather the facts for one strategy. Reads the exchange and the site; changes
 * nothing. Every part is optional: a failed lookup is recorded and left out.
 * `deps` (tests): { exchange, def, siteCheck, now, engine }.
 */
export async function gatherFacts(strategy, { windowDays = DEFAULT_WINDOW_DAYS, previous = null, deps = {} } = {}) {
  const now = deps.now ?? Date.now();
  const fromMs = now - windowDays * DAY;
  const asset = assetOf(strategy);
  const engine = deps.engine ?? await import("./execution.mjs");
  const facts = {
    strategy: { id: strategy.id, name: strategy.name, symbol: strategy.symbol, exchange: strategy.exchange, type: strategy.risk_mode ?? "standard",
      leverage: strategy.leverage, position_size_usd: strategy.position_size_usd, check_interval_minutes: strategy.interval_minutes },
    format: REVIEW_FORMAT,
    window_days: windowDays, from: isoMin(fromMs), to: isoMin(now),
    positions: [], unlogged_closes: 0,
  };

  // Rules, from the site (free)
  let def = null;
  try { def = deps.def !== undefined ? deps.def : await engine.fetchStrategyDef(strategy.id); } catch {}
  const site = toSiteStrategy(def);
  const siteRisk = site?.risk ?? {};
  const longExit = site ? (hasConds(site.long_exit) ? site.long_exit : site.exit) : null;
  const longEntry = site ? (hasConds(site.long_entry) ? site.long_entry : site.entry) : null;
  if (!def) facts.rules_error = "the strategy's rules could not be loaded from agentsignal.app";

  // Which agentsignal.app account the strategy belongs to, and whether this app
  // is connected to that account (asked with the app's own credentials).
  if (deps.owner !== undefined) facts.owner = deps.owner;
  else if (deps.def === undefined) {
    try { facts.owner = (await (await import("./review-apply.mjs")).fetchOwned(strategy.id)).owner ?? null; }
    catch { facts.owner = null; }
  }
  facts.rules = site ? { buy: ruleText(longEntry), sell: ruleText(longExit), short_entry: ruleText(site.short_entry), short_exit: ruleText(site.short_exit) } : null;
  facts.take_profit_pct = num(strategy.tp_pct) ?? num(siteRisk.tp_pct);
  facts.stop_loss_pct = num(strategy.sl_pct_adaptive) ?? num(strategy.sl_pct) ?? num(siteRisk.sl_pct);

  // Exchange: position, stop orders, fills, candles
  let exchange = null, position = null, stops = [], candles = [];
  try { exchange = deps.exchange ?? await engine.getExchange(strategy); } catch (e) { facts.exchange_error = e.message; }

  if (exchange) {
    try {
      const [pos, mid] = await Promise.all([exchange.getPosition(asset), exchange.getMidPrice(asset)]);
      position = pos;
      if (typeof exchange.getStopOrders === "function") { try { stops = await exchange.getStopOrders(asset); } catch {} }
      const { positionFacts } = await import("./analyst.mjs");
      facts.position = positionFacts({ position, mid, stops });
    } catch (e) { facts.position_error = e.message; }

    if (typeof exchange.getFills === "function") {
      try {
        const fills = await exchange.getFills(fromMs);
        const appTrades = getTradesSince(strategy.id, sqlTime(fromMs - DAY));
        facts.positions = labelEndings(positionsFromFills(fills, asset), appTrades);
        facts.unlogged_closes = facts.positions.filter(p => p.ended === "exchange").length;
      } catch (e) { facts.fills_error = e.message; }
    } else {
      facts.fills_error = `${exchange.name ?? strategy.exchange} trade records are not read by reviews yet`;
    }

    // Candles on the rule's own interval, with warm-up for the indicators
    const interval = [...(longExit?.conditions ?? []), ...(longEntry?.conditions ?? [])].find(c => c.interval)?.interval
      ?? engine.minutesToInterval(strategy.interval_minutes ?? 60);
    const ivMs = INTERVAL_MS[interval];
    if (ivMs && typeof exchange.getCandles === "function") {
      try {
        const count = Math.min(4900, Math.ceil((windowDays * DAY) / ivMs) + 120);
        const raw = await exchange.getCandles(asset, interval, count);
        candles = raw.map(k => ({ t: Number(k.t), h: parseFloat(k.h), l: parseFloat(k.l), c: parseFloat(k.c) }));
        facts.rule_interval = interval;
      } catch (e) { facts.candles_error = e.message; }
    }
  }

  // Replay the rules over what really happened
  if (candles.length) {
    const longs = facts.positions.filter(p => p.side === "long");
    const exit = replayRule({ rules: longExit, candles, fromMs, positions: longs, side: "long" });
    if (exit) {
      facts.exit_rule = { ...exit, per_position: undefined };
      longs.forEach((p, i) => { p.replay = exit.per_position[i]; });
    } else if (hasConds(longExit)) {
      facts.exit_rule_unchecked = longExit.conditions.map(conditionName).join(", ");
    }
    const entry = replayRule({ rules: longEntry, candles, fromMs });
    if (entry) facts.entry_rule = entry;
  }

  // What each position was opened on: the entry rule's readings and the funding
  // rate at that moment. Kept per position by the journal (journal.mjs).
  const shortEntry = site && hasConds(site.short_entry) ? site.short_entry : null;
  let funding = [];
  if (exchange && typeof exchange.getFundingHistory === "function" && facts.positions.some(p => p.open_ms)) {
    try { funding = await exchange.getFundingHistory(asset, fromMs - DAY); } catch (e) { facts.funding_error = e.message; }
  }
  const { fundingAt } = await import("./journal.mjs");
  for (const p of facts.positions) {
    if (!p.open_ms) continue;
    if (candles.length) p.entry = readingsAt({ rules: p.side === "long" ? longEntry : shortEntry, candles, atMs: p.open_ms });
    p.funding_apr_pct = fundingAt(funding, p.open_ms);
  }

  // How much the app ran, and whether a sell was missed while it was off
  const runTimes = getRunTimes(strategy.id, sqlTime(fromMs)).map(utcMs);
  facts.uptime = uptimeFacts(runTimes, strategy.interval_minutes ?? 60, fromMs, now);
  if (facts.exit_rule && facts.uptime.gaps.length && candles.length) {
    const longs = facts.positions.filter(p => p.side === "long");
    let missed = 0;
    for (const g of facts.uptime.gaps) {
      const inGap = candles.filter(k => k.t >= g.from_ms && k.t <= g.to_ms);
      if (!inGap.length) continue;
      const warm = candles.filter(k => k.t < g.from_ms).slice(-110);
      const r = replayRule({ rules: longExit, candles: [...warm, ...inGap], fromMs: g.from_ms, positions: longs, side: "long" });
      missed += r?.true_candles ?? 0;
    }
    facts.exit_true_during_gaps = missed;
  }
  facts.uptime.gaps = facts.uptime.gaps.map(({ from_ms, to_ms, ...g }) => g);

  facts.mismatches = settingsMismatches({ strategy, siteRisk, position, stops });

  // The site's long-history check and variation test (free; scalper strategies).
  // Sent with this app's own leverage, stop and take-profit laid over the site's,
  // so the simulation is of the strategy as it actually trades here.
  let asTraded = null;
  if (site) {
    const own = { leverage: num(strategy.leverage), sl_pct: num(strategy.sl_pct), tp_pct: num(strategy.tp_pct), trail_pct: num(strategy.trail_pct) };
    asTraded = { ...site, risk: { ...siteRisk } };
    for (const [k, v] of Object.entries(own)) if (v != null) asTraded.risk[k] = v;
    try {
      const raw = await (deps.siteCheck ?? (s => fetchSiteCheck(s, engine.getSignalUrl())))(asTraded);
      facts.site = trimSite(raw);
      // What each variation changes, so one can be applied later (review-apply.mjs).
      facts.site?.variations?.rows.forEach((row, i) => {
        const changed = raw.variations?.variations?.[i]?.strategy;
        if (changed) row.patch = patchOf(asTraded, changed);
      });
      if (facts.site) facts.site.simulated_with = { leverage: asTraded.risk.leverage ?? null, stop_loss_pct: asTraded.risk.sl_pct ?? null, take_profit_pct: asTraded.risk.tp_pct ?? null, trail_pct: asTraded.risk.trail_pct ?? null };
    } catch (e) { facts.site_error = e.message; }
  }

  // A change that was applied and is on trial, and a change that is only being
  // watched: how each is doing on prices since it began (review-apply.mjs).
  // Skipped in tests that hand in the rules but no stand-in for the site.
  if (deps.def === undefined || deps.siteCompare) {
    try {
      const apply = await import("./review-apply.mjs");
      facts.change = await apply.changeFacts(strategy, asTraded, facts.positions, now, deps);
      facts.watch = await apply.watchFacts(strategy, asTraded, site ? apply.tradedRules(site) : null, now, deps);
    } catch (e) { facts.loop_error = e.message; }
  }

  // Since the last review
  const snapshot = snapshotOf(strategy, site);
  if (previous) {
    const prevMs = utcMs(previous.created_at);
    const spanMs = Math.max(DAY, now - prevMs);
    const closedIn = (a, b) => facts.positions.filter(p => p.close_ms != null && p.close_ms >= a && p.close_ms < b);
    facts.since_last_review = {
      previous_at: isoMin(prevMs),
      changes: describeChanges(previous.snapshot, snapshot),
      before: tally(closedIn(prevMs - spanMs, prevMs)),
      after: tally(closedIn(prevMs, now + 1)),
    };
  }

  facts.positions = facts.positions.map(p => ({
    ...p,
    opened: p.open_ms ? isoMin(p.open_ms) : "before this period",
    closed: p.close_ms ? isoMin(p.close_ms) : null,
  }));
  return { facts, snapshot };
}

/**
 * Review one strategy and save it. Returns the saved review
 * ({ id, facts, findings, snapshot, created_at, ... }).
 */
export async function reviewStrategy(strategyId, { trigger = "manual", windowDays = DEFAULT_WINDOW_DAYS, deps = {} } = {}) {
  const strategy = getStrategy(strategyId);
  if (!strategy) throw new Error("Strategy not found");
  const previous = getLatestReview(strategyId);
  const { facts, snapshot } = await gatherFacts(strategy, { windowDays, previous, deps });
  // Closed positions go into the journal, which outlives the review's window.
  try {
    const { saveJournal, summarise } = await import("./journal.mjs");
    saveJournal(strategy, facts);
    facts.journal = summarise((await import("./db.mjs")).getJournal(strategyId));
  } catch (e) { facts.journal_error = e.message; }
  const findings = buildFindings(facts);
  const id = insertReview({ strategy_id: strategyId, trigger, window_days: windowDays, facts, findings, snapshot });
  return getReview(id);
}

// ── Reviews without being asked ──────────────────────────────────────────────

const WEEK = 7 * DAY;

/**
 * Pure. Count the losing closes at the end of the app's trade log (oldest first).
 * An entry logged while the log still shows a position open means the previous
 * position was closed on the exchange without the app, which is how a stop order
 * ends one; that counts as a losing close.
 */
export function losingStreak(trades) {
  let streak = 0, open = false;
  for (const t of trades ?? []) {
    const a = String(t.action);
    if (/^(ENTERED|SHORTED)/.test(a)) {
      if (open) streak++;
      open = true;
    } else if (/^(CLOSED|TRAIL STOP|LIQUIDATED)/.test(a)) {
      open = false;
      if (a.startsWith("LIQUIDATED") || (t.pnl ?? 0) < 0) streak++;
      else streak = 0;
    }
  }
  return streak;
}

/**
 * Pure. Whether a strategy should be reviewed now, and why.
 * Returns "weekly", "stopouts" or null.
 */
export function reviewDue({ schedule, latest, tradesSince, now = Date.now() }) {
  if (schedule !== "weekly") return null;
  const lastMs = latest ? utcMs(latest.created_at) : null;
  if (lastMs != null && now - lastMs < DAY) return null;           // at most one a day per strategy
  if (losingStreak(tradesSince) >= 3) return "stopouts";
  if (lastMs == null || now - lastMs >= WEEK) return "weekly";
  return null;
}

/**
 * Review every active strategy that is due. Called on a timer by the desktop
 * app. Never throws: one strategy failing does not stop the others.
 * Returns [{ strategy_id, name, trigger, review_id?, error? }].
 */
export async function runDueReviews({ schedule, now = Date.now(), deps = {} } = {}) {
  const { getActiveStrategies, raiseAlert } = await import("./db.mjs");
  const done = [];
  if (schedule !== "weekly") return done;
  for (const strategy of getActiveStrategies()) {
    try {
      const latest = getLatestReview(strategy.id);
      const since = latest ? latest.created_at : sqlTime(now - 14 * DAY);
      const trigger = reviewDue({ schedule, latest, tradesSince: getTradesSince(strategy.id, since), now });
      if (!trigger) continue;
      const review = await reviewStrategy(strategy.id, { trigger, deps });
      if (deps.summarise) { try { await deps.summarise(review.id); } catch (e) { console.warn(`[review] summary failed for ${strategy.name}: ${e.message}`); } }
      const problems = review.findings.filter(f => f.level === "problem").length;
      raiseAlert({
        strategy_id: strategy.id, code: "review_ready", level: "warning",
        message: `${strategy.name}: a review is ready${trigger === "stopouts" ? " (run after several losing closes in a row)" : ""}. ` +
          `${problems ? `${plural(problems, "problem")} found` : "No problems found"}. Open Strategies and press the magnifier next to it.`,
      });
      done.push({ strategy_id: strategy.id, name: strategy.name, trigger, review_id: review.id });
    } catch (e) {
      console.warn(`[review] review failed for ${strategy.name}: ${e.message}`);
      done.push({ strategy_id: strategy.id, name: strategy.name, error: e.message });
    }
  }
  return done;
}
