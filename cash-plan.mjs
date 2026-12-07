/**
 * cash-plan.mjs — "Move to cash": what is held everywhere, and what leaving each thing would take.
 *
 * READ ONLY. Nothing here signs, sells, cancels or moves anything. It answers:
 *   - what do I hold, by venue and wallet, and what is it worth;
 *   - what is already cash;
 *   - for everything else, the step that turns it into cash, who has to act
 *     (the app alone, me with a click, me on my phone, or not from here at all);
 *   - whether the app can do that step today (most cannot yet, and it says so);
 *   - what cannot be judged from here (no price, thin markets, lock-ups, market hours).
 *
 * "Cash" here means US dollars or a dollar stablecoin wherever it already sits.
 * Moving dollars between venues or to a bank is not part of this plan.
 *
 * The costs are ASSUMPTIONS at ordinary retail rates (COST), not quotes, and
 * price impact is never estimated: a plan built from them is a rough floor on
 * what leaves, not a promise of what arrives.
 */

import { WALLETS_CSS } from "./wallets-page.mjs";

/** Dollars and dollar stablecoins, by the symbols the venues use. */
export const CASH_SYMBOLS = new Set(["USD", "ZUSD", "USDC", "USDT", "USDG", "DAI", "USDS", "PYUSD", "USDC.E", "USDBC"]);
/** On-chain assets with deep enough markets that selling an ordinary holding should not move the price. */
const DEEP = new Set(["ETH", "WETH", "WBTC", "CBBTC", "BTC", "CBETH", "WSTETH", "STETH"]);
/** Above this, selling a thinly traded token on chain is flagged: its price impact is not estimated. */
export const THIN_FLAG_USD = 500;

/** Rough cost of each kind of exit, as a share of the amount. Assumptions, not quotes. */
export const COST = {
  hyperliquid: 0.00045,     // taker fee on a market close
  kraken: 0.004,            // taker fee at the lowest volume tier
  coinbase: 0.006,          // Advanced Trade taker fee at a low tier
  schwab: 0,                // commission-free stock and ETF sales
  swap: 0.003,              // a typical pool fee; price impact comes on top and is not estimated
  lp: 0.003,                // removing liquidity is only gas; the two tokens then have to be swapped
};

const WHO = {
  app: "The app, at once",
  click: "You click, the app signs",
  phone: "You approve on your other device",
  password: "You enter the vault password",
  elsewhere: "Not from here",
};

/** Pure. Who has to act for a source, from how it signs and what the owner allowed. */
export function whoActs(source) {
  if (source.signs === "none") return "elsewhere";
  if (source.signs === "phone") return "phone";
  if (source.signs === "password") return source.role === "automated" ? "app" : "password";
  if (source.signs === "api" || source.signs === "agent") return "app";
  return source.role === "automated" ? "app" : "click";          // a key the app holds
}

/** Pure. The step that turns one holding into cash, and what stands in its way. */
export function stepFor(source, item) {
  const who = whoActs(source);
  const sym = String(item.asset ?? "").toUpperCase();
  const value = item.value_usd;
  const base = { who, who_text: WHO[who], cost_usd: 0, built: false, flags: [] };
  if (item.type === "cash") return { ...base, action: "Already cash", built: true, done: true };
  if (value == null) base.flags.push("No price: its value and what it would fetch are unknown");
  const cost = rate => (value != null ? value * rate : 0);

  if (item.type === "order") return { ...base, action: `Cancel the resting order${item.detail ? ` (${item.detail})` : ""}`, built: source.venue === "Hyperliquid", note: source.venue === "Hyperliquid" ? "From Dashboard → Orders" : null };
  if (item.type === "perp") return { ...base, action: `Close the ${item.detail ?? "position"} at market`, built: true, cost_usd: cost(COST.hyperliquid), note: "From the Positions page" };

  if (source.kind === "exchange") {
    const rate = COST[source.venue.toLowerCase()] ?? 0.005;
    const s = { ...base, action: `Sell ${sym} for dollars at market`, cost_usd: cost(rate), note: source.signs === "none" ? "The app only reads this exchange: sell it there" : "The app can reach this exchange; a one-step sell is not built yet" };
    if (item.type === "staked") { s.action = `Unstake ${sym}, then sell`; s.flags.push("Staked: unstaking can take days before it can be sold"); }
    return s;
  }
  if (source.kind === "brokerage") {
    // Market hours are a fact about every row here, not a warning about this one: a note, not a flag.
    return { ...base, action: item.type === "option" ? `Close the ${sym} option position` : `Sell ${sym} at market`, cost_usd: cost(COST.schwab), note: "Only while the stock market is open. Selling at this brokerage from the app is not built yet" };
  }
  // On chain
  if (who === "elsewhere") base.flags.push("Watched only: the app holds no key for this wallet, so this has to be done in its own wallet app");
  if (item.type === "lp" && (item.kind === "lp-cl" || item.kind === "lp-thor")) {
    return { ...base, action: "Remove the liquidity, then swap both tokens to USDC", cost_usd: cost(COST.lp), note: `Removing it is not built: use ${item.kind === "lp-cl" ? "Osmosis" : "THORChain"}'s own app`, flags: [...base.flags, ...(item.thin ? ["One side is thinly traded: its price impact is not estimated"] : [])] };
  }
  if (item.kind === "bonded" && item.chain === "THORChain") return { ...base, action: `Unbond ${sym} from the node, then swap to USDC`, cost_usd: cost(COST.swap), note: "Not built: unbonding depends on the node's own timing", flags: [...base.flags, "Bonded: it cannot be taken out whenever you like"] };
  if (item.type === "lp") {
    return { ...base, action: "Remove the liquidity, then swap both tokens to USDC", cost_usd: cost(COST.lp), note: "Removing the liquidity is built (Yield, Manage position). Swapping the two tokens to USDC is not built yet", flags: [...base.flags, ...(item.thin ? ["One side is thinly traded: its price impact is not estimated"] : [])] };
  }
  if (item.type === "staked") return { ...base, action: `Unstake ${sym}, then swap to USDC`, cost_usd: cost(COST.swap), note: "Unstaking is not built yet", flags: [...base.flags, item.unbonding_days ? `Staked: ${item.unbonding_days} days to unstake before it can be sold` : "Staked: there may be a waiting period"] };
  if (item.type === "vault") return { ...base, action: `Withdraw from the ${sym} vault, then swap to USDC`, cost_usd: cost(COST.swap), note: "Not built yet" };
  const s = { ...base, action: `Swap ${sym} to USDC`, cost_usd: cost(COST.swap), note: "Swapping from the app is not built yet" };
  if (item.type === "native") s.note = "Keep a little back to pay network fees. " + s.note;
  if (!DEEP.has(sym) && value != null && value >= THIN_FLAG_USD) s.flags.push("Thinly traded: selling this much may move the price, and that is not estimated");
  return s;
}

/**
 * Pure. The whole plan from what each source holds.
 * sources: [{ id, venue, name, kind, signs, role, error?, note?, hidden?, items: [{ asset, amount, value_usd, type, detail?, chain? }] }]
 */
export function buildPlan(sources) {
  const groups = sources.map(src => {
    const rows = (src.items ?? []).map(item => ({ ...item, step: stepFor(src, item) })).sort((a, b) => (b.value_usd ?? -1) - (a.value_usd ?? -1));
    const sum = f => rows.reduce((s, r) => s + (f(r) ?? 0), 0);
    const total = sum(r => r.value_usd), cash = sum(r => r.step.done ? r.value_usd : 0), cost = sum(r => r.step.cost_usd);
    return { id: src.id, venue: src.venue, name: src.name, kind: src.kind, role: src.role ?? null, who: whoActs(src), who_text: WHO[whoActs(src)], error: src.error ?? null, note: src.note ?? null, hidden: src.hidden ?? null, rows, total, cash, to_convert: total - cash, cost, proceeds: total - cost };
  }).sort((a, b) => b.total - a.total);

  const all = groups.flatMap(g => g.rows.map(r => ({ g, r })));
  const moving = all.filter(x => !x.r.step.done);
  const sumV = xs => xs.reduce((s, x) => s + (x.r.value_usd ?? 0), 0);
  const byWho = {};
  for (const k of Object.keys(WHO)) { const xs = moving.filter(x => x.r.step.who === k); byWho[k] = { label: WHO[k], steps: xs.length, value: sumV(xs) }; }
  const total = groups.reduce((s, g) => s + g.total, 0), cash = groups.reduce((s, g) => s + g.cash, 0), cost = groups.reduce((s, g) => s + g.cost, 0);
  const flagged = moving.filter(x => x.r.step.flags.length);
  return {
    groups,
    totals: {
      total, cash, to_convert: total - cash, cost, proceeds: total - cost,
      steps: moving.length,
      built: { steps: moving.filter(x => x.r.step.built).length, value: sumV(moving.filter(x => x.r.step.built)) },
      not_built: { steps: moving.filter(x => !x.r.step.built).length, value: sumV(moving.filter(x => !x.r.step.built)) },
      by_who: byWho,
      flagged: { steps: flagged.length, value: sumV(flagged) },
      unpriced: moving.filter(x => x.r.value_usd == null).length,
    },
    errors: groups.filter(g => g.error).map(g => `${g.venue}${g.name && g.name !== g.venue ? " (" + g.name + ")" : ""}: ${g.error}`),
  };
}

// ── Reading what is held ─────────────────────────────────────────────────────

const lower = s => String(s ?? "").toLowerCase();
const settle = async (label, fn) => { try { return await fn(); } catch (e) { return { error: String(e?.message ?? e).split("\n")[0].slice(0, 200), label }; } };
const hlInfo = body => fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json());

/** Everything the app can see, as sources for buildPlan. Each venue fails on its own. */
export async function gatherSources({ env = process.env } = {}) {
  const sources = [];
  const { walletBook, readEntries } = await import("./wallet-book.mjs");
  const book = walletBook({ env });

  // Hyperliquid: the account the app trades
  const trading = book.find(e => e.is_trading);
  const hlAccount = trading ? (trading.trades_for ?? trading.address) : null;
  if (hlAccount) {
    const src = { id: "hyperliquid", venue: "Hyperliquid", name: `Trading account ${hlAccount.slice(0, 6)}…${hlAccount.slice(-4)}`, kind: "hyperliquid", signs: trading.kind === "hl_agent" ? "agent" : trading.kind === "fast_vault" ? "password" : "key", role: trading.role, items: [] };
    const got = await settle("Hyperliquid", async () => {
      const [perp, spot, orders] = await Promise.all([hlInfo({ type: "clearinghouseState", user: hlAccount }), hlInfo({ type: "spotClearinghouseState", user: hlAccount }), hlInfo({ type: "frontendOpenOrders", user: hlAccount })]);
      for (const b of spot?.balances ?? []) {
        const total = parseFloat(b.total);
        if (!(total > 0.005)) continue;
        if (CASH_SYMBOLS.has(String(b.coin).toUpperCase())) src.items.push({ asset: b.coin, amount: total, value_usd: total, type: "cash", detail: parseFloat(b.hold) > 0 ? `$${(+b.hold).toFixed(2)} held for open orders` : null });
        else src.items.push({ asset: b.coin, amount: total, value_usd: null, type: "spot" });
      }
      for (const p of perp?.assetPositions ?? []) {
        const x = p.position, size = parseFloat(x.szi);
        src.items.push({ asset: x.coin, amount: Math.abs(size), value_usd: parseFloat(x.marginUsed) + parseFloat(x.unrealizedPnl), type: "perp", detail: `${size > 0 ? "long" : "short"} ${Math.abs(size)} ${x.coin}` });
      }
      for (const o of orders ?? []) src.items.push({ asset: o.coin, amount: parseFloat(o.sz), value_usd: 0, type: "order", detail: `${o.side === "B" ? "buy" : "sell"} ${o.sz} ${o.coin} @ ${o.limitPx}` });
    });
    if (got?.error) src.error = got.error;
    sources.push(src);
  }

  // Kraken
  if (env.KRAKEN_API_KEY && env.KRAKEN_API_SECRET) {
    const src = { id: "kraken", venue: "Kraken", name: "Kraken", kind: "exchange", signs: "api", role: "automated", items: [] };
    const got = await settle("Kraken", async () => {
      const { KrakenExchange } = await import("./exchanges/kraken.mjs");
      const kr = new KrakenExchange(env.KRAKEN_API_KEY, env.KRAKEN_API_SECRET);
      for (const [key, val] of Object.entries(await kr._balance() ?? {})) {
        const amount = parseFloat(val);
        if (!(amount > 0.00001)) continue;
        const staked = /\.[SBFM]$/.test(key);
        const bare = key.replace(/\.[SBFM]$/, "");
        const sym = bare === "XXBT" ? "BTC" : bare === "XETH" ? "ETH" : bare === "ZUSD" ? "USD" : bare === "XXDG" ? "DOGE" : bare.replace(/^[XZ](?=[A-Z]{3}$)/, "");
        if (CASH_SYMBOLS.has(sym)) { src.items.push({ asset: sym, amount, value_usd: amount, type: "cash" }); continue; }
        let value = null;
        try { value = amount * await kr.getMidPrice(sym === "DOGE" ? "XDG" : sym); } catch {}
        if (value != null && value < 0.25) { src.hidden = (src.hidden ?? 0) + 1; continue; }
        src.items.push({ asset: sym, amount, value_usd: value, type: staked ? "staked" : "spot" });
      }
    });
    if (got?.error) src.error = got.error;
    sources.push(src);
  }

  // Crypto.com Exchange
  if (env.CRYPTOCOM_API_KEY && env.CRYPTOCOM_API_SECRET) {
    const src = { id: "cryptocom", venue: "Crypto.com", name: "Crypto.com", kind: "exchange", signs: "api", role: "automated", items: [] };
    const got = await settle("Crypto.com", async () => {
      const { CryptoComExchange } = await import("./exchanges/cryptocom.mjs");
      for (const b of await new CryptoComExchange(env.CRYPTOCOM_API_KEY, env.CRYPTOCOM_API_SECRET).listBalances()) {
        if (!(b.amount > 0)) continue;
        if (CASH_SYMBOLS.has(b.currency)) { src.items.push({ asset: b.currency, amount: b.amount, value_usd: b.usd ?? b.amount, type: "cash" }); continue; }
        if (b.usd != null && b.usd < 0.25) { src.hidden = (src.hidden ?? 0) + 1; continue; }
        src.items.push({ asset: b.currency, amount: b.amount, value_usd: b.usd, type: "spot" });
      }
    });
    if (got?.error) src.error = got.error;
    sources.push(src);
  }

  // Coinbase
  if (env.COINBASE_API_KEY && env.COINBASE_API_SECRET) {
    const src = { id: "coinbase", venue: "Coinbase", name: "Coinbase", kind: "exchange", signs: "api", role: "automated", items: [] };
    const got = await settle("Coinbase", async () => {
      const { CoinbaseExchange } = await import("./exchanges/coinbase.mjs");
      const cb = new CoinbaseExchange(env.COINBASE_API_KEY, env.COINBASE_API_SECRET, env.COINBASE_API_PASSPHRASE);
      for (const h of await cb.listPortfolioHoldings()) {
        if (!(h.amount > 0)) continue;
        const sym = String(h.currency).toUpperCase();
        if (CASH_SYMBOLS.has(sym)) { src.items.push({ asset: sym, amount: h.amount, value_usd: h.usd ?? h.amount, type: "cash" }); continue; }
        if (h.usd != null && h.usd < 0.25) { src.hidden = (src.hidden ?? 0) + 1; continue; }
        src.items.push({ asset: sym, amount: h.amount, value_usd: h.usd ?? null, type: h.staked ? "staked" : "spot" });
      }
    });
    if (got?.error) src.error = got.error;
    sources.push(src);
  }

  // Schwab
  if (env.SCHWAB_API_KEY && env.SCHWAB_APP_SECRET) {
    const src = { id: "schwab", venue: "Schwab", name: "Schwab", kind: "brokerage", signs: "api", role: "automated", items: [] };
    const got = await settle("Schwab", async () => {
      const { SchwabClient } = await import("./exchanges/schwab.mjs");
      const sc = new SchwabClient(env.SCHWAB_API_KEY.trim(), env.SCHWAB_APP_SECRET.trim());
      if (!sc.isAuthorized()) throw new Error("Not signed in to Schwab (the sign-in lasts 7 days)");
      const accounts = await sc.getAccounts(true);
      for (const a of Array.isArray(accounts) ? accounts : []) {
        const s = a.securitiesAccount ?? {};
        const cash = parseFloat(s.currentBalances?.cashBalance ?? s.currentBalances?.totalCash ?? 0);
        if (cash > 0.005) src.items.push({ asset: "USD", amount: cash, value_usd: cash, type: "cash" });
        for (const p of s.positions ?? []) {
          const qty = (p.longQuantity ?? 0) - (p.shortQuantity ?? 0);
          if (!qty) continue;
          const isCashLike = p.instrument?.assetType === "CASH_EQUIVALENT";
          src.items.push({ asset: p.instrument?.symbol ?? "?", amount: Math.abs(qty), value_usd: p.marketValue ?? null, type: isCashLike ? "cash" : p.instrument?.assetType === "OPTION" ? "option" : "stock", detail: isCashLike ? "money market" : null });
        }
      }
    });
    if (got?.error) src.error = got.error;
    sources.push(src);
  }

  // Wallets on chain: every wallet in the list that is shown on the Portfolio, and the older vault
  const wallets = book.filter(e => e.address && e.kind !== "hl_agent" && e.kind !== "exchange" && e.show_on_portfolio);
  if (wallets.length) {
    let got = new Map(), readError = null;
    try { got = await readEntries(wallets, { env, thorSide: (await import("./thorchain/portfolio.mjs")).fetchThorAssetSide }); }
    catch (e) { readError = String(e.message).slice(0, 200); }
    const { EVM_CHAINS } = await import("./evm/chains.mjs");
    const { COSMOS_CHAIN_BY_ID } = await import("./cosmos/chains.mjs");
    const chainName = id => (id === 931000 ? "THORChain" : id === 8333000 ? "Bitcoin" : id === 501 ? "Solana" : null) ?? EVM_CHAINS.find(c => c.id === id)?.name ?? COSMOS_CHAIN_BY_ID.get(id)?.name ?? `chain ${id}`;
    for (const w of wallets) {
      const h = got.get(w.id);
      const src = {
        id: w.id, venue: "On chain", name: w.name, kind: "wallet", role: w.role,
        signs: !w.can_sign ? "none" : w.signs_with === "phone" ? "phone" : w.signs_with === "password" ? "password" : "key",
        error: readError ?? (h?.data ? null : h?.error ?? "Still loading; reload in a moment"), items: [], hidden: 0,
      };
      for (const c of h?.data?.chains ?? []) {
        src.hidden += (c.dustHidden ?? 0) + (c.unpricedHidden ?? 0);
        for (const x of c.holdings) {
          const sym = String(x.symbol).toUpperCase();
          const type = x.kind.startsWith("lp") ? "lp" : x.kind === "staked" || x.kind === "bonded" ? "staked" : x.kind === "vault" ? "vault" : CASH_SYMBOLS.has(sym) ? "cash" : x.kind === "native" ? "native" : "spot";
          const thin = type === "lp" && (x.parts ?? []).some(p => !DEEP.has(String(p.symbol).toUpperCase()) && !CASH_SYMBOLS.has(String(p.symbol).toUpperCase()) && (p.usdValue ?? 0) >= THIN_FLAG_USD);
          src.items.push({ asset: x.symbol, amount: x.amount, value_usd: x.usdValue, type, kind: x.kind, chain: chainName(c.chainId), thin, unbonding_days: x.unbondingDays ?? null, detail: type === "lp" ? (x.parts ?? []).map(p => `${+Number(p.amount).toPrecision(4)} ${p.symbol}`).join(" + ") : null });
        }
      }
      sources.push(src);
    }
  }
  return sources;
}

// ── The page ─────────────────────────────────────────────────────────────────

const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const usd = v => v == null ? "—" : (v < 0 ? "−" : "") + "$" + Math.abs(Number(v)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = v => v == null ? "" : Number(v) >= 1000 ? Number(v).toLocaleString(undefined, { maximumFractionDigits: 0 }) : String(+Number(v).toPrecision(5));
const WHO_COLOUR = { app: "#4ade80", click: "#d9fbfd", phone: "#A8F1F7", password: "#A8F1F7", elsewhere: "rgba(255,255,255,0.45)" };

export const CASH_CSS = WALLETS_CSS + `
.cp-tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.75rem; margin-bottom: 1rem; }
.cp-tile { background: rgba(255,255,255,0.045); border-radius: 10px; padding: 0.85rem 1.1rem; }
.cp-tile .l { font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(255,255,255,0.4); margin-bottom: 0.3rem; }
.cp-tile .v { font-size: 1.2rem; font-weight: 700; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.cp-tile .s { font-size: 0.7rem; color: rgba(255,255,255,0.4); margin-top: 0.2rem; line-height: 1.4; }
.cp-strip { display: flex; flex-wrap: wrap; gap: 0.5rem 1.4rem; background: rgba(255,255,255,0.045); border-radius: 10px; padding: 0.8rem 1.1rem; margin-bottom: 1rem; font-size: 0.78rem; color: rgba(255,255,255,0.6); }
.cp-strip b { color: #fff; font-variant-numeric: tabular-nums; }
.cp-dot { display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 50%; margin-right: 0.4rem; }
.cp-status { font-size: 0.64rem; border-radius: 999px; padding: 0.08rem 0.5rem; white-space: nowrap; }
.cp-status.ok { background: rgba(74,222,128,0.12); color: #4ade80; }
.cp-status.no { background: rgba(255,255,255,0.07); color: rgba(255,255,255,0.55); }
.cp-flag { margin-top: 0.2rem; font-size: 0.7rem; color: #d9fbfd; }
.cp-venue { font-size: 0.64rem; text-transform: uppercase; letter-spacing: 0.06em; color: rgba(255,255,255,0.45); border-radius: 999px; background: rgba(255,255,255,0.07); padding: 0.08rem 0.5rem; white-space: nowrap; }
`;

export function renderCashPlan(plan) {
  const t = plan.totals;
  const who = Object.entries(t.by_who).filter(([, v]) => v.steps).map(([k, v]) => `<span><span class="cp-dot" style="background:${WHO_COLOUR[k]}"></span>${esc(v.label)}: <b>${v.steps}</b> step${v.steps === 1 ? "" : "s"}, <b>${usd(v.value)}</b></span>`).join("");
  const groups = plan.groups.map((g, i) => {
    const rows = g.rows.map(r => {
      const s = r.step;
      return `<tr class="wl-row">
        <td><span class="wl-sym">${esc(r.asset)}</span>${r.chain ? `<span class="wl-kind">${esc(r.chain)}</span>` : ""}${r.type === "lp" ? `<span class="wl-kind">Liquidity</span>` : r.type === "staked" ? `<span class="wl-kind">Staked</span>` : r.type === "perp" ? `<span class="wl-kind">Perp</span>` : r.type === "order" ? `<span class="wl-kind">Order</span>` : ""}
          ${r.detail ? `<div class="wl-sub">${esc(r.detail)}</div>` : r.amount != null && r.type !== "cash" ? `<div class="wl-sub">${qty(r.amount)}</div>` : ""}</td>
        <td class="r" style="font-weight:600;color:#fff">${r.value_usd == null ? `<span style="font-weight:400;color:rgba(255,255,255,0.35)">No price</span>` : usd(r.value_usd)}</td>
        <td>${s.done ? `<span style="color:rgba(255,255,255,0.45)">Already cash</span>` : esc(s.action)}${s.note && !s.done ? `<div class="wl-sub">${esc(s.note)}</div>` : ""}${s.flags.map(f => `<div class="cp-flag">${esc(f)}</div>`).join("")}</td>
        <td style="white-space:nowrap;font-size:0.76rem;color:${s.done ? "rgba(255,255,255,0.3)" : WHO_COLOUR[s.who]}">${s.done ? "" : esc(s.who_text)}</td>
        <td class="r" style="color:rgba(255,255,255,0.5)">${s.done || !s.cost_usd ? "" : "−" + usd(s.cost_usd)}</td>
        <td class="r">${s.done ? "" : `<span class="cp-status ${s.built ? "ok" : "no"}">${s.built ? "Can do today" : "Not built"}</span>`}</td>
      </tr>`;
    }).join("");
    const [roleText, roleColour] = { watch: ["Watch", "rgba(255,255,255,0.5)"], manual: ["Manual", "#d9fbfd"], automated: ["Automated", "#4ade80"] }[g.role] ?? [null, null];
    return `<div class="wl-card${i === 0 ? " open" : ""}">
        <div class="wl-head" style="cursor:pointer" onclick="this.parentElement.classList.toggle('open')">
          <span class="wl-toggle">▶</span>
          <span class="wl-sym" style="font-size:0.92rem">${esc(g.name)}</span>
          <span class="wl-meta"><span class="cp-venue">${esc(g.venue)}</span>${roleText && g.kind === "wallet" ? `<span class="wl-role" style="color:${roleColour}">${roleText}</span>` : ""}
            <span style="font-size:0.72rem;color:${WHO_COLOUR[g.who]}">${esc(g.who_text)}</span>
            ${g.error ? `<span style="font-size:0.72rem;color:#f87171">could not be read</span>` : g.to_convert > 0.005 ? `<span style="font-size:0.72rem;color:rgba(255,255,255,0.4)">${usd(g.to_convert)} to convert</span>` : `<span style="font-size:0.72rem;color:rgba(255,255,255,0.4)">all cash</span>`}</span>
          <span class="wl-total${g.total < 0.25 ? " zero" : ""}">${usd(g.total)}</span>
        </div>
        <div class="wl-body">
          ${g.error ? `<div class="wl-note" style="color:#f87171">Could not be read: ${esc(g.error)}. It is missing from every total above.</div>` : ""}
          ${g.rows.length ? `<div style="overflow-x:auto"><table class="wl-table"><thead><tr><th>Holding</th><th class="r">Value</th><th>To turn it into cash</th><th>Who acts</th><th class="r">Est. cost</th><th class="r">App</th></tr></thead><tbody>${rows}</tbody></table></div>` : g.error ? "" : `<div class="wl-note">Nothing here.</div>`}
          ${g.hidden ? `<div class="wl-note" style="padding-top:0.6rem">${g.hidden} small or unpriced holding${g.hidden === 1 ? "" : "s"} left out.</div>` : ""}
        </div>
      </div>`;
  }).join("");

  return `<style>${CASH_CSS}</style>
    <div style="display:flex;align-items:baseline;gap:1rem;margin-bottom:1.1rem;flex-wrap:wrap">
      <h1 style="font-size:1.5rem;font-weight:700;color:#fafafa;letter-spacing:-0.03em;margin:0">Move to cash</h1>
      <span style="font-size:0.78rem;color:rgba(255,255,255,0.4)">A plan only. Nothing on this page sells or moves anything.</span>
      <a href="/cash" style="margin-left:auto;font-size:0.78rem;color:#A8F1F7;text-decoration:none">↻ Refresh</a>
    </div>
    ${plan.errors.length ? `<div class="wl-warn" style="margin:0 0 1rem"><b style="color:#f87171">Not everything could be read</b>${plan.errors.map(esc).join("<br>")}<br>What could not be read is missing from the figures below.</div>` : ""}
    <div class="cp-tiles">
      <div class="cp-tile"><div class="l">Everything, now</div><div class="v" style="color:#fafafa">${usd(t.total)}</div><div class="s">${plan.groups.length} place${plan.groups.length === 1 ? "" : "s"}</div></div>
      <div class="cp-tile"><div class="l">Already cash</div><div class="v" style="color:#4ade80">${usd(t.cash)}</div><div class="s">dollars and dollar stablecoins, where they sit</div></div>
      <div class="cp-tile"><div class="l">To convert</div><div class="v" style="color:#d9fbfd">${usd(t.to_convert)}</div><div class="s">${t.steps} step${t.steps === 1 ? "" : "s"}</div></div>
      <div class="cp-tile"><div class="l">Rough result</div><div class="v" style="color:#A8F1F7">${usd(t.proceeds)}</div><div class="s">after about ${usd(t.cost)} in fees at ordinary rates. Price impact is not estimated.</div></div>
    </div>
    <div class="cp-strip">${who || "Nothing to convert."}</div>
    <div class="cp-strip">
      <span><span class="cp-status ok">Can do today</span> <b>${t.built.steps}</b> step${t.built.steps === 1 ? "" : "s"}, <b>${usd(t.built.value)}</b></span>
      <span><span class="cp-status no">Not built</span> <b>${t.not_built.steps}</b> step${t.not_built.steps === 1 ? "" : "s"}, <b>${usd(t.not_built.value)}</b></span>
      ${t.flagged.steps ? `<span style="color:#d9fbfd">Needs a closer look: <b>${t.flagged.steps}</b> step${t.flagged.steps === 1 ? "" : "s"}, <b>${usd(t.flagged.value)}</b></span>` : ""}
      ${t.unpriced ? `<span>No price: <b>${t.unpriced}</b></span>` : ""}
    </div>
    ${groups}
    <p class="wl-foot">Cash means US dollars or a dollar stablecoin wherever it already is; moving it between places or to a bank is not part of this plan. Fees are assumptions at ordinary retail rates, not quotes. Hyperliquid is read for the trading account only. On-chain wallets are read on Ethereum, Base and Robinhood Chain.</p>`;
}
