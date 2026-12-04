/**
 * holdings-pnl.mjs — open P&L for what an exchange holds now. Pure.
 * Kraken, Coinbase and Crypto.com report balances only, so cost comes from the imported history's
 * open lots (fifo.mjs). What has no known cost is left out, never counted as costing nothing.
 */

/**
 * `lots`: openLots() of the imported fills. `held`: { asset: quantity held across the exchanges }.
 * → { asset: { unit, known } }: cost per unit and the share of the holding it is known for.
 * First in first out: what is still held is the newest lots.
 */
export function costBasis(lots, held) {
  const out = {};
  for (const [asset, qty] of Object.entries(held)) {
    let left = qty, units = 0, cost = 0;
    for (const lot of [...(lots.get(`crypto:${asset}`) ?? [])].reverse()) {
      if (left <= 1e-9) break;
      if (lot.short) continue;
      const q = Math.min(left, lot.qty);
      left -= q;
      if (lot.unit != null) { units += q; cost += q * lot.unit; }
    }
    if (units > 1e-9 && qty > 0) out[asset] = { unit: cost / units, known: Math.min(1, units / qty) };
  }
  return out;
}

const money = n => "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function pnlText(pnl, cost) {
  const pct = cost > 0 ? ` (${pnl >= 0 ? "+" : "−"}${Math.abs((pnl / cost) * 100).toFixed(1)}%)` : "";
  return `<span style="color:${pnl >= 0 ? "#4ade80" : "#f87171"}">${pnl >= 0 ? "+" : "−"}${money(pnl)}${pct}</span>`;
}

/** The two cells "Avg cost" and "Open P&L" for a holding of `qty` now worth `usd`. */
export function pnlCells(basis, qty, usd) {
  const none = '<td style="color:rgba(255,255,255,0.3)">—</td>';
  if (!basis || !(qty > 0) || usd == null) return none + none;
  const covered = qty * basis.known, cost = covered * basis.unit;
  const part = basis.known < 0.995 ? ` <span class="hint" title="Cost is known for ${Math.floor(basis.known * 100)}% of this holding; the rest is left out">part ⓘ</span>` : "";
  const avg = basis.unit.toLocaleString("en-US", { maximumFractionDigits: basis.unit < 1 ? 6 : 2 });
  return `<td>$${avg}</td><td>${pnlText(usd * basis.known - cost, cost)}${part}</td>`;
}

/** Open P&L of a Schwab position: Schwab's own figure, else value less average price paid. */
export function schwabOpenPnl(p) {
  const short = p.shortQuantity > 0, qty = short ? p.shortQuantity : p.longQuantity;
  const cost = Number(p.averagePrice ?? 0) * Number(qty ?? 0) * (p.instrument?.assetType === "OPTION" ? 100 : 1);
  const own = short ? p.shortOpenProfitLoss : p.longOpenProfitLoss;
  const value = Math.abs(Number(p.marketValue ?? 0));
  const pnl = own ?? (cost > 0 ? (short ? cost - value : value - cost) : null);
  return pnl == null ? "—" : pnlText(Number(pnl), cost);
}
