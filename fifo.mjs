/**
 * fifo.mjs — realised P&L from imported fills, first in first out. Pure.
 *
 * A fill: { venue, id, ms, asset, side: "buy"|"sell", qty, usd (null: not known), fee_usd, effect, kind }
 *
 * Lots are kept per asset: Kraken and Coinbase share one pool (coins moved between them keep their
 * cost), Schwab has its own. What cannot be matched to a known cost is counted as unknown, never as
 * zero cost. This is not a tax report.
 */
const poolOf = venue => (venue === "schwab" ? "schwab" : "crypto");
const TINY = 1e-9;

/** → the fills, oldest first, each sale or cover with { pnl, matched_qty, unknown_qty } added. */
export function fifo(fills, { method = "fifo", books = new Map() } = {}) {
  const sorted = [...fills].sort((a, b) => a.ms - b.ms || (a.side === "buy" ? -1 : 1));
  return sorted.map(f => {
    if (f.kind === "margin" || f.kind === "fee") return { ...f, pnl: f.usd, matched_qty: 0, unknown_qty: 0 };     // the exchange's own figure
    if (f.kind === "income") return { ...f, pnl: null, matched_qty: 0, unknown_qty: 0 };     // dollars received: no lot
    const key = `${poolOf(f.venue)}:${f.asset}`;
    const lots = books.get(key) ?? books.set(key, []).get(key);
    // A split or rename: forget what was held, so later sales say "cost unknown" and not a wrong figure
    if (f.kind === "corporate") { lots.length = 0; return { ...f, pnl: null, matched_qty: 0, unknown_qty: 0 }; }
    const buy = f.side === "buy", fee = f.fee_usd ?? 0;
    // What one unit cost to get (buy) or brought in (sell), fees included
    const unit = f.usd == null ? null : (f.usd + (buy ? fee : -fee)) / f.qty;
    let left = f.qty, matched = 0, unknown = 0, pnl = 0;
    // A buy closes short lots (options sold to open); a sell closes long ones.
    while (left > TINY && lots.length && lots[0].short === buy && f.effect !== "OPENING") {
      const lot = lots[0], q = Math.min(left, lot.qty);
      const cost = lot.unit ?? f.unit_cost ?? null;                      // unit_cost: set by hand on this sale
      if (cost == null || unit == null) unknown += q;
      else { matched += q; pnl += q * (buy ? cost - unit : unit - cost); }
      lot.qty -= q; left -= q;
      if (lot.qty <= TINY) lots.shift();
    }
    if (left > TINY) {
      const closing = f.effect === "CLOSING" || (!buy && f.effect !== "OPENING");
      if (closing && f.unit_cost != null && unit != null) { matched += left; pnl += left * (buy ? f.unit_cost - unit : unit - f.unit_cost); }
      else if (closing) unknown += left;                               // sold or covered something never seen opened
      else {
        // Average cost: lots of known cost on the same side are one lot at their weighted cost
        const same = method === "average" && unit != null ? lots.find(l => l.short === !buy && l.unit != null) : null;
        if (same) { same.unit = (same.unit * same.qty + unit * left) / (same.qty + left); same.qty += left; }
        else lots.push({ qty: left, unit, short: !buy });
      }
    }
    return { ...f, pnl: matched > TINY ? pnl : null, matched_qty: matched, unknown_qty: unknown };
  });
}

/** What is still held after all the fills: "pool:asset" → lots, oldest first. */
export function openLots(fills, options = {}) {
  const books = new Map();
  fifo(fills, { ...options, books });
  return books;
}

/** Per venue and year: { pnl (fees included), closes, unknown (closes with any part unmatched), fees (financing, in pnl) }. */
export function byVenueYear(results) {
  const out = {};
  for (const r of results) {
    if (r.pnl == null && !(r.unknown_qty > TINY)) continue;
    const years = out[r.venue] ??= {};
    const y = years[new Date(r.ms).getUTCFullYear()] ??= { pnl: 0, closes: 0, unknown: 0, fees: 0 };
    if (r.kind === "fee") { y.pnl += r.pnl; y.fees += r.pnl; continue; }       // a cost, not a sale
    y.closes++;
    y.pnl += r.pnl ?? 0;
    if (r.unknown_qty > TINY) y.unknown++;
  }
  return out;
}
