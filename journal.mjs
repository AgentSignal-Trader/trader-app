/**
 * journal.mjs — a lasting record of every closed position and what it was opened on.
 *
 * A review (review.mjs) reads the exchange's fills for the last 30 days and is
 * then done with them. The journal keeps each closed position from those
 * reviews for good, together with what the entry rule read on the candle before
 * it opened and the funding rate at that moment. Over months that is the only
 * record of how the strategy's real trades went under which conditions; a
 * backtest cannot give it, because it does not contain the fills.
 *
 * Like a review, this is arithmetic on records. It reports what happened. It
 * does not say what to change, and with few positions it says so.
 */

import { addJournalRow } from "./db.mjs";

const r1 = n => (n == null ? null : Math.round(n * 10) / 10);
const r2 = n => (n == null ? null : Math.round(n * 100) / 100);

/** Below this many positions in a group, a difference between groups is not evidence. */
export const SMALL_GROUP = 10;
/** A factor is only split in two when at least this many positions have a value for it. */
const MIN_TO_SPLIT = 8;

/**
 * Pure. The funding rate when a position opened, as a yearly percentage:
 * the mean of the hourly rates over the eight hours before `atMs`.
 * `history`: [{ t, rate }] with `rate` the fraction paid per hour. Above zero, longs pay.
 */
export function fundingAt(history, atMs) {
  if (!Array.isArray(history) || atMs == null) return null;
  const recent = history.filter(h => h.t <= atMs && h.t > atMs - 9 * 3_600_000 && Number.isFinite(h.rate)).slice(-8);
  if (!recent.length) return null;
  const mean = recent.reduce((a, h) => a + h.rate, 0) / recent.length;
  return r2(mean * 24 * 365 * 100);
}

/** Pure. The journal rows for a review's closed positions (positions as gatherFacts leaves them). */
export function journalRows(strategy, facts, now = Date.now()) {
  return (facts.positions ?? [])
    .filter(p => p.open_ms && p.close_ms)
    .map(p => ({
      strategy_id: strategy.id, side: p.side, open_ms: p.open_ms, close_ms: p.close_ms,
      entry_price: p.entry_price ?? null, exit_price: p.exit_price ?? null, size: p.size ?? null,
      move_pct: p.move_pct ?? null, pnl: p.pnl ?? null, fees: p.fees ?? null, ended: p.ended ?? null,
      context: {
        entry: p.entry ?? null,
        funding_apr_pct: p.funding_apr_pct ?? null,
        best_gain_pct: p.replay?.best_gain_pct ?? null,
        worst_drop_pct: p.replay?.worst_drop_pct ?? null,
        leverage: strategy.leverage ?? null,
        stop_loss_pct: facts.stop_loss_pct ?? null,
        take_profit_pct: facts.take_profit_pct ?? null,
        rules: facts.rules ? { buy: facts.rules.buy ?? null, sell: facts.rules.sell ?? null } : null,
        seen_ms: now,
      },
    }));
}

/** Store a review's closed positions. Returns how many were new. */
export function saveJournal(strategy, facts, now = Date.now()) {
  let added = 0;
  for (const row of journalRows(strategy, facts, now)) if (addJournalRow(row)) added++;
  return added;
}

function tally(rows) {
  const n = rows.length;
  const net = rows.map(r => (r.pnl ?? 0) - (r.fees ?? 0));
  const wins = net.filter(v => v > 0).length;
  const moves = rows.map(r => r.move_pct).filter(v => v != null);
  return {
    positions: n,
    wins,
    win_pct: n ? r1((wins / n) * 100) : null,
    mean_move_pct: moves.length ? r2(moves.reduce((a, b) => a + b, 0) / moves.length) : null,
    net_usd: r2(net.reduce((a, b) => a + b, 0)),
  };
}

/** Pure. The numeric things known about a position when it opened: { name: value }. */
export function factorsOf(row) {
  const out = {};
  for (const c of row.context?.entry?.conditions ?? []) if (c.value != null) out[`${c.name} at entry`] = c.value;
  if (row.context?.funding_apr_pct != null) out["Funding at entry (% a year)"] = row.context.funding_apr_pct;
  return out;
}

/**
 * Pure. What the journal shows for one strategy: the overall result, the result
 * by how positions ended, and, for each thing known at entry, the result of the
 * positions opened on the lower half of its values next to the upper half.
 * `move` figures are price moves with leverage taken out; `net_usd` is after fees.
 * Returns null when there are no closed positions.
 */
export function summarise(rows) {
  const closed = (rows ?? []).filter(r => r.close_ms != null);
  if (!closed.length) return null;

  const endings = {};
  for (const r of closed) (endings[r.ended ?? "unknown"] ??= []).push(r);

  const names = [...new Set(closed.flatMap(r => Object.keys(factorsOf(r))))];
  const factors = [];
  for (const name of names) {
    const have = closed.map(r => ({ r, v: factorsOf(r)[name] })).filter(x => x.v != null).sort((a, b) => a.v - b.v);
    if (have.length < MIN_TO_SPLIT) { factors.push({ name, positions: have.length, too_few: true }); continue; }
    const half = Math.floor(have.length / 2);
    const lower = have.slice(0, half), upper = have.slice(half);
    factors.push({
      name, positions: have.length, too_few: false,
      split_at: r2((lower.at(-1).v + upper[0].v) / 2),
      lower: { from: lower[0].v, to: lower.at(-1).v, ...tally(lower.map(x => x.r)) },
      upper: { from: upper[0].v, to: upper.at(-1).v, ...tally(upper.map(x => x.r)) },
      small_sample: lower.length < SMALL_GROUP || upper.length < SMALL_GROUP,
    });
  }

  return {
    from: new Date(closed[0].open_ms).toISOString().slice(0, 10),
    to: new Date(closed.at(-1).close_ms).toISOString().slice(0, 10),
    all: tally(closed),
    small_sample: closed.length < 2 * SMALL_GROUP,
    by_ending: Object.entries(endings).map(([ended, rs]) => ({ ended, ...tally(rs) })).sort((a, b) => b.positions - a.positions),
    factors,
  };
}
