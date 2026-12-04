/**
 * trade-import.mjs — the owner's whole trade history from Kraken, Coinbase, Schwab and Crypto.com. Reads only.
 *
 * Each reader returns plain fills (see fifo.mjs). Dollars and dollar stablecoins are cash: they are
 * the price of a trade, not something with a cost of its own.
 */
const CASH = new Set(["USD", "USDC", "USDT", "PYUSD", "USDG"]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Kraken: the ledger is the one record that has trades, instant buys and rewards ────────────

export function krakenAsset(code) {
  let a = String(code).replace(/\.[A-Z]$/, "").replace(/\d+\.S$/, "").replace(/\.S$/, "");
  if (a.length === 4 && /^[XZ]/.test(a)) a = a.slice(1);
  return a === "XBT" ? "BTC" : a === "XDG" ? "DOGE" : a === "ETH2" ? "ETH" : a;
}

/** Ledger entries → fills. The two sides of a trade share a refid. */
export function krakenFills(entries) {
  const groups = new Map(), out = [];
  for (const e of entries) {
    const asset = krakenAsset(e.asset), amount = Number(e.amount), fee = Number(e.fee ?? 0), ms = Math.round(e.time * 1000);
    if (["trade", "spend", "receive"].includes(e.type)) {
      (groups.get(e.refid) ?? groups.set(e.refid, []).get(e.refid)).push({ id: e.id, asset, amount, fee, ms });
    } else if ((e.type === "staking" || (e.type === "earn" && e.subtype === "reward")) && amount > 0) {
      const dollars = CASH.has(asset);
      out.push({ venue: "kraken", id: e.id, ms, asset, side: "buy", qty: amount - fee, usd: dollars ? amount - fee : null, fee_usd: 0, kind: dollars ? "income" : "reward" });
    } else if ((e.type === "margin" || e.type === "rollover") && CASH.has(asset) && (amount || fee)) {
      // A result only when money was made or lost; a rollover, or a fee on its own, is a financing cost
      out.push({ venue: "kraken", id: e.id, ms, asset: "margin", side: "sell", qty: 1, usd: amount - fee, fee_usd: 0, kind: e.type === "margin" && amount ? "margin" : "fee" });
    }
  }
  for (const [refid, legs] of groups) {
    const cash = legs.filter(l => CASH.has(l.asset)), coins = legs.filter(l => !CASH.has(l.asset));
    // Worth in dollars is known only when exactly one coin was traded for cash
    const usd = coins.length === 1 && cash.length ? Math.abs(cash.reduce((s, l) => s + l.amount, 0)) : null;
    const cashFee = cash.reduce((s, l) => s + l.fee, 0);
    for (const l of coins) {
      const buy = l.amount > 0;
      const qty = buy ? l.amount - l.fee : -l.amount + l.fee;        // a fee taken in the coin changes how much moved
      if (qty > 0) out.push({ venue: "kraken", id: `${refid}:${l.asset}`, ms: l.ms, asset: l.asset, side: buy ? "buy" : "sell", qty, usd, fee_usd: coins.length === 1 ? cashFee : 0, kind: "trade" });
    }
  }
  return out;
}

export async function readKraken({ request, pause = sleep, progress = () => {} }) {
  const entries = [];
  for (let ofs = 0, count = 1; ofs < count; ofs += 50) {
    let page;
    for (let attempt = 0; ; attempt++) {
      try { page = await request("/0/private/Ledgers", { ofs: String(ofs) }); break; }
      catch (e) { if (!/rate limit/i.test(e.message) || attempt >= 8) throw e; await pause(10_000); }
    }
    count = Number(page.count);
    const got = Object.entries(page.ledger ?? {});
    if (!got.length) break;
    entries.push(...got.map(([id, e]) => ({ id, ...e })));
    progress(`Kraken: ${entries.length} of ${count} ledger entries`);
    await pause(3000);                                               // Kraken counts these calls heavily
  }
  return krakenFills(entries);
}

// ── Coinbase: Advanced Trade fills, plus the account feed for simple buys, converts and rewards ─

export function coinbaseAdvanced(f) {
  const [asset, quote] = String(f.product_id).split("-");
  if (CASH.has(asset)) return null;
  const price = Number(f.price), size = Number(f.size);
  const qty = f.size_in_quote ? size / price : size;
  return { venue: "coinbase", id: String(f.entry_id ?? f.trade_id), ms: Date.parse(f.trade_time), asset, side: f.side === "BUY" ? "buy" : "sell", qty,
    usd: CASH.has(quote) ? qty * price : null, fee_usd: CASH.has(quote) ? Number(f.commission ?? 0) : 0, kind: "trade" };
}

const CB_TYPES = { buy: "trade", sell: "trade", trade: "convert", fiat_buy: "trade", fiat_sell: "trade", staking_reward: "reward", inflation_reward: "reward", interest: "reward", earn_payout: "reward" };

export function coinbaseTransaction(t) {
  const kind = CB_TYPES[t.type], asset = t.amount?.currency, amount = Number(t.amount?.amount);
  if (!kind || !asset || !amount || (t.status && t.status !== "completed")) return null;
  if (CASH.has(asset) && !(kind === "reward" && amount > 0)) return null;
  // native_amount is what Coinbase says it was worth in the account's currency at the time, fees included
  const usd = t.native_amount?.currency === "USD" ? Math.abs(Number(t.native_amount.amount)) : null;
  // A reward paid in dollars is income, not something with a cost of its own
  return { venue: "coinbase", id: t.id, ms: Date.parse(t.created_at), asset, side: amount > 0 ? "buy" : "sell", qty: Math.abs(amount), usd, fee_usd: 0, kind: CASH.has(asset) ? "income" : kind };
}

export async function readCoinbase({ get, progress = () => {} }) {
  const out = [];
  let cursor = "", seen = 0;
  do {
    const page = await get(`/api/v3/brokerage/orders/historical/fills?limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    const fills = page.fills ?? [];
    seen += fills.length;
    out.push(...fills.map(coinbaseAdvanced).filter(Boolean));
    cursor = fills.length ? page.cursor ?? "" : "";
    progress(`Coinbase: ${seen} Advanced Trade fills`);
  } while (cursor);
  const all = async path => {
    const rows = [];
    for (let next = path; next;) { const page = await get(next); rows.push(...(page.data ?? [])); next = page.pagination?.next_uri || null; }
    return rows;
  };
  const accounts = await all("/v2/accounts?limit=100");
  for (const [i, a] of accounts.entries()) {
    out.push(...(await all(`/v2/accounts/${a.id}/transactions?limit=100`)).map(coinbaseTransaction).filter(Boolean));
    progress(`Coinbase: account ${i + 1} of ${accounts.length}`);
  }
  return out;
}

// ── Schwab: transactions, asked for a year at a time ──────────────────────────────────────────

export function schwabFills(t) {
  const items = (t.transferItems ?? []).filter(i => i.instrument && i.instrument.assetType !== "CURRENCY" && !i.feeType);
  const fees = (t.transferItems ?? []).filter(i => i.feeType).reduce((s, i) => s + Math.abs(Number(i.cost ?? i.amount ?? 0)), 0);
  const ms = Date.parse(t.tradeDate ?? t.time), what = String(t.description ?? "");
  return items.flatMap((i, n) => {
    const amount = Number(i.amount), cost = Math.abs(Number(i.cost ?? 0)), type = i.instrument.assetType;
    if (!amount || type === "CASH_EQUIVALENT") return [];
    const row = { venue: "schwab", id: `${t.activityId}:${n}`, ms, asset: i.instrument.symbol, side: amount > 0 ? "buy" : "sell", qty: Math.abs(amount),
      usd: cost, fee_usd: items.length === 1 ? fees : fees / items.length, effect: i.positionEffect ?? null, kind: "trade" };
    if (t.type === "TRADE") return [row];
    // An option that expired, was assigned or exercised is closed for nothing
    if (type === "OPTION" && /expiration|assignment|exercise/i.test(what)) return [{ ...row, usd: 0, effect: "CLOSING" }];
    // Splits, name changes, spin-offs: what the shares cost can no longer be followed here
    if (type !== "OPTION" && /split|name change|cusip|exchange|spin|rounding/i.test(what)) return [{ ...row, usd: null, effect: null, kind: "corporate" }];
    return i.positionEffect ? [row] : [];                              // otherwise shares moved in or out, not traded
  });
}

export async function readSchwab({ accounts, transactions, now = Date.now(), years = 15, progress = () => {} }) {
  const out = [], YEAR = 364 * 86_400_000, notes = [];
  for (const { hashValue } of await accounts()) {
    for (let n = 0; n < years; n++) {
      const end = new Date(now - n * YEAR), start = new Date(now - (n + 1) * YEAR);
      let rows;
      try { rows = [...await transactions(hashValue, start, end, "TRADE") ?? [], ...await transactions(hashValue, start, end, "RECEIVE_AND_DELIVER") ?? []]; }
      catch (e) {
        if (n === 0) throw e;
        notes.push(`Schwab gave nothing before ${end.toISOString().slice(0, 10)}: ${String(e.message).slice(0, 120)}`);
        break;
      }
      out.push(...rows.flatMap(schwabFills));
      progress(`Schwab: back to ${start.toISOString().slice(0, 10)}, ${out.length} trades`);
    }
  }
  return Object.assign(out, { notes });
}

// ── Crypto.com: its trade list, a day at a time, as far back as it keeps (about six months) ───

export function cryptocomFill(t) {
  const [asset, quote] = String(t.instrument_name).split("_");
  if (!quote || CASH.has(asset)) return null;
  const qty = Number(t.traded_quantity), price = Number(t.traded_price), fee = Math.abs(Number(t.fees ?? 0)), dollars = CASH.has(quote);
  const buy = t.side === "BUY";
  // A fee taken in the coin changes how much arrived; one in dollars changes what it cost
  const inCoin = t.fee_instrument_name === asset ? fee : 0;
  return { venue: "cryptocom", id: String(t.trade_id), ms: Number(t.create_time), asset, side: buy ? "buy" : "sell", qty: buy ? qty - inCoin : qty + inCoin,
    usd: dollars ? qty * price : null, fee_usd: dollars && CASH.has(t.fee_instrument_name) ? fee : 0, kind: "trade" };
}

export async function readCryptocom({ request, now = Date.now(), days = 183, pause = sleep, progress = () => {} }) {
  const DAY = 86_400_000, out = new Map(), notes = [];
  const window = async (from, to) => {
    const rows = (await request("private/get-trades", { start_time: from, end_time: to, limit: 100 }))?.data ?? [];
    await pause(1100);
    // A full page may have left some out: halve the time and ask again
    if (rows.length >= 100 && to - from > 1000) { const mid = Math.floor((from + to) / 2); await window(from, mid); await window(mid, to); return; }
    for (const t of rows) { const f = cryptocomFill(t); if (f) out.set(f.id, f); }
  };
  for (let n = 0; n < days; n++) {
    try { await window(now - (n + 1) * DAY, now - n * DAY); }
    catch (e) {
      if (n === 0) throw e;
      notes.push(`Crypto.com gave nothing older than ${n} days: ${String(e.message).slice(0, 120)}`);
      break;
    }
    if (n % 15 === 0) progress(`Crypto.com: ${n} days back, ${out.size} trades`);
  }
  return Object.assign([...out.values()], { notes });
}

// ── Running it ────────────────────────────────────────────────────────────────────────────────

async function reader(venue, env, progress) {
  if (venue === "kraken") {
    if (!env.KRAKEN_API_KEY) return null;
    const { krakenRequest } = await import("./exchanges/kraken.mjs");
    return readKraken({ progress, request: (path, params) => krakenRequest(env.KRAKEN_API_KEY, env.KRAKEN_API_SECRET, path, params) });
  }
  if (venue === "coinbase") {
    if (!env.COINBASE_API_KEY) return null;
    const { CoinbaseExchange } = await import("./exchanges/coinbase.mjs");
    const cb = new CoinbaseExchange(env.COINBASE_API_KEY, env.COINBASE_API_SECRET, env.COINBASE_API_PASSPHRASE);
    return readCoinbase({ progress, get: path => cb._request("GET", path) });
  }
  if (venue === "cryptocom") {
    if (!env.CRYPTOCOM_API_KEY) return null;
    const { CryptoComExchange } = await import("./exchanges/cryptocom.mjs");
    const cdc = new CryptoComExchange(env.CRYPTOCOM_API_KEY, env.CRYPTOCOM_API_SECRET);
    return readCryptocom({ progress, request: (method, params) => cdc._private(method, params) });
  }
  if (!env.SCHWAB_API_KEY) return null;
  const { SchwabClient } = await import("./exchanges/schwab.mjs");
  const s = new SchwabClient(env.SCHWAB_API_KEY, env.SCHWAB_APP_SECRET);
  if (!s.isAuthorized()) throw new Error("Schwab is not signed in (Settings).");
  return readSchwab({ progress, accounts: () => s.getAccountNumbers(), transactions: (hash, from, to, type) => s.getTransactions(hash, from, to, type) });
}

export const IMPORT_VENUES = ["kraken", "coinbase", "schwab", "cryptocom"];
let job = null;

export const importStatus = () => job;

/** Import every connected exchange. One run at a time; each exchange succeeds or fails on its own. */
export async function importTrades({ env = process.env, read = reader, save = null, venues = IMPORT_VENUES } = {}) {
  if (job?.running) return job;
  const store = save ?? (await import("./db.mjs")).saveExchangeFills;
  const run = job = { running: true, progress: "Starting…", results: {} };
  for (const venue of IMPORT_VENUES.filter(v => venues.includes(v))) {
    try {
      const fills = await read(venue, env, text => { run.progress = text; });
      run.results[venue] = fills ? { ok: true, read: fills.length, added: store(fills), notes: fills.notes ?? [] } : { ok: false, error: "Not connected" };
    } catch (e) {
      run.results[venue] = { ok: false, error: String(e.message).split("\n")[0].slice(0, 200) };
    }
  }
  run.running = false;
  run.progress = "Done";
  return run;
}
