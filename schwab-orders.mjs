/**
 * schwab-orders.mjs — orders placed by hand from the Dashboard's Schwab tab: shares (market or
 * limit) and single options (the four instructions, limit only).
 *
 * Rules:
 *   - The owner's click only (`confirm: "PLACE"`). Nothing here runs on a timer.
 *   - `previewOrder` sends nothing; `placeOrder` reads and checks everything again.
 *   - Shares: never sold short (a sale is capped at what is held).
 *   - Options: limit only. Closing is capped at what is held on that side.
 *   - A limit far through the market is refused as a likely slip.
 *   - TRADER_DRY_RUN=1 places nothing.
 *   - "Sent" is not "filled": Schwab can still reject an accepted order. Fills are not followed.
 */
const STOCK = ["BUY", "SELL"];
export const OPTION_ACTIONS = ["BUY_TO_OPEN", "SELL_TO_OPEN", "BUY_TO_CLOSE", "SELL_TO_CLOSE"];
const OCC = /^([A-Z.$ ]{6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;
const money = n => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const words = s => s.toLowerCase().replace(/_/g, " ");

export function parseOption(symbol) {
  const m = OCC.exec(symbol ?? "");
  return m && { underlying: m[1].trim(), expiry: `20${m[2]}-${m[3]}-${m[4]}`, type: m[5] === "C" ? "CALL" : "PUT", strike: Number(m[6]) / 1000 };
}

async function account(client, env) {
  const hash = env.SCHWAB_ACCOUNT_HASH || (await client.getAccountNumbers())?.[0]?.hashValue;
  if (!hash) throw new Error("No Schwab account found.");
  const acct = (await client.getAccount(hash))?.securitiesAccount;
  if (!acct) throw new Error("The Schwab account could not be read.");
  return { hash, number: String(acct.accountNumber ?? "").slice(-4), positions: acct.positions ?? [] };
}

const heldOf = (positions, symbol) => {
  const p = positions.find(x => x.instrument?.symbol === symbol);
  return { long: Number(p?.longQuantity ?? 0), short: Number(p?.shortQuantity ?? 0) };
};

async function quoteOf(client, symbol) {
  const q = await client.getQuote(symbol);
  return { bid: Number(q?.bidPrice ?? 0), ask: Number(q?.askPrice ?? 0), last: Number(q?.lastPrice || q?.mark || q?.closePrice || 0) };
}

/** What the dialog shows for a symbol. Reads only. */
export async function symbolInfo(symbol, { client, env = process.env }) {
  const s = String(symbol ?? "").toUpperCase();
  if (!parseOption(s) && !/^[A-Z][A-Z0-9.]{0,9}$/.test(s)) throw new Error("Enter a ticker.");
  const [q, a] = await Promise.all([quoteOf(client, s), account(client, env)]);
  if (!q.last && !q.bid && !q.ask) throw new Error(`Schwab has no quote for ${s}.`);
  return { symbol: s, ...q, held: heldOf(a.positions, s), account: a.number };
}

/** Check an order and build it. → { hash, order, summary, warnings, account }. Sends nothing. */
export async function previewOrder(input, { client, env = process.env }) {
  const symbol = String(input.symbol ?? "").toUpperCase(), option = parseOption(symbol);
  const action = String(input.action ?? "");
  if (!(option ? OPTION_ACTIONS : STOCK).includes(action)) throw new Error("Choose what to do.");
  if (!option && !/^[A-Z][A-Z0-9.]{0,9}$/.test(symbol)) throw new Error("Enter a ticker.");
  const type = option ? "LIMIT" : input.type === "LIMIT" ? "LIMIT" : "MARKET";
  const quantity = Number(input.quantity);
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error(`Enter a whole number of ${option ? "contracts" : "shares"}.`);
  const duration = type === "LIMIT" && input.duration === "GOOD_TILL_CANCEL" ? "GOOD_TILL_CANCEL" : "DAY";
  const price = type === "LIMIT" ? Math.round(Number(input.price) * 100) / 100 : null;
  if (type === "LIMIT" && !(price > 0)) throw new Error("Enter a limit price.");

  const [q, a] = await Promise.all([quoteOf(client, symbol), account(client, env)]);
  const held = heldOf(a.positions, symbol), buy = action.startsWith("BUY"), warnings = [];
  const have = action === "SELL" || action === "SELL_TO_CLOSE" ? held.long : action === "BUY_TO_CLOSE" ? held.short : null;
  if (have != null && quantity > have) throw new Error(`You hold ${have} to ${action === "BUY_TO_CLOSE" ? "buy back" : "sell"} in account …${a.number}.`);
  if (type === "LIMIT") {
    const ref = buy ? q.ask || q.last : q.bid || q.last;
    const slack = option ? 0.25 : 0.05, extra = option ? 0.05 : 0;
    if (ref > 0 && (buy ? price > ref * (1 + slack) + extra : price < ref * (1 - slack) - extra)) {
      throw new Error(`${money(price)} is far ${buy ? "above" : "below"} the market (${money(ref)}). Check the price.`);
    }
    if (!(ref > 0)) warnings.push("Schwab gave no price, so the limit could not be checked.");
  } else warnings.push("A market order fills at whatever price is there when it arrives.");

  if (action === "SELL_TO_OPEN") {
    const shares = heldOf(a.positions, option.underlying).long, need = quantity * 100;
    warnings.push(option.type === "CALL"
      ? (shares >= need ? `Covered by ${shares} ${option.underlying} shares, unless other calls already use them.` : `NOT covered: you hold ${shares} ${option.underlying} shares and these calls are for ${need}. The loss has no upper limit.`)
      : `If assigned you buy ${need} ${option.underlying} at ${money(option.strike)}: ${money(option.strike * need)}.`);
  }
  const what = option ? `${option.underlying} ${option.expiry} ${money(option.strike)} ${option.type}` : symbol;
  const total = (price ?? (buy ? q.ask || q.last : q.bid || q.last)) * quantity * (option ? 100 : 1);
  const summary = `${words(action).toUpperCase()} ${quantity} ${option ? "contract(s) " : ""}${what} ${type === "LIMIT" ? `limit ${money(price)}` : "at market"}, ${duration === "DAY" ? "today only" : "good till cancelled"}. About ${money(total)} ${buy ? "to pay" : "to receive"}, before fees. Account …${a.number}.`;
  const order = {
    orderType: type, session: "NORMAL", duration, orderStrategyType: "SINGLE", ...(price ? { price } : {}),
    orderLegCollection: [{ instruction: action, quantity, instrument: { symbol, assetType: option ? "OPTION" : "EQUITY" } }],
  };
  return { hash: a.hash, order, summary, warnings, account: a.number, symbol, quantity, price };
}

export async function placeOrder(input, deps) {
  const env = deps.env ?? process.env;
  if (input.confirm !== "PLACE") throw new Error("Not confirmed.");
  if (env.TRADER_DRY_RUN === "1") throw new Error("Dry-run mode: no order is placed.");
  const p = await previewOrder(input, { ...deps, env });
  try { await deps.client.placeOrder(p.hash, p.order); }
  catch (e) { throw new Error(`Schwab refused or did not answer: ${String(e.message).slice(0, 200)}. Check Schwab before trying again.`); }
  try {
    (deps.db ?? await import("./db.mjs")).insertTrade({ strategy_id: "manual", action: `SCHWAB ORDER SENT: ${p.summary} [manual]`, asset: p.symbol, size: p.quantity, price: p.price, leverage: 1, pnl: null, result: { exchange: "schwab", order: p.order } });
  } catch (e) { console.error("[schwab-orders] could not record the order:", e.message); }
  return { summary: p.summary };
}
