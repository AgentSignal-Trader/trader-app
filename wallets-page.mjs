/**
 * wallets-page.mjs — the Wallets tab of the Portfolio.
 *
 * Layout and behaviour follow toknwrks' /defi/multiwallet/portfolio page:
 * plain cards without outlines, a grip to drag a wallet into place, the name
 * editable where it stands, one table per wallet (Asset, Chain, Amount, Price,
 * Value), and combined views across wallets (Assets, Pools, Staking) whose rows
 * open to show who holds what.
 *
 * Here the order and the names are saved in the app (wallet-book.mjs), not in
 * the browser. Removing a wallet stays in Settings.
 *
 * `renderWalletsPane` returns HTML and a script. The script is a real function
 * turned to text (`walletsPaneClient`), so nothing in it needs escaping.
 */

import { rangeGauge } from "./range-gauge.mjs";
import { EVM_CHAINS } from "./evm/chains.mjs";
import { COSMOS_CHAINS, COSMOS_CHAIN_BY_ID } from "./cosmos/chains.mjs";
import { mergeHoldings } from "./wallet-book.mjs";

const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const short = a => (!a ? "" : a.startsWith("0x") ? a.slice(0, 6) + "…" + a.slice(-4) : a.slice(0, a.indexOf("1") + 4) + "…" + a.slice(-4));
const usd = v => v == null ? "—" : "$" + Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amount = v => v == null ? "—" : Number(v) >= 1000 ? Number(v).toLocaleString(undefined, { maximumFractionDigits: 0 }) : String(+Number(v).toPrecision(5));
const price = v => v == null ? "—" : v >= 1 ? usd(v) : "$" + Number(v).toPrecision(3);

const CHAIN = new Map(EVM_CHAINS.map(c => [c.id, c]));
const OTHER_CHAIN = { 42161: "Arbitrum", 56: "BNB Chain", 931000: "THORChain", 8333000: "Bitcoin", 501: "Solana", cosmos: "Cosmos Hub", akash: "Akash" };
const chainName = id => CHAIN.get(id)?.name ?? COSMOS_CHAIN_BY_ID.get(id)?.name ?? OTHER_CHAIN[id] ?? `Chain ${id}`;
const READ_ON = `${EVM_CHAINS.map(c => c.name).join(", ")}, and ${COSMOS_CHAINS.length} Cosmos chains for a Cosmos address, and THORChain`;
const KIND = { native: "Native", token: "Token", vault: "Vault", staked: "Staked", bonded: "Bonded", "lp-v2": "LP V2", "lp-v3": "LP V3", "lp-v4": "LP V4", "lp-cl": "LP CL", "lp-thor": "LP" };
const ROLE = { watch: ["Watch", "rgba(255,255,255,0.5)"], manual: ["Manual", "#d9fbfd"], automated: ["Automated", "#4ade80"] };

export const WALLETS_CSS = `
.wl-views { display: flex; gap: 0.4rem; align-items: center; margin-bottom: 0.75rem; flex-wrap: wrap; }
.wl-view { border: 0; border-radius: 7px; padding: 0.4rem 0.8rem; font-size: 0.8rem; cursor: pointer; background: rgba(255,255,255,0.06); color: rgba(255,255,255,0.5); }
.wl-view:hover { color: rgba(255,255,255,0.8); }
.wl-view.on { background: rgba(255,255,255,0.14); color: #fff; }
.wl-view .wl-view-sum { margin-left: 0.45rem; color: rgba(255,255,255,0.4); font-variant-numeric: tabular-nums; }
.wl-count { margin-left: auto; font-size: 0.72rem; color: rgba(255,255,255,0.35); }
.wl-card { background: rgba(255,255,255,0.045); border-radius: 10px; margin-bottom: 0.65rem; overflow: hidden; transition: opacity 0.12s, box-shadow 0.12s; }
.wl-card.dragging { opacity: 0.4; }
.wl-card.drop { box-shadow: 0 0 0 2px rgba(255,255,255,0.35); }
.wl-head { display: flex; align-items: center; gap: 0.7rem; padding: 0.7rem 1rem; }
.wl-grip { flex: none; cursor: grab; color: rgba(255,255,255,0.25); background: none; border: 0; padding: 0.15rem 0.1rem; font-size: 0.95rem; line-height: 1; letter-spacing: -0.12em; }
.wl-grip:hover, .wl-grip:focus-visible { color: rgba(255,255,255,0.7); outline: none; }
.wl-grip:active { cursor: grabbing; }
.wl-toggle { flex: none; background: none; border: 0; color: rgba(255,255,255,0.4); cursor: pointer; padding: 0.15rem; font-size: 0.7rem; width: 1.1rem; transition: transform 0.15s; }
.wl-toggle:hover { color: #fff; }
.wl-card.open .wl-toggle { transform: rotate(90deg); }
.wl-name { flex: none; width: 12.5rem; max-width: 34%; background: transparent; border: 1px solid transparent; border-radius: 5px; padding: 0.2rem 0.4rem; color: #fff; font-size: 0.92rem; font-weight: 600; font-family: inherit; }
.wl-name:hover { border-color: rgba(255,255,255,0.14); }
.wl-name:focus { border-color: rgba(255,255,255,0.4); outline: none; background: rgba(0,0,0,0.25); }
.wl-addr { font-family: ui-monospace, monospace; font-size: 0.72rem; color: rgba(255,255,255,0.38); white-space: nowrap; }
.wl-pill { display: inline-flex; align-items: center; gap: 0.3rem; border-radius: 999px; background: rgba(255,255,255,0.07); padding: 0.1rem 0.5rem; font-size: 0.62rem; color: rgba(255,255,255,0.6); white-space: nowrap; }
.wl-pill b { font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: rgba(255,255,255,0.45); }
.wl-role { font-size: 0.64rem; border: 1px solid currentColor; border-radius: 4px; padding: 0.02rem 0.38rem; white-space: nowrap; }
.wl-meta { display: flex; align-items: center; gap: 0.55rem; min-width: 0; flex-wrap: wrap; }
.wl-total { margin-left: auto; font-size: 1.05rem; font-weight: 600; color: #fff; font-variant-numeric: tabular-nums; white-space: nowrap; }
.wl-total.zero { color: rgba(255,255,255,0.3); font-weight: 500; }
.wl-total.bad { color: #f87171; font-size: 0.78rem; font-weight: 400; }
.wl-body { display: none; border-top: 1px solid rgba(255,255,255,0.07); }
.wl-card.open .wl-body { display: block; }
.wl-panel { background: rgba(255,255,255,0.045); border-radius: 10px; overflow: hidden; }
.wl-table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
.wl-table th { padding: 0.55rem 1rem; font-size: 0.66rem; font-weight: 500; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(255,255,255,0.38); border: 0; background: none; text-align: left; }
.wl-table td { padding: 0.7rem 1rem; border: 0; border-top: 1px solid rgba(255,255,255,0.06); vertical-align: top; }
.wl-table th.r, .wl-table td.r { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.wl-table tr:hover td { background: none; }
.wl-table tr.wl-row.merged { cursor: pointer; }
.wl-table tr.wl-row.merged:hover td { background: rgba(255,255,255,0.03); }
.wl-sym { font-weight: 600; color: #fff; }
.wl-kind { border-radius: 999px; background: rgba(255,255,255,0.08); padding: 0.08rem 0.45rem; font-size: 0.58rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: rgba(255,255,255,0.5); margin-left: 0.4rem; vertical-align: 0.08em; }
.wl-sub { margin-top: 0.15rem; font-size: 0.72rem; color: rgba(255,255,255,0.4); }
.wl-ext { margin-left: 0.4rem; color: rgba(255,255,255,0.28); text-decoration: none; font-size: 0.72rem; }
.wl-ext:hover { color: rgba(255,255,255,0.7); }
.wl-row-chev { display: inline-block; width: 0.9rem; color: rgba(255,255,255,0.4); font-size: 0.62rem; transition: transform 0.15s; }
tr.wl-row.open .wl-row-chev { transform: rotate(90deg); }
tr.wl-holder { display: none; font-size: 0.74rem; }
tr.wl-holder td { background: rgba(255,255,255,0.035); padding-top: 0.45rem; padding-bottom: 0.45rem; border-top-color: rgba(255,255,255,0.04); }
tr.wl-holder.show { display: table-row; }
.wl-note { padding: 1.1rem 1rem; font-size: 0.8rem; color: rgba(255,255,255,0.4); }
.wl-foot { margin-top: 0.9rem; font-size: 0.72rem; color: rgba(255,255,255,0.38); line-height: 1.5; }
.wl-warn { margin-top: 0.9rem; border-radius: 8px; background: rgba(255,255,255,0.06); padding: 0.7rem 1rem; font-size: 0.74rem; color: rgba(255,255,255,0.6); }
.wl-warn b { display: block; margin-bottom: 0.25rem; color: rgba(255,255,255,0.85); }
`;

function holdingsTable(rows, { merged, nameOf, pillOf, empty }) {
  if (!rows.length) return `<div class="wl-note">${esc(empty ?? "Nothing worth $0.25 or more here.")}</div>`;
  const body = rows.map(row => {
    const chain = CHAIN.get(row.chainId);
    const link = chain && row.contract ? `${chain.explorer}/address/${row.contract}` : null;
    const networks = new Set(row.wallets.map(w => w.chainId)).size;
    const holders = new Set(row.wallets.map(w => w.address)).size;
    const parts = (row.parts ?? []).map(p => `${amount(p.amount)} ${esc(p.symbol)}${p.usdValue != null ? ` <span style="color:rgba(255,255,255,0.28)">(${usd(p.usdValue)})</span>` : ""}`).join(" &nbsp;·&nbsp; ");
    const main = `<tr class="wl-row${merged ? " merged" : ""}">
        <td>
          ${merged ? `<span class="wl-row-chev">▶</span>` : ""}<span class="wl-sym">${esc(row.symbol)}</span><span class="wl-kind">${KIND[row.kind] ?? esc(row.kind)}</span>${row.manual ? `<span class="wl-kind">Added</span>` : ""}${link ? `<a class="wl-ext" href="${esc(link)}" target="_blank" rel="noopener noreferrer" title="View on the block explorer" onclick="event.stopPropagation()">↗</a>` : ""}
          ${row.name && row.name !== row.symbol ? `<div class="wl-sub"${merged ? ` style="padding-left:0.9rem"` : ""}>${esc(row.name)}</div>` : ""}
          ${parts ? `<div class="wl-sub"${merged ? ` style="padding-left:0.9rem"` : ""}>${parts}</div>` : ""}
          ${row.note ? `<div class="wl-sub"${merged ? ` style="padding-left:0.9rem"` : ""}>${esc(row.note)}</div>` : ""}
        </td>
        <td style="white-space:nowrap;color:rgba(255,255,255,0.5)">${networks > 1 ? `${networks} networks` : esc(chainName(row.wallets[0].chainId))}</td>
        ${merged ? `<td style="font-size:0.76rem;color:rgba(255,255,255,0.5)">${holders === 1 ? esc(nameOf(row.wallets[0].address)) : `${holders} wallets`}</td>` : ""}
        <td class="r" style="color:rgba(255,255,255,0.72)">${amount(row.amount)}</td>
        <td class="r" style="color:rgba(255,255,255,0.45)">${price(row.priceUsd)}</td>
        <td class="r" style="font-weight:600;color:#fff">${row.usdValue == null ? `<span style="font-weight:400;color:rgba(255,255,255,0.35)">No price</span>` : usd(row.usdValue)}</td>
      </tr>`;
    if (!merged) return main;
    const sub = [...row.wallets].sort((x, y) => (y.usdValue ?? -1) - (x.usdValue ?? -1)).map(h => `<tr class="wl-holder">
        <td colspan="3" style="padding-left:2.4rem;color:rgba(255,255,255,0.75)">${esc(nameOf(h.address))} <span class="wl-addr" style="margin-left:0.4rem">${short(h.address)}</span> <span style="margin:0 0.4rem;color:rgba(255,255,255,0.35)">· ${esc(chainName(h.chainId))}</span>${pillOf(h.address)}</td>
        <td class="r" style="color:rgba(255,255,255,0.5)">${amount(h.amount)}</td>
        <td class="r" style="color:rgba(255,255,255,0.35)">${row.usdValue && h.usdValue != null ? ((h.usdValue / row.usdValue) * 100).toFixed(0) + "%" : ""}</td>
        <td class="r" style="color:rgba(255,255,255,0.8)">${h.usdValue == null ? `<span style="color:rgba(255,255,255,0.35)">No price</span>` : usd(h.usdValue)}</td>
      </tr>`).join("");
    return main + sub;
  }).join("");
  return `<div style="overflow-x:auto"><table class="wl-table">
      <thead><tr><th>Asset</th><th>Chain</th>${merged ? `<th>Held by</th>` : ""}<th class="r">Amount</th><th class="r">Price</th><th class="r">Value</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>`;
}

/**
 * Every liquidity position (Uniswap V2, V3 and V4) across the wallets, for the
 * Portfolio's Pools tab. `extra` are positions read another way (the displayed
 * address when it is not a listed wallet), already in this row shape.
 */
export function poolRows(cards, extra = []) {
  const rows = [...extra];
  for (const c of cards) {
    for (const ch of c.h?.data?.chains ?? []) {
      for (const x of ch.holdings) {
        if (!String(x.kind).startsWith("lp")) continue;
        rows.push({
          pool: x.symbol, version: x.kind === "lp-thor" ? "LP" : x.kind.slice(3).toUpperCase(), chain: chainName(ch.chainId), wallet: c.e.name,
          range: x.range ?? null, value: x.usdValue, title: x.name && x.name !== x.symbol ? x.name : "", note: x.note ?? "",
          parts: (x.parts ?? []).map(p => `${amount(p.amount)} ${p.symbol}`).join(" + "),
        });
      }
    }
  }
  return rows.sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
}

/** The gauge where the ticks are known, with whatever else the note says under it; else the note. */
function statusCell(r) {
  const gauge = r.range ? rangeGauge(r.range) : "";
  const note = gauge ? String(r.note ?? "").split(" · ").filter(x => !/^(in|out of) range$/i.test(x)).join(" · ") : r.note ?? "";
  const colour = /out of range/i.test(note) ? "#f87171" : /in range/i.test(note) ? "#4ade80" : "inherit";
  return gauge ? gauge + (note ? `<div class="wl-sub">${esc(note)}</div>` : "") : `<span style="color:${colour}">${esc(note) || "—"}</span>`;
}

export function renderPoolsTable(rows) {
  if (!rows.length) return `<div class="wl-note">No liquidity positions in these wallets.</div>`;
  return `<div class="wl-panel"><div style="overflow-x:auto"><table class="wl-table">
      <thead><tr><th>Pool</th><th>Chain</th><th>Wallet</th><th>Status</th><th class="r">Value</th></tr></thead>
      <tbody>${rows.map(r => `<tr class="wl-row">
        <td><span class="wl-sym">${esc(r.pool)}</span><span class="wl-kind">${esc(r.version)}</span>
          ${r.title ? `<div class="wl-sub">${esc(r.title)}</div>` : ""}${r.parts ? `<div class="wl-sub">${esc(r.parts)}</div>` : ""}</td>
        <td style="white-space:nowrap;color:rgba(255,255,255,0.5)">${esc(r.chain)}</td>
        <td style="font-size:0.78rem;color:rgba(255,255,255,0.6)">${esc(r.wallet)}</td>
        <td style="font-size:0.76rem;color:rgba(255,255,255,0.5)">${statusCell(r)}</td>
        <td class="r" style="font-weight:600;color:#fff">${r.value == null ? `<span style="font-weight:400;color:rgba(255,255,255,0.35)">No price</span>` : usd(r.value)}</td>
      </tr>`).join("")}</tbody>
    </table></div></div>`;
}

/**
 * `cards`: [{ e, h, lpElsewhere, counted }] in the owner's order, where `e` is a
 * wallet-book entry and `h` is { data, at, loading, error } from holdingsFor.
 */
export function renderWalletsPane({ cards, error = null }) {
  if (error && !cards.length) return { html: `<p class="hint" style="color:#f87171">Wallets could not be read: ${esc(error)}. Their holdings are missing from Total Value until this is fixed.</p>`, script: "" };

  const byAddr = new Map(cards.map(c => [c.e.address, c.e]));
  const nameOf = a => byAddr.get(String(a).toLowerCase())?.name ?? short(a);
  const pillOf = a => {
    const e = byAddr.get(String(a).toLowerCase());
    return e?.kind === "scw" ? `<span class="wl-pill"><b>Smart wallet</b>${e.controller ? `controlled by ${esc(e.controller_name ?? short(e.controller))}` : "controller not found"}</span>` : "";
  };

  const merged = mergeHoldings(cards.filter(c => c.h?.data).map(c => ({ address: c.e.address, portfolio: c.h.data })));
  const sum = rows => rows.reduce((s, r) => s + (r.usdValue ?? 0), 0);

  const walletCards = cards.map(({ e, h, lpElsewhere, counted, actionsHtml = "" }) => {
    const data = h?.data ?? null;
    const rows = data ? data.chains.flatMap(c => c.holdings).map(x => ({ ...x, wallets: [{ address: e.address, chainId: x.chainId, amount: x.amount, usdValue: x.usdValue }] })).sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1)) : [];
    const [roleText, roleColour] = ROLE[e.role] ?? [e.role, "#fff"];
    const total = !data
      ? h?.error ? `<span class="wl-total bad" title="${esc(h.error)}">Could not be read</span>` : `<span class="wl-total zero">Loading…</span>`
      : `<span class="wl-total${data.totalUsd < 0.25 ? " zero" : ""}">${usd(data.totalUsd)}${h.loading ? ` <span style="font-size:0.66rem;font-weight:400;color:rgba(255,255,255,0.35)">updating</span>` : ""}</span>`;
    const body = !data
      ? `<div class="wl-note" style="${h?.error ? "color:#f87171" : ""}">${h?.error ? "Could not be read: " + esc(h.error) : "Still loading. Reload the page in a moment."}</div>`
      : holdingsTable(rows, { merged: false, nameOf, pillOf })
        + (lpElsewhere && counted < data.totalUsd - 0.01 ? `<div class="wl-note" style="padding-top:0">${usd(counted)} of this wallet is added to Total Value here; its liquidity positions are counted on the Uniswap tab.</div>` : "");
    return `<div class="wl-card" data-wallet="${esc(e.id)}">
        <div class="wl-head">
          <button type="button" class="wl-grip" title="Drag to reorder, or press the up and down arrow keys" aria-label="Reorder ${esc(e.name)}"${e.source === "wallets" ? "" : ` style="visibility:hidden" tabindex="-1" disabled`}>⋮⋮</button>
          <button type="button" class="wl-toggle" aria-label="Open or close">▶</button>
          <input class="wl-name" value="${esc(e.name)}" data-was="${esc(e.name)}" maxlength="40" spellcheck="false" aria-label="Wallet name"${e.source === "wallets" ? "" : ` readonly title="Set up in Settings, under Vultisig"`} />
          <span class="wl-meta">
            <span class="wl-addr" title="${esc(e.address)}">${short(e.address)}</span>
            <span class="wl-role" style="color:${roleColour}">${roleText}</span>
            ${pillOf(e.address)}
          </span>
          ${total}
        </div>
        <div class="wl-body">${body}${actionsHtml}</div>
      </div>`;
  }).join("");

  const dust = cards.reduce((s, c) => s + (c.h?.data?.chains ?? []).reduce((t, x) => t + (x.dustHidden ?? 0), 0), 0);
  const unpriced = cards.reduce((s, c) => s + (c.h?.data?.chains ?? []).reduce((t, x) => t + (x.unpricedHidden ?? 0), 0), 0);
  const warnings = cards.flatMap(c => (c.h?.data?.chains ?? []).flatMap(x => [...(x.error ? [`${c.e.name}, ${chainName(x.chainId)}: ${x.error}`] : []), ...(x.warnings ?? []).map(w => `${c.e.name}, ${chainName(x.chainId)}: ${w}`)]));

  // Tokens left out on purpose are not a failed read: they are said quietly, apart from real problems
  const omitted = warnings.filter(w => /(not shown|not valued yet)$/.test(w)), problems = warnings.filter(w => !omitted.includes(w));

  const view = (id, label, total) => `<button type="button" class="wl-view${id === "wallet" ? " on" : ""}" data-view="${id}">${label}${total != null && total > 0 ? `<span class="wl-view-sum">${usd(total)}</span>` : ""}</button>`;
  const html = `
    ${error ? `<p class="hint" style="color:#f87171;margin:0 0 0.8rem">Some wallets could not be read: ${esc(error)}.</p>` : ""}
    <div class="wl-views">
      ${view("wallet", "Wallets")}${view("asset", "Assets")}${view("pools", "Pools", sum(merged.pools))}${view("staking", "Staking", sum(merged.staking))}
      <span class="wl-count">${cards.length} wallet${cards.length === 1 ? "" : "s"}</span>
    </div>
    <div data-pane="wallet">${walletCards}</div>
    <div data-pane="asset" class="wl-panel" style="display:none">${holdingsTable(merged.asset, { merged: true, nameOf, pillOf })}</div>
    <div data-pane="pools" class="wl-panel" style="display:none">${holdingsTable(merged.pools, { merged: true, nameOf, pillOf, empty: "No liquidity pool positions found in these wallets." })}</div>
    <div data-pane="staking" class="wl-panel" style="display:none">${holdingsTable(merged.staking, { merged: true, nameOf, pillOf, empty: "No staked or bonded positions found in these wallets." })}</div>
    ${dust || unpriced ? `<p class="wl-foot">Left out: ${dust} holding${dust === 1 ? "" : "s"} under $0.25${unpriced ? ` and ${unpriced} token${unpriced === 1 ? "" : "s"} with no known price (mostly airdropped spam)` : ""}. Read on ${READ_ON}. Add or remove wallets in Settings → Wallets.</p>` : `<p class="wl-foot">Read on ${READ_ON}. Add or remove wallets in Settings → Wallets.</p>`}
    ${omitted.length ? `<p class="wl-foot">Not listed, because there is no name or price to show them by: ${omitted.map(esc).join("; ")}.</p>` : ""}
    ${problems.length ? `<div class="wl-warn"><b>Some data could not be loaded</b>${problems.map(esc).join("<br>")}</div>` : ""}`;
  return { html, script: `(${walletsPaneClient.toString()})(document.getElementById("ppane-wal"));` };
}

/** Runs in the page. Kept as a real function so it can be read and checked like any other code. */
function walletsPaneClient(root) {
  if (!root) return;
  const post = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const say = (msg, kind) => { if (typeof showToast === "function") showToast(msg, kind); };
  const list = root.querySelector('[data-pane="wallet"]');
  const cards = () => [...list.querySelectorAll(".wl-card")];

  // Views
  root.querySelectorAll(".wl-view").forEach(btn => btn.addEventListener("click", () => {
    root.querySelectorAll(".wl-view").forEach(b => b.classList.toggle("on", b === btn));
    root.querySelectorAll("[data-pane]").forEach(p => { p.style.display = p.dataset.pane === btn.dataset.view ? "" : "none"; });
  }));

  // Open and close, remembered on this computer
  const OPEN_KEY = "walletsOpen";
  let open = {};
  try { open = JSON.parse(localStorage.getItem(OPEN_KEY) || "{}") || {}; } catch {}
  const setOpen = (card, on) => {
    card.classList.toggle("open", on);
    open[card.dataset.wallet] = on;
    try { localStorage.setItem(OPEN_KEY, JSON.stringify(open)); } catch {}
  };
  cards().forEach(card => {
    if (open[card.dataset.wallet]) card.classList.add("open");
    card.querySelector(".wl-toggle").addEventListener("click", () => setOpen(card, !card.classList.contains("open")));
    card.querySelector(".wl-head").addEventListener("dblclick", e => { if (!e.target.closest("input,button")) setOpen(card, !card.classList.contains("open")); });
  });

  // Rows of a combined view open to show who holds what
  root.querySelectorAll("tr.wl-row.merged").forEach(row => row.addEventListener("click", () => {
    const on = !row.classList.contains("open");
    row.classList.toggle("open", on);
    for (let n = row.nextElementSibling; n && n.classList.contains("wl-holder"); n = n.nextElementSibling) n.classList.toggle("show", on);
  }));

  // Rename where it stands: saved on Enter or on leaving the field
  cards().forEach(card => {
    const input = card.querySelector(".wl-name");
    input.addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); input.blur(); }
      if (e.key === "Escape") { input.value = input.dataset.was; input.blur(); }
    });
    input.addEventListener("blur", async () => {
      const name = input.value.trim();
      if (name === input.dataset.was) { input.value = input.dataset.was; return; }
      const d = await post("/api/wallet-book/rename", { id: card.dataset.wallet, name });
      if (d.ok) { input.value = input.dataset.was = d.name; say("Renamed", "ok"); }
      else { input.value = input.dataset.was; say(d.error || "Could not rename", "err"); }
    });
  });

  // Reorder: drag by the grip, or the arrow keys on it. Saved when a move ends.
  let saved = cards().map(c => c.dataset.wallet).join(",");
  const saveOrder = async () => {
    const ids = cards().map(c => c.dataset.wallet);
    if (ids.join(",") === saved) return;
    const d = await post("/api/wallet-book/order", { ids });
    if (d.ok) saved = ids.join(","); else say(d.error || "Could not save the order", "err");
  };
  let dragging = null;
  cards().forEach(card => {
    const grip = card.querySelector(".wl-grip");
    // A card can only be dragged while its grip is held, so text in it can still be selected.
    grip.addEventListener("pointerdown", () => { card.draggable = true; });
    const disarm = () => { card.draggable = false; };
    grip.addEventListener("pointerup", disarm);
    grip.addEventListener("keydown", e => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const other = e.key === "ArrowUp" ? card.previousElementSibling : card.nextElementSibling;
      if (!other) return;
      if (e.key === "ArrowUp") list.insertBefore(card, other); else list.insertBefore(other, card);
      grip.focus();
      saveOrder();
    });
    card.addEventListener("dragstart", e => {
      dragging = card;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", card.dataset.wallet);
      setTimeout(() => card.classList.add("dragging"), 0);
    });
    card.addEventListener("dragover", e => {
      if (!dragging || dragging === card) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      cards().forEach(c => c.classList.toggle("drop", c === card));
    });
    card.addEventListener("drop", e => {
      if (!dragging || dragging === card) return;
      e.preventDefault();
      const all = cards();
      // Dropped on a card further down: go after it. Further up: go before it.
      if (all.indexOf(dragging) < all.indexOf(card)) list.insertBefore(dragging, card.nextElementSibling);
      else list.insertBefore(dragging, card);
    });
    card.addEventListener("dragend", () => {
      cards().forEach(c => c.classList.remove("drop", "dragging"));
      disarm();
      dragging = null;
      saveOrder();
    });
  });
}
