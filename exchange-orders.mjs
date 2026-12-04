/**
 * exchange-orders.mjs — a limit order placed by hand on Kraken or Coinbase, from the
 * Portfolio page's Kraken and Coinbase tabs.
 *
 * Until 2026-12-03 a limit order could only be placed through a strategy (Strategies page,
 * Open Long / Open Short → Limit), with the strategy's own size. The asset rows on the
 * exchange tabs offered one thing, "→ USDC" at market. This is the missing piece: buy or sell
 * any amount of an asset at a price the owner names. The order then shows on the Portfolio's
 * Orders tab, where it was already possible to edit or cancel it.
 *
 * Rules:
 *   - The owner's click only (`confirm: "PLACE"`). Nothing here runs on a timer.
 *   - Spot only, nothing borrowed: a sale is refused above what is free on the exchange, a
 *     purchase above the free dollars. Both are read from the exchange at that moment, not
 *     taken from the page. Funds already tied up in other open orders are not free.
 *   - A price more than MAX_THROUGH_PCT through the market (a buy above it, a sale below it)
 *     is refused: it would fill at once, and that far off it is far more likely a slip of the
 *     finger than a wish. Anything less is allowed; `immediate` says it will fill at once.
 *   - Dollar pairs only (`<ASSET>-USD`), as the exchange clients trade them.
 *   - TRADER_DRY_RUN=1 places nothing.
 *   - Placing is recorded in the history. A later fill is NOT followed from here: this order
 *     belongs to no strategy, so nothing in the app watches it. The exchange's own history
 *     and the balance on the tab show the result.
 */

export const MAX_THROUGH_PCT = 5;
const DOLLARS = new Set(["USD", "USDC", "USDT", "ZUSD"]);
const NAMES = { kraken: "Kraken", coinbase: "Coinbase" };
const money = n => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 6 : 2 });
const trim = n => String(+Number(n).toFixed(8));

function ask(input) {
  const exchange = String(input.exchange ?? "").toLowerCase(), asset = String(input.asset ?? "").trim().toUpperCase();
  if (!NAMES[exchange]) throw new Error("Limit orders by hand are for Kraken and Coinbase.");
  if (!/^[A-Z0-9]{2,12}$/.test(asset)) throw new Error("Name the asset by its ticker, such as BTC or ETH.");
  if (DOLLARS.has(asset)) throw new Error(`${asset} is the dollar side: name the asset to buy or sell with it.`);
  return { exchange, asset, name: NAMES[exchange] };
}

async function clientFor(exchange, deps) {
  if (deps.client) return deps.client;
  const env = deps.env ?? process.env;
  if (exchange === "kraken") {
    if (!env.KRAKEN_API_KEY) throw new Error("Kraken is not set up. Add its API key in Settings.");
    return new (await import("./exchanges/kraken.mjs")).KrakenExchange(env.KRAKEN_API_KEY, env.KRAKEN_API_SECRET);
  }
  if (!env.COINBASE_API_KEY) throw new Error("Coinbase is not set up. Add its API key in Settings.");
  return new (await import("./exchanges/coinbase.mjs")).CoinbaseExchange(env.COINBASE_API_KEY, env.COINBASE_API_SECRET, env.COINBASE_API_PASSPHRASE);
}

/**
 * What is free to trade: the asset, and the dollars a purchase would be paid from.
 * Kraken: the extended balance says what is tied up in open orders; USD pairs are paid in USD.
 * Coinbase: an account's available balance already leaves out what is on hold; a USD pair
 * can be paid from USD or USDC.
 * → { base, quote, quote_words }
 */
export async function freeBalances(exchange, asset, client) {
  if (exchange === "kraken") {
    const base = asset === "BTC" ? "XBT" : asset;
    const pick = (bal, keys) => { for (const k of keys) if (bal[k] != null) return bal[k]; return null; };
    const num = v => (v == null ? 0 : typeof v === "object" ? Math.max(0, +(parseFloat(v.balance ?? "0") - parseFloat(v.hold_trade ?? "0")).toFixed(10)) : parseFloat(v));
    const bal = await client.balances();
    return { base: num(pick(bal, [`X${base}`, base, `Z${base}`, `${base}.F`])), quote: num(pick(bal, ["ZUSD", "USD"])), quote_words: "USD" };
  }
  const accounts = await client.listAccounts();
  const free = c => accounts.filter(a => a.currency === c).reduce((sum, a) => sum + (parseFloat(a.available_balance?.value ?? "0") || 0), 0);
  return { base: free(asset), quote: free("USD") + free("USDC"), quote_words: "USD + USDC" };
}

/** What the dialog shows before anything is placed: the price now and what is free. Reads only. */
export async function limitOrderInfo(input, deps = {}) {
  const { exchange, asset, name } = ask(input);
  const client = await clientFor(exchange, deps);
  const [mid, free] = await Promise.all([
    client.getMidPrice(asset).catch(() => { throw new Error(`${name} has no ${asset}-USD market, or its price could not be read.`); }),
    freeBalances(exchange, asset, client),
  ]);
  return { exchange, exchange_name: name, asset, mid, base_free: free.base, quote_free: free.quote, quote_words: free.quote_words, max_through_pct: MAX_THROUGH_PCT, dry_run: (deps.env ?? process.env).TRADER_DRY_RUN === "1" };
}

/** How far a price is through the market, in percent: above it for a buy, below it for a sale. Negative when it rests. */
export const throughPct = (side, price, mid) => (side === "buy" ? price / mid - 1 : 1 - price / mid) * 100;

/** The order id out of either exchange's answer, or the reason it was refused. */
export function readPlaced(exchange, result) {
  if (exchange === "kraken") {
    const id = result?.txid?.[0];
    return id ? { id: String(id) } : { error: "Kraken did not return an order id." };
  }
  if (result?.success === false || result?.error_response) return { error: String(result?.error_response?.message || result?.error_response?.preview_failure_reason || result?.error_response?.error || result?.failure_reason || "Coinbase refused the order.") };
  const id = result?.success_response?.order_id ?? result?.order_id;
  return id ? { id: String(id) } : { error: "Coinbase did not return an order id." };
}

/**
 * Place it.  { exchange, asset, side, amount, price, confirm: "PLACE" }
 * → { id, words, immediate }
 */
export async function placeLimitOrder(input, deps = {}) {
  const { exchange, asset, name } = ask(input);
  if (input.confirm !== "PLACE") throw new Error("Not confirmed.");
  if ((deps.env ?? process.env).TRADER_DRY_RUN === "1") throw new Error("The app is running in dry-run mode: no order is placed.");
  const side = input.side === "buy" || input.side === "sell" ? input.side : null;
  if (!side) throw new Error("An order is a buy or a sell.");
  const amount = Number(input.amount), price = Number(input.price);
  if (!(amount > 0) || !Number.isFinite(amount)) throw new Error("Enter an amount above zero.");
  if (!(price > 0) || !Number.isFinite(price)) throw new Error("Enter a price above zero.");

  const client = await clientFor(exchange, deps);
  // Read again now: what the dialog showed a minute ago is not what is signed for.
  const [mid, free] = await Promise.all([
    client.getMidPrice(asset).catch(() => { throw new Error(`${name} has no ${asset}-USD market, or its price could not be read. Nothing was placed.`); }),
    freeBalances(exchange, asset, client),
  ]);
  const through = throughPct(side, price, mid);
  if (through > MAX_THROUGH_PCT) throw new Error(`${money(price)} is ${through.toFixed(1)}% ${side === "buy" ? "above" : "below"} the market (${money(mid)}): it would fill at once at a bad price. Nothing was placed. To trade now, use a price within ${MAX_THROUGH_PCT}% of the market.`);
  if (side === "sell" && amount > free.base * (1 + 1e-9)) throw new Error(`Only ${trim(free.base)} ${asset} is free on ${name}${free.base === 0 ? "" : " (the rest may be in other open orders)"}. Nothing was placed.`);
  if (side === "buy" && amount * price > free.quote * (1 + 1e-9)) throw new Error(`This order needs ${money(amount * price)} and ${money(free.quote)} (${free.quote_words}) is free on ${name}. Nothing was placed.`);

  let result;
  try { result = await client.placeLimitOrder(asset, side, amount, price); }
  catch (e) { throw new Error(`${name} refused the order: ${String(e?.message ?? e).replace(/^Kraken API:\s*/, "").slice(0, 200)}. Nothing was placed.`); }
  const placed = readPlaced(exchange, result);
  if (placed.error) throw new Error(`${name} refused the order: ${placed.error} Nothing was placed.`);

  const words = `LIMIT ORDER PLACED: ${side === "buy" ? "BUY" : "SELL"} ${trim(amount)} ${asset} @ ${money(price)} on ${name} [manual]`;
  try { (deps.db ?? await import("./db.mjs")).insertTrade({ strategy_id: "manual", action: words, asset, size: amount, price, leverage: 1, pnl: null, result: { exchange, orderId: placed.id, side, marketAtPlacing: mid } }); }
  catch (e) { console.error("[exchange-orders] could not record the order:", e.message); }
  return { id: placed.id, words, immediate: through >= 0 };
}
