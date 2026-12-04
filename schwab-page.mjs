/** schwab-page.mjs — the Trade and Options dialogs on the Dashboard's Schwab tab. */
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const button = (label, fn, symbol) => `<button class="btn btn-cyan" data-symbol="${esc(symbol)}" onclick="${fn}(this.dataset.symbol)">${label}</button>`;

/** Buttons for one position row, or (no position) for the top of the tab. */
export function schwabButtons(p) {
  if (!p) return `<div style="display:flex;justify-content:flex-end;gap:0.5rem;margin-bottom:0.8rem">${button("Trade", "schTrade", "")}${button("Options", "schChain", "")}</div>`;
  const symbol = p.instrument?.symbol ?? "";
  return p.instrument?.assetType === "OPTION" ? button("Close", "schClose", symbol)
    : p.instrument?.assetType === "EQUITY" || p.instrument?.assetType === "COLLECTIVE_INVESTMENT" ? `${button("Trade", "schTrade", symbol)} ${button("Options", "schChain", symbol)}` : "";
}

function client() {
  const $ = id => document.getElementById(id);
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = n => "$" + Number(n).toFixed(2);
  const field = "background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:7px;color:#fff;font-size:0.85rem;padding:0.45rem 0.6rem;width:100%;box-sizing:border-box";
  const label = (text, control) => '<label style="display:block;font-size:0.7rem;color:rgba(255,255,255,0.45);margin-bottom:0.7rem">' + text + control + "</label>";
  // The system arrow sits hard against the edge: draw our own, inset
  const arrow = "appearance:none;-webkit-appearance:none;padding-right:2rem;cursor:pointer;background:#0b0b0b url(&quot;data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2712%27 height=%2712%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%23999999%27 stroke-width=%272.5%27%3E%3Cpath d=%27M6 9l6 6 6-6%27/%3E%3C/svg%3E&quot;) no-repeat right 0.7rem center;margin-top:0.2rem";
  const select = (id, pairs) => '<select id="' + id + '" style="' + field + ";" + arrow + '">'  + pairs.map(p => '<option value="' + p[0] + '">' + p[1] + "</option>").join("") + "</select>";
  const post = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const get = url => fetch(url).then(r => r.json()).catch(e => ({ error: e.message }));
  const show = (title, html) => { $("schTitle").textContent = title; $("schBody").innerHTML = html; $("schModal").classList.add("open"); };
  const go = (text, cls, fn) => { const b = $("schGo"); b.hidden = !text; b.textContent = text || ""; b.className = cls; b.disabled = false; b.onclick = fn || null; };
  const say = (html, colour) => { $("schNote").innerHTML = '<span style="color:' + (colour || "rgba(255,255,255,0.55)") + '">' + html + "</span>"; };

  // The order form, for shares or for one option contract. Review first, then send.
  function form(symbol, option, preset) {
    const actions = option ? [["BUY_TO_OPEN", "Buy to open"], ["SELL_TO_OPEN", "Sell to open"], ["BUY_TO_CLOSE", "Buy to close"], ["SELL_TO_CLOSE", "Sell to close"]] : [["BUY", "Buy"], ["SELL", "Sell"]];
    show(option ? "Option order" : "Trade", label(option ? "Contract" : "Ticker", '<input id="schSym" autocomplete="off" spellcheck="false" style="' + field + ';text-transform:uppercase" value="' + esc(symbol) + '"' + (option ? " readonly" : "") + ">")
      + '<div id="schQuote" class="hint" style="margin:-0.4rem 0 0.7rem">&nbsp;</div>'
      + label("Action", select("schAction", actions))
      + label(option ? "Contracts" : "Shares", '<input id="schQty" type="number" min="1" step="1" style="' + field + '">')
      + (option ? "" : label("Order type", select("schType", [["LIMIT", "Limit"], ["MARKET", "Market"]])))
      + '<div id="schLimit">' + label("Limit price", '<input id="schPrice" type="number" min="0" step="0.01" style="' + field + '">') + label("Good for", select("schDur", [["DAY", "Today"], ["GOOD_TILL_CANCEL", "Until cancelled"]])) + "</div>"
      + '<div id="schNote" style="font-size:0.8rem;min-height:1.5em"></div>');
    const body = () => ({ symbol: $("schSym").value.trim().toUpperCase(), action: $("schAction").value, quantity: Number($("schQty").value), type: option ? "LIMIT" : $("schType").value, price: Number($("schPrice").value), duration: $("schDur").value });
    const review = () => go("Review order", "modal-confirm-amber", async () => {
      const order = body(); $("schGo").disabled = true; say("Checking…");
      const d = await post("/api/schwab/order-preview", order);
      if (!d.ok) { review(); return say(esc(d.error), "#f87171"); }
      say(esc(d.summary) + d.warnings.map(w => '<div style="color:#d9fbfd;margin-top:0.3rem">' + esc(w) + "</div>").join(""), "#fafafa");
      go("Send to Schwab", order.action.startsWith("SELL") ? "modal-confirm-red" : "modal-confirm-green", async () => {
        $("schGo").disabled = true; $("schGo").textContent = "Sending…";
        const sent = await post("/api/schwab/order", Object.assign(order, { confirm: "PLACE" }));
        go("", "", null);
        say(sent.ok ? "Sent to Schwab. Sent is not filled: check the Orders tab (reload) or Schwab." : esc(sent.error), sent.ok ? "#4ade80" : "#f87171");
      });
    });
    const changed = () => { $("schNote").innerHTML = ""; review(); };
    let seq = 0;
    const quote = async () => {
      const s = $("schSym").value.trim().toUpperCase(), mine = ++seq;
      $("schQuote").innerHTML = "&nbsp;";
      if (!s) return;
      const d = await get("/api/schwab/info?symbol=" + encodeURIComponent(s));
      if (mine !== seq || !$("schQuote")) return;
      if (!d.ok) { $("schQuote").textContent = d.error; return; }
      $("schQuote").textContent = "Bid " + money(d.bid) + " · Ask " + money(d.ask) + " · Last " + money(d.last) + " · Held " + (d.held.short ? "short " + d.held.short : d.held.long) + " · Account …" + d.account;
      if (!$("schPrice").value) $("schPrice").value = ((d.bid && d.ask ? (d.bid + d.ask) / 2 : d.last) || 0).toFixed(2);
      if (preset === "close") { $("schAction").value = d.held.short ? "BUY_TO_CLOSE" : "SELL_TO_CLOSE"; $("schQty").value = d.held.short || d.held.long || ""; }
    };
    $("schBody").oninput = e => {
      if (e.target.id === "schType") $("schLimit").style.display = e.target.value === "LIMIT" ? "" : "none";
      if (e.target.id === "schSym") { $("schPrice").value = ""; clearTimeout(form.timer); form.timer = setTimeout(quote, 400); }
      changed();
    };
    changed(); quote();
    if (!symbol) $("schSym").focus();
  }

  window.schTrade = symbol => form(symbol, false);
  window.schClose = symbol => form(symbol, true, "close");

  window.schChain = symbol => {
    let type = "CALL", data = null, seq = 0;
    show("Options chain", '<div style="display:flex;gap:0.5rem;margin-bottom:0.7rem"><input id="ocSym" placeholder="Ticker" autocomplete="off" style="' + field + ';text-transform:uppercase" value="' + esc(symbol) + '"><button type="button" class="btn btn-cyan" id="ocLoad">Load</button></div>'
      + '<div style="display:flex;gap:0.5rem;margin-bottom:0.7rem">' + select("ocType", [["CALL", "Calls"], ["PUT", "Puts"]]) + select("ocExp", []) + "</div>"
      + '<div id="schNote" style="font-size:0.8rem"></div><div id="ocRows" style="max-height:45vh;overflow:auto"></div>');
    go("", "", null);
    $("schBody").oninput = null;
    const rows = () => {
      const list = (data && data.byExpiry[$("ocExp").value]) || [];
      $("ocRows").innerHTML = list.length ? '<table><thead><tr><th>Strike</th><th>Bid</th><th>Ask</th><th>Delta</th><th></th></tr></thead><tbody>' + list.map(c =>
        "<tr><td>" + money(c.strike) + "</td><td>" + money(c.bid) + "</td><td>" + money(c.ask) + "</td><td>" + (c.delta == null ? "—" : c.delta.toFixed(2)) + '</td><td><button type="button" class="btn btn-cyan" data-s="' + esc(c.symbol) + '">Trade</button></td></tr>').join("") + "</tbody></table>" : "";
      $("ocRows").querySelectorAll("button[data-s]").forEach(b => { b.onclick = () => form(b.dataset.s, true); });
    };
    const load = async () => {
      const s = $("ocSym").value.trim().toUpperCase(), mine = ++seq;
      if (!s) return;
      say("Reading the chain…"); $("ocRows").innerHTML = "";
      const d = await get("/schwab/chains?symbol=" + encodeURIComponent(s) + "&type=" + type);
      if (mine !== seq || !$("ocRows")) return;
      if (d.error || !d.expirations || !d.expirations.length) return say(esc(d.error || "No options found for " + s), "#f87171");
      data = d;
      $("ocExp").innerHTML = d.expirations.map(e => "<option>" + esc(e) + "</option>").join("");
      say((d.underlying ? s + " " + money(d.underlying) + " · " : "") + "20 strikes around the price, expiries within 90 days.");
      rows();
    };
    $("ocLoad").onclick = load;
    $("ocSym").onkeydown = e => { if (e.key === "Enter") load(); };
    $("ocType").onchange = e => { type = e.target.value; load(); };
    $("ocExp").onchange = rows;
    if (symbol) load(); else $("ocSym").focus();
  };
}

export const schwabDialog = () => `<div class="modal-overlay" id="schModal"><div class="modal modal-flow">
  <h3 id="schTitle"></h3><div id="schBody"></div>
  <div class="modal-actions"><button type="button" class="modal-cancel" onclick="document.getElementById('schModal').classList.remove('open')">Close</button><button type="button" id="schGo" class="modal-confirm-green" hidden></button></div>
</div></div><script>(${client.toString()})()</script>`;
