/**
 * manual-orders.mjs — orders placed by hand from the dashboard.
 *
 * Two faults this fixes (found 2026-11-27 with a BTC limit order):
 *
 * 1. A limit order was written to the trade log as "ENTERED LONG" the moment it
 *    was placed, though nothing had been bought. If it never filled, or was
 *    cancelled, the log still said a position had been opened. Now a limit order
 *    is logged as placed, tracked here, and becomes "ENTERED" only when the
 *    exchange reports the fill.
 *
 * 2. Opening by hand placed the order and nothing else. On a strategy with no
 *    stop-loss, or one that is switched off, the position that resulted had no
 *    stop and nothing looking after it. Now the dialog says so before the order
 *    is placed, offers a stop, and places it when the order fills.
 *
 * The exchange is the record of what happened; the log follows it.
 */

import {
  getStrategy, insertTrade, raiseAlert, insertPendingOrder, getRestingOrders, getPendingOrderByOid, resolvePendingOrder, setTradeAction, getLimitEntryTrades, resolveAlert, reopenPendingOrder, getLatestTradeStartingWith,
} from "./db.mjs";

const r1 = n => Math.round(n * 10) / 10;
const money = n => `$${Number(n).toLocaleString()}`;
const assetOf = strategy => strategy.symbol.replace(/-USD$/, "").replace(/\/USD$/, "");
const utcMs = text => Date.parse(String(text).replace(" ", "T") + "Z");

/**
 * Pure. What someone should know about the stop before opening by hand.
 * { has_stop, stop_pct, leverage, liquidation_pct, suggested_stop_pct, managed, warning }
 */
export function stopAdvice(strategy) {
  const leverage = Number(strategy.leverage ?? 1) || 1;
  const stop = strategy.sl_pct != null ? Number(strategy.sl_pct) : null;
  const liq = leverage > 1 ? r1(98 / leverage) : null;                 // price move that wipes the margin
  // A stop about halfway to liquidation, and never wider than 10%.
  const suggested = stop ?? (liq != null ? Math.min(10, Math.max(1, r1(liq / 2))) : 10);
  const managed = !!strategy.active;
  let warning = null;
  if (stop == null) {
    warning = liq != null
      ? `This strategy has no stop-loss. At ${leverage}x a move of about ${liq}% against the position liquidates it and the margin is lost.`
      : "This strategy has no stop-loss. Nothing limits the loss on this position.";
  } else if (liq != null && stop >= liq) {
    warning = `The ${stop}% stop-loss is further away than liquidation (about ${liq}% at ${leverage}x), so it can never trigger first.`;
  }
  if (!managed) {
    warning = (warning ? warning + " " : "") + "The strategy is switched off, so the app will not check this position or close it by its rules.";
  }
  return { has_stop: stop != null, stop_pct: stop, leverage, liquidation_pct: liq, suggested_stop_pct: suggested, managed, warning };
}

/** The exchange's order id when an order is left resting, or the fill when it filled at once. */
export function readOrderResult(result) {
  const s = result?.response?.data?.statuses?.[0];
  if (!s) return {};
  if (s.resting?.oid != null) return { oid: String(s.resting.oid) };
  if (s.filled) return { oid: s.filled.oid != null ? String(s.filled.oid) : null, filled: { size: parseFloat(s.filled.totalSz), price: parseFloat(s.filled.avgPx) } };
  if (s.error) return { error: String(s.error) };
  return {};
}

const sideWord = side => (side === "buy" ? "BUY" : "SELL");
const enteredWord = side => (side === "buy" ? "ENTERED LONG" : "SHORTED");

/** Log a limit order as placed (not entered) and start tracking it. */
export function recordLimitOrder({ strategy, oid, side, size, limitPrice, leverage, stopPct = null }) {
  const asset = assetOf(strategy);
  const action = `LIMIT ORDER PLACED: ${sideWord(side)} ${size} ${asset} @ ${money(limitPrice)} (${leverage}x)${stopPct ? `, ${stopPct}% stop when it fills` : ""} [manual]`;
  insertTrade({ strategy_id: strategy.id, action, asset, size, price: limitPrice, leverage });
  if (oid) insertPendingOrder({ oid, strategy_id: strategy.id, asset, side, size, limit_price: limitPrice, leverage, stop_pct: stopPct });
  return action;
}

/** A position was opened by hand with no stop: say so where it will be seen. */
function warnNoStop(strategy, asset, side, size, price, leverage) {
  const liq = leverage > 1 ? r1(98 / leverage) : null;
  raiseAlert({
    strategy_id: strategy.id, code: "manual_no_stop", level: "critical",
    message: `${strategy.name}: ${side === "buy" ? "long" : "short"} ${size} ${asset} opened at about ${money(price)} with NO stop-loss.` +
      (liq != null ? ` At ${leverage}x a move of about ${liq}% against it liquidates the position.` : "") +
      (strategy.active ? "" : " The strategy is switched off, so the app is not managing it.") +
      " Set a stop on the exchange, or close it.",
  });
}

/**
 * After a position has been opened by hand: place the stop that was asked for,
 * or raise an alert that there is none. Returns "stop placed", "no stop" or "stop failed".
 */
export async function protectManualEntry({ strategy, exchange, side, size, price, leverage, stopPct, deps = {} }) {
  const asset = assetOf(strategy);
  if (stopPct && typeof exchange.placeStopOrder === "function") {
    const engine = deps.engine ?? await import("./execution.mjs");
    const oid = await engine.placeProtectiveStop({ ...strategy, sl_pct: stopPct }, exchange, asset, side === "buy", size, price);
    return oid ? "stop placed" : "stop failed";                        // a failure raises its own alert inside placeProtectiveStop
  }
  warnNoStop(strategy, asset, side, size, price, leverage);
  return "no stop";
}

/**
 * Follow every resting order: log the entry when the exchange reports the fill,
 * place the stop that was asked for, and note a cancellation.
 * Returns [{ oid, outcome }]. Reads the exchange; the only thing it can sign is a
 * stop order the owner asked for when placing the limit order.
 */
export async function checkPendingOrders(deps = {}) {
  const resting = getRestingOrders();
  if (!resting.length) return [];
  const out = [];
  const engine = deps.engine ?? await import("./execution.mjs");
  for (const o of resting) {
    try {
      const strategy = getStrategy(o.strategy_id);
      if (!strategy) { resolvePendingOrder(o.id, "orphaned"); continue; }
      const exchange = deps.exchange ?? await engine.getExchange(strategy);
      if (typeof exchange.getFills !== "function" || typeof exchange.getOpenOrders !== "function") continue;

      const [open, fills] = await Promise.all([
        exchange.getOpenOrders(),
        exchange.getFills(utcMs(o.created_at) - 60_000),
      ]);
      const stillOpen = open.some(x => String(x.id) === o.oid);
      const mine = fills.filter(f => String(f.oid) === o.oid);
      const filledSize = mine.reduce((s, f) => s + parseFloat(f.sz), 0);
      if (stillOpen) { resolveAlert(strategy.id, "order_not_visible"); out.push({ oid: o.oid, outcome: filledSize > 0 ? "partly filled" : "resting" }); continue; }

      if (filledSize > 0) {
        const price = mine.reduce((s, f) => s + parseFloat(f.px) * parseFloat(f.sz), 0) / filledSize;
        const size = Math.round(filledSize * 1e6) / 1e6;
        resolvePendingOrder(o.id, "filled");
        insertTrade({
          strategy_id: strategy.id, asset: o.asset, size, price, leverage: o.leverage,
          action: `${enteredWord(o.side)} ${size} ${o.asset} @ ~${money(Math.round(price * 1e4) / 1e4)} (limit order filled, ${o.leverage}x) [manual]`,
        });
        const guard = await protectManualEntry({ strategy, exchange, side: o.side, size, price, leverage: o.leverage, stopPct: o.stop_pct, deps });
        out.push({ oid: o.oid, outcome: `filled, ${guard}` });
      } else {
        // Not among the open orders of the account in use, and no fills there. That is only
        // "cancelled" if the exchange says so about the order itself. On 2026-11-27 the signer was
        // switched to another account; the app looked there, did not find an order that was still
        // resting on the first account, and wrote "cancelled, nothing filled" into the log.
        const said = typeof exchange.getOrderStatus === "function" ? await exchange.getOrderStatus(o.oid) : null;
        if (said != null && !ORDER_IS_GONE.has(String(said))) {
          const where = said === "unknownOid" ? "It is not an order of the account the app is signing for now, so it was probably placed from another wallet." : `The exchange reports it as "${said}".`;
          raiseAlert({ strategy_id: strategy.id, code: "order_not_visible", level: "warning",
            message: `${strategy.name}: the resting order ${sideWord(o.side)} ${o.size} ${o.asset} @ ${money(o.limit_price)} cannot be followed. ${where} It may still be open and may still fill. Choose the wallet it was placed from as the trading wallet to follow or cancel it here, or cancel it on Hyperliquid.` });
          out.push({ oid: o.oid, outcome: `cannot be followed (exchange says ${said}); left as resting` });
          continue;
        }
        resolveAlert(strategy.id, "order_not_visible");
        resolvePendingOrder(o.id, "cancelled");
        insertTrade({ strategy_id: strategy.id, asset: o.asset, size: o.size, price: o.limit_price, leverage: o.leverage,
          action: `LIMIT ORDER CANCELLED: ${sideWord(o.side)} ${o.size} ${o.asset} @ ${money(o.limit_price)}, nothing filled [manual]` });
        out.push({ oid: o.oid, outcome: "cancelled" });
      }
    } catch (e) {
      out.push({ oid: o.oid, outcome: `check failed: ${e.message}` });
    }
  }
  return out;
}

/**
 * Orders placed before this tracking existed were logged as "ENTERED" while they
 * were still resting. For each order open on the exchange that matches such a
 * row, correct the row and start tracking the order. Safe to run repeatedly.
 * Returns the number adopted.
 */
/** What an exchange calls an order that no longer exists and did not fill. */
const ORDER_IS_GONE = new Set(["canceled", "cancelled", "marginCanceled", "rejected", "expired", "scheduledCancel", "selfTradeCanceled", "reduceOnlyCanceled", "siblingFilledCanceled", "delistedCanceled", "liquidatedCanceled", "vaultWithdrawalCanceled", "openInterestCapCanceled"]);

/**
 * Put right a record that says "cancelled" for an order that is in fact still
 * open on the exchange (see checkPendingOrders). Follows it again and corrects
 * the log line. Returns how many were put back.
 */
export async function reopenWronglyCancelled(strategies, deps = {}) {
  const engine = deps.engine ?? await import("./execution.mjs");
  let reopened = 0;
  for (const strategy of strategies) {
    try {
      const exchange = deps.exchange ?? await engine.getExchange(strategy);
      if (typeof exchange.getOpenOrders !== "function") continue;
      for (const order of await exchange.getOpenOrders()) {
        const p = getPendingOrderByOid(String(order.id));
        if (!p || p.status !== "cancelled" || p.strategy_id !== strategy.id) continue;
        reopenPendingOrder(p.id);
        const wrong = getLatestTradeStartingWith(strategy.id, `LIMIT ORDER CANCELLED: ${sideWord(p.side)} ${p.size} ${p.asset} @ ${money(p.limit_price)}`);
        if (wrong) setTradeAction(wrong.id, `LIMIT ORDER STILL OPEN: ${sideWord(p.side)} ${p.size} ${p.asset} @ ${money(p.limit_price)}. An entry here said it was cancelled; that was wrong, the app had been looking at another account [manual]`);
        resolveAlert(strategy.id, "order_not_visible");
        reopened++;
      }
    } catch { /* tried again on the next check */ }
  }
  return reopened;
}

export async function adoptRestingOrders(strategies, deps = {}) {
  const rows = getLimitEntryTrades(7);
  if (!rows.length) return 0;
  const engine = deps.engine ?? await import("./execution.mjs");
  let adopted = 0;
  const seen = new Set();
  for (const strategy of strategies) {
    const mineRows = rows.filter(r => r.strategy_id === strategy.id);
    if (!mineRows.length) continue;
    try {
      const exchange = deps.exchange ?? await engine.getExchange(strategy);
      if (typeof exchange.getOpenOrders !== "function") continue;
      const asset = assetOf(strategy);
      for (const order of await exchange.getOpenOrders()) {
        const oid = String(order.id);
        if (seen.has(oid) || getPendingOrderByOid(oid)) continue;
        if (String(order.asset).toUpperCase() !== asset.toUpperCase()) continue;
        // The old row's text carries the size and the limit price, e.g.
        // "ENTERED LONG 0.00084 BTC (limit @ $59,000, 10x) [manual]"
        const row = mineRows.find(r => r.action.includes(`${order.size} ${asset} (limit @ ${money(order.limitPrice)}`)
          || (Math.abs((r.size ?? 0) - order.size) < 1e-9 && r.action.includes(`(limit @ ${money(order.limitPrice)}`)));
        if (!row) continue;
        seen.add(oid);
        const lev = row.leverage ?? strategy.leverage ?? 1;
        setTradeAction(row.id, `LIMIT ORDER PLACED: ${sideWord(order.side)} ${order.size} ${asset} @ ${money(order.limitPrice)} (${lev}x) [manual]`);
        insertPendingOrder({ oid, strategy_id: strategy.id, asset, side: order.side, size: order.size, limit_price: order.limitPrice, leverage: lev, stop_pct: null });
        adopted++;
      }
    } catch { /* tried again on the next check */ }
  }
  return adopted;
}
