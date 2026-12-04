/** The imported history under an exchange's tab on the History page, and the button that reads it. */
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = n => `<span style="color:${n >= 0 ? "#4ade80" : "#f87171"}">${n >= 0 ? "+" : "−"}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>`;
const qty = n => String(+Number(n).toPrecision(6));

export function renderImported(venue, { settings, results, years, venuesWithData }) {
  if (!settings.show) return "";
  const all = results.filter(r => r.venue === venue), mine = all.filter(r => r.kind !== "fee");     // fees are one total, not rows
  const method = settings.method === "average" ? "average cost" : "first in first out";
  if (!all.length) return `<p class="section-label">Imported from the exchange</p><div class="card"><p class="hint">${venuesWithData.includes(venue) ? `Nothing from ${esc(settings.from)} on.` : "Nothing imported yet."}</p></div>`;
  const yearRows = Object.entries(years[venue] ?? {}).sort((a, b) => b[0] - a[0])
    .map(([y, v]) => `<tr><td>${y}</td><td>${money(v.pnl)}</td><td>${v.closes}</td><td>${v.unknown || "—"}</td><td>${v.fees ? money(v.fees) : "—"}</td></tr>`).join("");
  // The latest, and every one that needs or has a correction however old
  const recent = new Set(mine.slice(-200));
  const listed = mine.filter(r => recent.has(r) || r.unknown_qty > 1e-9 || r.corrected).reverse();
  const rows = listed.map(r => `<tr${r.excluded ? ' style="opacity:0.45"' : ""}>
      <td>${new Date(r.ms).toISOString().slice(0, 16).replace("T", " ")}</td>
      <td>${esc(r.kind === "margin" ? "Margin" : r.kind === "corporate" ? "Split or rename" : r.kind === "reward" || r.kind === "income" ? "Reward" : r.side === "buy" ? "Buy" : "Sell")}</td>
      <td>${r.kind === "margin" ? "—" : `${qty(r.qty)} ${esc(r.asset)}`}</td>
      <td>${r.usd == null || r.kind === "margin" ? "—" : "$" + r.usd.toLocaleString("en-US", { maximumFractionDigits: 2 })}</td>
      <td>${r.excluded ? "Left out" : r.pnl != null ? money(r.pnl) : ""}${r.unknown_qty > 1e-9 ? ` <span style="color:#d9fbfd" title="${esc(qty(r.unknown_qty))} ${esc(r.asset)} had no known purchase">cost unknown</span>` : ""}${r.corrected && !r.excluded ? ' <span class="hint">corrected</span>' : ""}</td>
      <td><button type="button" class="imp-edit" data-venue="${esc(r.venue)}" data-id="${esc(r.id)}" data-what="${esc(`${r.side === "buy" ? "Buy" : "Sell"} ${qty(r.qty)} ${r.asset}`)}" data-side="${esc(r.side)}" data-usd="${r.set_usd ?? ""}" data-cost="${r.unit_cost ?? ""}" data-excluded="${r.excluded ? "1" : ""}">Edit</button></td>
    </tr>`).join("");
  return `<p class="section-label">Imported from the exchange: realised P&amp;L, ${method}</p>
    <div class="card"><table><thead><tr><th>Year</th><th>Realised P&amp;L</th><th>Sales</th><th>With cost unknown</th><th title="Rollover and other margin fees. Already counted in the P&amp;L.">Financing fees (included)</th></tr></thead><tbody>${yearRows || `<tr><td colspan="5">No sales</td></tr>`}</tbody></table>
      <p class="hint">Shown from ${esc(settings.from)}; older trades are used for what things cost. P&amp;L covers only what has a known cost. This year's figures are part of the Dashboard's YTD P&amp;L. Not a tax report.</p></div>
    <div class="card"><table><thead><tr><th>Time (UTC)</th><th>Type</th><th>Amount</th><th>Value</th><th>P&amp;L</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      ${mine.length > listed.length ? `<p class="hint">Showing ${listed.length} of ${mine.length}: the latest 200, and any with cost unknown or corrected.</p>` : ""}</div>`;
}

export function importBar(settings) {
  return `<button type="button" id="impBtn" class="modal-confirm-green" style="font-size:0.75rem;padding:0.3rem 0.9rem">Import exchange history</button>
    <button type="button" id="impSettings" class="modal-cancel" style="font-size:0.75rem;padding:0.3rem 0.9rem" data-settings="${esc(JSON.stringify(settings))}">Import settings…</button>
    <span id="impNote" class="hint" style="margin-left:0.6rem"></span>
    <style>.imp-edit{background:transparent;border:1px solid rgba(255,255,255,0.15);color:rgba(255,255,255,0.6);border-radius:6px;font-size:0.7rem;padding:0.15rem 0.55rem;cursor:pointer}
    .imp-form label{display:block;margin:0 0 0.6rem;font-size:0.8rem}.imp-form input[type=text],.imp-form input[type=date]{display:block;width:100%;margin-top:0.25rem;background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:7px;color:#fff;padding:0.4rem 0.6rem}
    .imp-form fieldset{border:0;padding:0;margin:0 0 0.8rem}.imp-form legend{font-size:0.72rem;color:rgba(255,255,255,0.4);margin-bottom:0.35rem}</style>`;
}

export const importScript = () => `(${client.toString()})();`;

function client() {
  const btn = document.getElementById("impBtn"), note = document.getElementById("impNote"), gear = document.getElementById("impSettings");
  if (!btn) return;
  const names = { kraken: "Kraken", coinbase: "Coinbase", schwab: "Schwab", cryptocom: "Crypto.com" };
  const post = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  function dialog(title) {
    const back = node("div", "modal-overlay open"), box = node("div", "modal modal-flow imp-form");
    back.appendChild(box); document.body.appendChild(back);
    box.appendChild(node("h3", "", title));
    const body = node("div"), err = node("p", "hint"), acts = node("div", "modal-actions");
    err.style.color = "#f87171";
    box.appendChild(body); box.appendChild(err); box.appendChild(acts);
    const close = () => back.remove();
    const button = (label, cls, fn) => { const b = node("button", cls, label); b.type = "button"; b.addEventListener("click", fn); acts.appendChild(b); return b; };
    button("Cancel", "modal-cancel", close);
    return { body, button, close, fail: m => { err.textContent = m; } };
  }
  function field(parent, type, label, value, name) {
    const l = node("label"), input = node("input");
    input.type = type;
    if (name) input.name = name;
    if (type === "checkbox" || type === "radio") { input.checked = !!value; l.appendChild(input); l.appendChild(document.createTextNode(" " + label)); }
    else { l.appendChild(document.createTextNode(label)); input.value = value; input.autocomplete = "off"; l.appendChild(input); }
    parent.appendChild(l);
    return input;
  }
  const group = (parent, title) => { const f = node("fieldset"); f.appendChild(node("legend", "", title)); parent.appendChild(f); return f; };

  gear.addEventListener("click", () => {
    const s = JSON.parse(gear.dataset.settings), d = dialog("Import settings");
    const show = field(d.body, "checkbox", "Show imported history on the exchange tabs", s.show);
    const which = group(d.body, "Exchanges to import");
    const venues = Object.keys(names).map(v => [v, field(which, "checkbox", names[v], s.venues.includes(v))]);
    const from = field(d.body, "date", "Show from", s.from);
    const how = group(d.body, "What a sale cost");
    field(how, "radio", "First in, first out", s.method === "fifo", "impMethod");
    const average = field(how, "radio", "Average cost", s.method === "average", "impMethod");
    const wipe = group(d.body, "Delete imported data (your corrections are kept; importing brings it back)");
    for (const v of Object.keys(names)) {
      const b = node("button", "imp-edit", "Delete " + names[v]);
      b.type = "button"; b.style.marginRight = "0.4rem";
      b.addEventListener("click", () => {
        const c = dialog("Delete the imported " + names[v] + " history?");
        c.body.appendChild(node("p", "", "It removes what was imported into this app. Nothing at " + names[v] + " changes."));
        c.button("Delete", "modal-confirm-red", async () => { const r = await post("/api/history/delete", { venue: v, confirm: "DELETE" }); if (!r.ok) return c.fail(r.error); location.reload(); });
      });
      wipe.appendChild(b);
    }
    d.button("Save", "modal-confirm-green", async () => {
      const r = await post("/api/history/settings", { show: show.checked, venues: venues.filter(x => x[1].checked).map(x => x[0]), from: from.value, method: average.checked ? "average" : "fifo" });
      if (!r.ok) return d.fail(r.error);
      location.reload();
    });
  });

  document.addEventListener("click", e => {
    const row = e.target.closest(".imp-edit[data-id]");
    if (!row) return;
    const d = dialog("Correct: " + row.dataset.what);
    d.body.appendChild(node("p", "hint", "The exchange's own record is not changed. Empty a field to go back to it."));
    const out = field(d.body, "checkbox", "Leave this entry out of P&L", row.dataset.excluded);
    const usd = field(d.body, "text", "Total value of this entry, in dollars (blank: as imported)", row.dataset.usd);
    const cost = row.dataset.side === "sell" || row.dataset.cost ? field(d.body, "text", "What each unit cost you, for any part with no known purchase", row.dataset.cost) : null;
    d.button("Save", "modal-confirm-green", async () => {
      const r = await post("/api/history/correct", { venue: row.dataset.venue, id: row.dataset.id, excluded: out.checked, usd: usd.value, unit_cost: cost ? cost.value : "" });
      if (!r.ok) return d.fail(r.error);
      location.reload();
    });
  });

  async function poll() {
    const d = await fetch("/api/history/import").then(r => r.json()).catch(() => null);
    if (!d || !d.job) return;
    if (d.job.running) { btn.disabled = true; note.textContent = d.job.progress; return setTimeout(poll, 2000); }
    btn.disabled = false;
    note.textContent = Object.entries(d.job.results).map(([v, r]) => names[v] + ": " + (r.ok ? r.added + " new of " + r.read : r.error)).join(" · ") + " (reload to see)";
  }
  btn.addEventListener("click", async () => {
    btn.disabled = true; note.textContent = "Starting…";
    await post("/api/history/import");
    poll();
  });
  poll();
}
