/**
 * money-summary.mjs — what the Portfolio's YTD P&L and Rewards & fees cards are made of.
 * `summarise` is pure; both cards and their breakdowns come out of it.
 */
import { tradeVenue } from "./trade-history.mjs";

const NAMES = { coinbase: "Coinbase", kraken: "Kraken", schwab: "Schwab", cryptocom: "Crypto.com", hyperliquid: "Hyperliquid", alpaca: "Alpaca", uniswap: "Uniswap swaps", other: "Other" };
const CLAIMS = new Set(["CLAIM REWARDS", "COMPOUND REWARDS"]);
const when = t => Date.parse(String(t.created_at ?? t.date).replace(" ", "T") + (String(t.created_at ?? "").includes("T") ? "" : "Z"));

/**
 * `hl`: { net, fees, funding } from the exchange, or null when it could not be read (the app's log is used).
 * `trades`: rows of the app's own log. `fills`: imported fills with P&L worked out (fifo.mjs).
 */
export function summarise({ hl = null, trades = [], fills = [], strategyExchange = {}, paper = false, now = Date.now() }) {
  const yearStart = Date.UTC(new Date(now).getUTCFullYear(), 0, 1);
  const income = new Map(), unpriced = new Map();
  const earn = (source, ms, usd) => {
    const row = income.get(source) ?? income.set(source, { source, year: 0, all: 0 }).get(source);
    if (usd == null) { unpriced.set(source, (unpriced.get(source) ?? 0) + 1); return; }
    row.all += usd;
    if (ms >= yearStart) row.year += usd;
  };

  const imported = new Set(fills.map(f => f.venue));
  const traded = new Map();
  for (const t of trades) {
    const pnl = t.pnl == null ? null : Number(t.pnl);
    if (t.action === "COLLECT FEES") { earn("Uniswap pool fees", when(t), pnl); continue; }
    if (CLAIMS.has(t.action)) { earn("Cosmos staking rewards claimed", when(t), pnl); continue; }
    if (pnl == null || when(t) < yearStart) continue;
    const venue = tradeVenue(t, strategyExchange);
    // An imported exchange is counted from its own history, Hyperliquid from the exchange when it could be read
    if (imported.has(venue) || (venue === "hyperliquid" && hl) || (venue === "alpaca" && paper)) continue;
    traded.set(venue, (traded.get(venue) ?? 0) + pnl);
  }

  const lines = [];
  if (hl) {
    lines.push({ label: "Hyperliquid trading, after fees", usd: hl.net });
    if (hl.funding != null) lines.push({ label: "Hyperliquid funding payments", usd: hl.funding });
  }
  const realised = new Map();
  for (const f of fills) {
    if (f.excluded) continue;
    if (f.kind === "reward" || f.kind === "income") earn(`${NAMES[f.venue] ?? f.venue} rewards and interest`, f.ms, f.usd);
    if (f.ms < yearStart || (f.pnl == null && !(f.unknown_qty > 1e-9))) continue;
    const v = realised.get(f.venue) ?? realised.set(f.venue, { usd: 0, unknown: 0 }).get(f.venue);
    v.usd += f.pnl ?? 0;
    if (f.unknown_qty > 1e-9) v.unknown++;
  }
  for (const [venue, v] of realised) lines.push({ label: `${NAMES[venue] ?? venue} trading (imported)`, usd: v.usd, note: v.unknown ? `${v.unknown} sale${v.unknown === 1 ? "" : "s"} with cost unknown` : "" });
  for (const [venue, usd] of traded) lines.push({ label: `${NAMES[venue] ?? venue} (this app's trade log)`, usd });

  const rows = [...income.values()].map(r => ({ ...r, unpriced: unpriced.get(r.source) ?? 0 })).sort((a, b) => b.year - a.year || b.all - a.all);
  for (const r of rows) if (r.year) lines.push({ label: r.source, usd: r.year });
  const newest = fills.reduce((m, f) => Math.max(m, f.ms), 0);
  return {
    ytd: { total: lines.reduce((s, l) => s + l.usd, 0), lines: lines.sort((a, b) => a.usd - b.usd), importedTo: newest ? new Date(newest).toISOString().slice(0, 10) : null, hlRead: !!hl },
    income: { year: rows.reduce((s, r) => s + r.year, 0), all: rows.reduce((s, r) => s + r.all, 0), rows },
  };
}

const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const dollars = n => "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = n => (n >= 0 ? "+" : "−") + dollars(n);
const colour = n => (n >= 0 ? "#4ade80" : "#f87171");

const dialog = (id, title, body) => `<div class="modal-overlay" id="${id}" onclick="if(event.target===this)this.classList.remove('open')">
  <div class="modal modal-flow"><h3>${title}</h3>${body}
    <div class="modal-actions"><button type="button" class="modal-cancel" onclick="document.getElementById('${id}').classList.remove('open')">Close</button></div></div></div>`;

/** The two top cards and their breakdowns: { cards, dialogs }. */
export function renderMoney({ ytd, income }) {
  const open = id => `style="cursor:pointer" role="button" tabindex="0" onclick="document.getElementById('${id}').classList.add('open')" onkeydown="if(event.key==='Enter')this.click()"`;
  const cards = `<div class="stat" ${open("ytdDetail")}>
        <div class="label">YTD P&amp;L</div>
        <div class="value ${ytd.total >= 0 ? "green" : "red"}">${signed(ytd.total)}</div>
        <div class="sub">realised this year · see what's in it</div>
      </div>
      <div class="stat" ${open("incomeDetail")}>
        <div class="label">Rewards &amp; fees collected</div>
        <div class="value green">${dollars(income.year)}</div>
        <div class="sub">this year · ${dollars(income.all)} in all</div>
      </div>`;
  const ytdRows = ytd.lines.map(l => `<tr><td>${esc(l.label)}${l.note ? ` <span class="hint">${esc(l.note)}</span>` : ""}</td><td style="text-align:right;color:${colour(l.usd)}">${signed(l.usd)}</td></tr>`).join("");
  const incomeRows = income.rows.map(r => `<tr><td>${esc(r.source)}${r.unpriced ? ` <span class="hint">${r.unpriced} with no price, not counted</span>` : ""}</td><td style="text-align:right">${dollars(r.year)}</td><td style="text-align:right">${dollars(r.all)}</td></tr>`).join("");
  const dialogs = dialog("ytdDetail", "YTD P&amp;L", `<table><tbody>${ytdRows || "<tr><td>Nothing realised yet this year.</td></tr>"}
      <tr><td><strong>Total</strong></td><td style="text-align:right;color:${colour(ytd.total)}"><strong>${signed(ytd.total)}</strong></td></tr></tbody></table>
      <p class="hint">Realised only: open positions are not counted. ${ytd.importedTo ? `Imported history runs to ${ytd.importedTo}; import again on the History page to bring it up to date.` : "No exchange history is imported."}${ytd.hlRead ? "" : " Hyperliquid could not be read, so its line is from this app's trade log."} Not a tax report.</p>`)
    + dialog("incomeDetail", "Rewards &amp; fees collected", `<table><thead><tr><th>Source</th><th style="text-align:right">This year</th><th style="text-align:right">All</th></tr></thead><tbody>${incomeRows || `<tr><td colspan="3">Nothing collected yet.</td></tr>`}</tbody></table>
      <p class="hint">Valued on the day received. Counted: pool fees and claims this app made or found, and rewards in imported exchange history. Not counted: claims made in other apps, Schwab dividends and interest, and anything still waiting to be claimed.</p>`);
  return { cards, dialogs };
}

export const footer = hlUsdc => `<div style="position:fixed;left:0;right:0;bottom:0;z-index:20;display:flex;justify-content:flex-end;gap:0.6rem;padding:0.45rem 1.5rem;background:#0d0d0d;border-top:1px solid rgba(255,255,255,0.08);font-size:0.78rem">
  <span style="color:rgba(255,255,255,0.45)">HL USDC Balance</span><strong style="color:#A8F1F7;font-variant-numeric:tabular-nums">${dollars(hlUsdc)}</strong></div><div style="height:2.5rem"></div>`;
