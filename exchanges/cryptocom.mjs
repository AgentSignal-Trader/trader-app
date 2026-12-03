/**
 * exchanges/cryptocom.mjs
 * Crypto.com Exchange (the Exchange account, not the phone App): READ ONLY.
 *
 * Env: CRYPTOCOM_API_KEY, CRYPTOCOM_API_SECRET
 *
 * This reads what the account holds and nothing else. It has no order, cancel,
 * transfer or withdraw call, so a key made with "read" permission only is enough,
 * and is what the owner should make. It is not an exchange a strategy can trade on
 * yet: there is no `placeMarketOrder` here on purpose.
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

const BASE = "https://api.crypto.com/exchange/v1/";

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
    this._id = 0;
  }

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
