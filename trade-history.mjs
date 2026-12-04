/**
 * trade-history.mjs — which exchange a history row belongs to, and the stop-loss
 * orders that filled on Hyperliquid while nothing here was looking. Pure.
 */

/**
 * The venue of one trade row. What the row itself says comes first, then the
 * strategy it belongs to. "other" is a row from no exchange (Cosmos, Swap page).
 * An old row of a removed strategy says neither: those were Hyperliquid.
 */
export function tradeVenue(t, strategyExchange = {}) {
  if (t.exchange) return t.exchange;
  if (t.strategy_id === "uniswap") return "uniswap";
  if (t.strategy_id === "cosmos" || t.strategy_id === "swap") return "other";
  let r = null;
  try { r = JSON.parse(t.result_json); } catch { /* none */ }
  return r?.exchange ?? r?.venue ?? strategyExchange[t.strategy_id] ?? "hyperliquid";
}

/**
 * Stop and take-profit orders that filled on the exchange, one entry per order.
 * `orders` is Hyperliquid's historicalOrders, `fills` its userFills.
 */
export function triggerCloses(orders, fills) {
  const triggers = new Map();
  for (const o of orders) {
    if (/^(Stop|Take Profit)/.test(o.order.orderType ?? "")) triggers.set(o.order.oid, o.order.orderType);
  }
  const out = new Map();
  for (const f of fills) {
    const type = triggers.get(f.oid);
    if (!type || f.liquidation) continue;      // liquidations are recorded separately
    const c = out.get(f.oid) ?? { oid: f.oid, coin: f.coin, time: f.time, size: 0, value: 0, pnl: 0,
      word: type.startsWith("Stop") ? "STOP LOSS" : "TAKE PROFIT" };
    c.size  += Number(f.sz);
    c.value += Number(f.sz) * Number(f.px);
    c.pnl   += Number(f.closedPnl);
    out.set(f.oid, c);
  }
  return [...out.values()].map(({ value, ...c }) => ({
    ...c,
    size:  Math.round(c.size * 1e8) / 1e8,
    price: Math.round(value / c.size * 1e4) / 1e4,
    pnl:   Math.round(c.pnl * 100) / 100,
  }));
}
