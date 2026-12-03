/**
 * exchanges/cryptocom.mjs
 * Crypto.com Exchange (the Exchange account, not the phone App): balances and spot trading.
 *
 * Env: CRYPTOCOM_API_KEY, CRYPTOCOM_API_SECRET
 *
 * Reads what the account holds, and buys and sells on the USD spot markets at market
 * (BTC_USD, CRO_USD, …). A key with read permission only still shows the balances;
 * orders then come back refused. There is no transfer or withdraw call here, and the
 * key should be made with withdrawals off.
 *
 * Spot only, and the app never borrows:
 *   - a buy is refused here unless the account holds the dollars for it;
 *   - a sell is never more than the account holds, so nothing is sold short;
 *   - orders are sent with `spot_margin: "SPOT"`;
 *   - leverage above 1x is refused (`setLeverage`), or the engine would buy that many
 *     times the size it was asked for.
 * The same rules the other spot exchanges follow: a SHORT signal closes the holding
 * and stays flat, and **the position is everything the account holds of that coin**,
 * whoever bought it. A strategy on CRO sells all the CRO there when it goes flat.
 *
 * Not here: limit orders, stop orders (nothing rests on the exchange between runs),
 * cancelling, perpetuals, margin, sub-accounts.
 *
 * API: Exchange v1, POST https://api.crypto.com/exchange/v1/{method} with a JSON body
 * { id, method, api_key, params, nonce, sig }. `sig` is HMAC-SHA256 (hex) of
 *   method + id + api_key + params written as one string + nonce
 * where the params string is every key in alphabetical order followed by its value,
 * nested objects and lists flattened the same way (`paramString`).
 *
 * Written 2026-12-02 from the API as known, with the public ticker read checked
 * live. The signed call has NOT been run against a real account yet: the first
 * read with the owner's key is the test. A refusal is reported as an error on the
 * Portfolio page, never as an empty account.
 */

import crypto from "crypto";

import Decimal from "decimal.js";

const BASE = "https://api.crypto.com/exchange/v1/";
/** The engine's candle sizes as Crypto.com names them. 3m and 8h do not exist there. */
const TIMEFRAMES = { "1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h", "2h": "2h", "4h": "4h", "12h": "12h", "1d": "1D", "1w": "7D" };
const baseOf = asset => String(asset).replace(/-USD$|\/USD$/i, "").toUpperCase();
/** An order result in the shape the engine and the dashboard read fills from (`parseFill`, `readOrderResult`). */
const asStatus = (status, order_id) => ({ order_id, response: { data: { statuses: [status] } } });

/** The params of a request as the one string the signature covers. */
export function paramString(value, depth = 0) {
  if (value == null || depth > 3) return "";
  if (Array.isArray(value)) return value.map(v => (v !== null && typeof v === "object" ? paramString(v, depth + 1) : String(v))).join("");
  if (typeof value !== "object") return String(value);
  return Object.keys(value).sort().map(k => k + (value[k] !== null && typeof value[k] === "object" ? paramString(value[k], depth + 1) : value[k] == null ? "null" : String(value[k]))).join("");
}

/** The signature of a request body. */
export function sign({ id, method, params, nonce }, apiKey, apiSecret) {
  return crypto.createHmac("sha256", apiSecret).update(method + id + apiKey + paramString(params) + nonce).digest("hex");
}

/** What a refusal most likely means, for the codes that are about the key rather than the request. */
const REFUSALS = {
  40101: "the API key or secret was not accepted (check both were pasted whole, and that the key is for the Exchange, not the App)",
  40102: "the request's time stamp was refused (check this computer's clock)",
  40103: "this computer's IP address is not on the key's allowed list",
  40104: "the account's level does not allow this call",
  40107: "the session is not valid",
  42901: "too many requests; try again in a moment",
};

const CASH = new Set(["USD", "USDC", "USDT", "USDG"]);
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

export class CryptoComExchange {
  /** `deps.fetch` and `deps.now` are for tests. */
  constructor(apiKey, apiSecret, deps = {}) {
    this.apiKey = String(apiKey ?? "").trim();
    this.apiSecret = String(apiSecret ?? "").trim();
    this.fetch = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
    this._id = 0;
    this._markets = null;
  }

  get name() { return "Crypto.com"; }
  /** The engine reads this: a SHORT signal closes the holding and opens nothing. */
  get spotOnly() { return true; }

  async _public(method, query = {}) {
    const res = await this.fetch(BASE + method + (Object.keys(query).length ? "?" + new URLSearchParams(query) : ""), { signal: AbortSignal.timeout(15_000) });
    let data = null;
    try { data = await res.json(); } catch { /* reported below */ }
    if (!data) throw new Error(`Crypto.com answered ${res.status} with nothing readable`);
    if (data.code !== 0) throw new Error(`Crypto.com refused the request: ${data.message ?? "no reason given"} (code ${data.code})`);
    return data.result;
  }

  /** The USD spot market of a coin, with its step sizes. Kept ten minutes. Throws when there is none or it is closed. */
  async market(asset) {
    if (!this._markets || this.now() - this._markets.at > 600_000) {
      const list = (await this._public("public/get-instruments"))?.data ?? [];
      this._markets = { at: this.now(), by: new Map(list.filter(i => i.inst_type === "CCY_PAIR").map(i => [i.symbol, i])) };
    }
    const base = baseOf(asset), m = this._markets.by.get(`${base}_USD`);
    if (!m) throw new Error(`Crypto.com has no ${base}/USD spot market`);
    if (m.tradable === false) throw new Error(`The ${base}/USD market on Crypto.com is not open for trading`);
    return m;
  }

  async getMidPrice(asset) {
    const m = await this.market(asset);
    const t = (await this._public("public/get-tickers", { instrument_name: m.symbol }))?.data?.[0];
    const bid = num(t?.b), ask = num(t?.k);
    if (!(bid > 0) || !(ask > 0)) throw new Error(`No Crypto.com price for ${m.symbol}`);
    return (bid + ask) / 2;
  }

  /** Candles, oldest first, in the engine's shape ({ t, o, h, l, c, v }). At most 300, the exchange's limit. */
  async getCandles(asset, interval, count = 100) {
    const timeframe = TIMEFRAMES[interval];
    if (!timeframe) throw new Error(`Crypto.com has no ${interval} candles`);
    const m = await this.market(asset);
    const data = (await this._public("public/get-candlestick", { instrument_name: m.symbol, timeframe, count: String(Math.min(300, Math.max(1, count))) }))?.data ?? [];
    return data.slice().sort((a, b) => a.t - b.t).slice(-count);
  }

  /** What the account holds of one currency: { amount, free } (free = not held by open orders). */
  async _holding(currency) {
    const row = (await this.listBalances()).find(b => b.currency === currency);
    return { amount: row?.amount ?? 0, free: Math.max(0, (row?.amount ?? 0) - (row?.reserved ?? 0)) };
  }

  /** The holding of a coin as a position. Under one step of the market is dust left by rounding: flat. */
  async getPosition(asset) {
    const m = await this.market(asset);
    const { amount } = await this._holding(m.base_ccy);
    if (!(amount >= num(m.qty_tick_size))) return null;
    return { szi: String(amount), entryPx: "0" };
  }

  /** Spot has no leverage. Above 1x is refused: the engine sizes an order as dollars times leverage. */
  async setLeverage(asset, leverage) {
    if (Number(leverage) > 1) throw new Error(`Crypto.com is spot only here: set the leverage to 1x (it is ${leverage}x). Nothing was ordered.`);
  }

  /**
   * Buy or sell `size` of the coin at market, rounded down to the market's step.
   * → the fill in the engine's shape, read back from the exchange. Never borrows and never sells short (see the top).
   */
  async placeMarketOrder(asset, side, size) {
    if (side !== "buy" && side !== "sell") throw new Error("side must be buy or sell");
    const m = await this.market(asset), step = new Decimal(m.qty_tick_size);
    let want = new Decimal(size);
    if (side === "sell") {
      const { free } = await this._holding(m.base_ccy);
      if (want.gt(free)) want = new Decimal(free);
    }
    const quantity = want.div(step).floor().times(step);
    if (!quantity.gt(0)) throw new Error(side === "sell" ? `Nothing to sell: the account holds no ${m.base_ccy} that is free, and the app does not sell short on Crypto.com` : `${size} ${m.base_ccy} is less than the smallest order on Crypto.com (${m.qty_tick_size})`);
    if (side === "buy") {
      const ask = num((await this._public("public/get-tickers", { instrument_name: m.symbol }))?.data?.[0]?.k);
      const cost = quantity.times(ask).times(1.003).toNumber(), { free } = await this._holding("USD");
      if (!(ask > 0)) throw new Error(`No Crypto.com price for ${m.symbol}`);
      if (free < cost) throw new Error(`Not enough dollars on Crypto.com: the order needs about $${cost.toFixed(2)} and $${free.toFixed(2)} is free. The app does not borrow. Nothing was ordered.`);
    }
    console.log(`[cryptocom] ${side.toUpperCase()} ${quantity.toFixed()} ${m.symbol} @ market`);
    const placed = await this._private("private/create-order", { instrument_name: m.symbol, side: side.toUpperCase(), type: "MARKET", quantity: quantity.toFixed(), spot_margin: "SPOT", client_oid: crypto.randomUUID().replace(/-/g, "").slice(0, 32) });
    const order_id = String(placed?.order_id ?? "");
    if (!order_id) throw new Error("Crypto.com accepted the order but gave no order id; check the account before trying again");
    return this._fill(order_id);
  }

  /** What became of an order, asked for up to about six seconds. An order that cannot be read back is not called failed. */
  async _fill(order_id) {
    let last = null;
    for (let i = 0; i < 12; i++) {
      try {
        const r = await this._private("private/get-order-detail", { order_id });
        last = r?.data?.[0] ?? r;
      } catch (e) { last = last ?? { unread: e.message }; }
      const done = ["FILLED", "CANCELED", "REJECTED", "EXPIRED"].includes(last?.status);
      if (done) break;
      await this.sleep(500);
    }
    const got = num(last?.cumulative_quantity), value = num(last?.cumulative_value);
    const price = num(last?.avg_price) || (got > 0 ? value / got : 0);
    if (got > 0 && price > 0) return asStatus({ filled: { totalSz: String(got), avgPx: String(price), oid: order_id } }, order_id);
    if (last?.status === "REJECTED" || last?.status === "CANCELED" || last?.status === "EXPIRED") return asStatus({ error: `order ${String(last.status).toLowerCase()}${last.reason ? ` (${last.reason})` : ""}` }, order_id);
    // Sent, and its outcome could not be read: the caller records it as placed at the size and price it asked for.
    console.warn(`[cryptocom] order ${order_id} was accepted but its fill could not be read back${last?.unread ? `: ${last.unread}` : ""}`);
    return { order_id, unconfirmed: true };
  }

  /** Sell everything free of the coin. → the fill, or null when there is nothing to sell. */
  async closePosition(asset) {
    const m = await this.market(asset), { free } = await this._holding(m.base_ccy);
    if (!(free >= num(m.qty_tick_size))) { console.log(`[cryptocom] No ${m.base_ccy} to sell`); return null; }
    return this.placeMarketOrder(asset, "sell", free);
  }

  async placeLimitOrder() { throw new Error("Limit orders on Crypto.com are not built yet: market orders only"); }

  async _private(method, params = {}) {
    if (!this.apiKey || !this.apiSecret) throw new Error("CRYPTOCOM_API_KEY and CRYPTOCOM_API_SECRET are required");
    const body = { id: ++this._id, method, api_key: this.apiKey, params, nonce: this.now() };
    body.sig = sign(body, this.apiKey, this.apiSecret);
    const res = await this.fetch(BASE + method, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    let data = null;
    try { data = await res.json(); } catch { /* not JSON: reported with the HTTP status below */ }
    if (!data) throw new Error(`Crypto.com answered ${res.status} with nothing readable`);
    if (data.code !== 0) throw new Error(`Crypto.com refused the request: ${REFUSALS[data.code] ?? data.message ?? "no reason given"} (code ${data.code}${data.message && REFUSALS[data.code] ? ", " + data.message : ""})`);
    return data.result;
  }

  /**
   * What the account holds: [{ currency, amount, usd, reserved, cash }], largest first.
   * `usd` is the exchange's own valuation (null when it gives none); `reserved` is the part held by open orders.
   * A currency owed (a negative amount, on margin) is kept, with its negative value.
   */
  async listBalances() {
    const result = await this._private("private/user-balance");
    const rows = [];
    for (const account of result?.data ?? []) {
      for (const p of account.position_balances ?? []) {
        const amount = num(p.quantity);
        if (amount === 0) continue;
        const currency = String(p.instrument_name ?? "").toUpperCase();
        const cash = CASH.has(currency);
        const usd = p.market_value != null && p.market_value !== "" ? num(p.market_value) : cash ? amount : null;
        rows.push({ currency, amount, usd, reserved: num(p.reserved_qty), cash });
      }
    }
    return rows.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
  }
}
