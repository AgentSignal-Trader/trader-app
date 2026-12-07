/**
 * osmosis-page.mjs — the dialogs for Osmosis concentrated positions on the Yield page: Manage
 * (collect, add, remove) and Open a position. Rows are drawn by pools-page.mjs; the work is
 * cosmos/cl-actions.mjs behind POST /api/cosmos/{cl-wallets,cl-pool,cl-preview,cl-run}.
 *
 * The standard modal, with the classes raydium-page.mjs already defines for what is inside
 * (.rd-tabs, .rd-field, .rd-facts, .rd-pick, .rd-warn, .rd-err). A wallet is chosen from rows.
 * Every action is previewed (reads only) before the Sign button exists.
 * The script is a real function turned to text; keep it that way.
 */
export const osmosisScript = () => `(${osmosisClient.toString()})();`;

/** Runs in the page. */
function osmosisClient() {
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const send = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const short = a => (a ? a.slice(0, 9) + "…" + a.slice(-4) : "");
  const num = n => (n == null ? "?" : Number(n).toLocaleString("en-US", { maximumFractionDigits: 6 }));
  const passwords = {};                                 // a vault share's password, for this page only
  let shade = null;

  function close() { if (shade) { shade.remove(); shade = null; } }
  function box(title, body, actions) {
    if (!shade) { shade = document.createElement("div"); shade.className = "modal-overlay open"; document.body.appendChild(shade); }
    shade.innerHTML = '<div class="modal modal-flow"><div class="modal-title">' + esc(title) + '</div><div class="modal-body">' + body + '</div><div class="modal-actions">' + actions + "</div></div>";
    const c = shade.querySelector("[data-os-close]");
    if (c) c.addEventListener("click", () => { const reload = c.getAttribute("data-os-close") === "reload"; close(); if (reload && typeof loadPools === "function") loadPools(true); });
  }
  const closeBtn = (text, reload) => '<button type="button" class="modal-cancel" data-os-close="' + (reload ? "reload" : "") + '">' + esc(text || "Cancel") + "</button>";
  // A vault share asks for its password once; it is then sent with each call for this wallet
  async function post(path, body) {
    let r = await send(path, { ...body, password: passwords[body.wallet] });
    if (r.code === "password_required") {
      const typed = await new Promise(done => {
        box("Vault password", "<p>" + esc(r.error) + '</p><label class="rd-field">Password<input type="password" id="osPw" autocomplete="off"></label>', '<button type="button" class="modal-cancel" id="osPwNo">Cancel</button><button type="button" class="modal-confirm-green" id="osPwGo">Continue</button>');
        const input = shade.querySelector("#osPw");
        shade.querySelector("#osPwNo").addEventListener("click", () => done(null));
        shade.querySelector("#osPwGo").addEventListener("click", () => done(input.value));
        input.addEventListener("keydown", e => { if (e.key === "Enter") done(input.value); });
        input.focus();
      });
      if (!typed) return { ok: false, error: "No password was given. Nothing was signed." };
      passwords[body.wallet] = typed;
      r = await send(path, { ...body, password: typed });
    }
    if (!r.ok && r.code) delete passwords[body.wallet];
    return r;
  }

  const TABS = [["collect", "Collect rewards"], ["add", "Add"], ["remove", "Remove"]];
  const limitField = '<label class="rd-field">Limit: refused if the price moves further than this, %<input id="osLimit" inputmode="decimal" value="1"></label>';
  const rangeFields = s => '<div class="rd-tabs"><button type="button" class="rd-tab' + (s.own ? "" : " on") + '" data-os-range="width">± a width round the price</button><button type="button" class="rd-tab' + (s.own ? " on" : "") + '" data-os-range="own">My own prices</button></div>'
    + (s.own ? '<div class="rd-two"><label class="rd-field">Lowest price (' + esc(s.sym[1]) + " per " + esc(s.sym[0]) + ')<input id="osLo" inputmode="decimal"></label><label class="rd-field">Highest price<input id="osHi" inputmode="decimal"></label></div>'
      : '<label class="rd-field">Width each side of the price, %<input id="osWidth" inputmode="decimal" value="10"></label>');
  const sideFields = s => '<div class="rd-tabs">' + [0, 1].map(i => '<button type="button" class="rd-tab' + (s.side === i ? " on" : "") + '" data-os-side="' + i + '">I name the ' + esc(s.sym[i]) + "</button>").join("") + "</div>"
    + '<label class="rd-field">Amount of ' + esc(s.sym[s.side]) + " (the other token is worked out for the range)" + (s.held ? " · wallet holds " + esc(num(s.held[s.side])) : "") + '<input id="osAmount" inputmode="decimal" placeholder="0"></label>';

  function form(s) {
    let body = "";
    if (s.mode === "manage") body += '<div class="rd-tabs">' + TABS.map(t => '<button type="button" class="rd-tab' + (s.action === t[0] ? " on" : "") + '" data-os-tab="' + t[0] + '">' + t[1] + "</button>").join("") + "</div>";
    body += '<dl class="rd-facts"><dt>Pool</dt><dd>' + esc(s.pair) + " · pool " + esc(s.pool) + (s.fee_pct != null ? " · " + esc(s.fee_pct) + "% fee" : "") + "</dd><dt>Wallet</dt><dd>" + esc(s.wallet.name) + " · " + esc(short(s.wallet.address)) + "</dd>"
      + (s.position ? "<dt>Position</dt><dd>#" + esc(s.position) + "</dd>" : "") + (s.price ? "<dt>Price now</dt><dd>" + esc(s.price) + " " + esc(s.price_unit) + "</dd>" : "") + "</dl>";
    if (s.action === "collect") body += '<p style="font-size:0.8rem;color:rgba(255,255,255,0.6)">Spread rewards and incentives go to the wallet. The liquidity stays where it is.</p>';
    if (s.action === "remove") body += '<label class="rd-field">How much to remove, % (100 closes the position)<input id="osPercent" inputmode="decimal" value="100"></label>';
    if (s.action === "add") body += sideFields(s) + limitField + '<p class="rd-warn">On Osmosis, adding replaces the position with a new one that has a new number.</p>';
    if (s.action === "open") body += rangeFields(s) + sideFields(s) + limitField;
    body += '<div class="rd-err" id="osErr"></div>';
    box(s.mode === "open" ? "Open an Osmosis position" : "Manage position · " + s.pair, body, closeBtn("Close") + '<button type="button" class="modal-confirm-green" id="osPreview">Preview</button>');
    shade.querySelectorAll("[data-os-tab]").forEach(b => b.addEventListener("click", () => { s.action = b.getAttribute("data-os-tab"); form(s); }));
    shade.querySelectorAll("[data-os-range]").forEach(b => b.addEventListener("click", () => { s.own = b.getAttribute("data-os-range") === "own"; form(s); }));
    shade.querySelectorAll("[data-os-side]").forEach(b => b.addEventListener("click", () => { s.side = Number(b.getAttribute("data-os-side")); form(s); }));
    shade.querySelector("#osPreview").addEventListener("click", () => review(s));
  }

  function askOf(s) {
    const v = id => { const el = shade.querySelector("#" + id); return el ? el.value.trim() : undefined; };
    const ask = { pool: s.pool, position: s.position, slippagePct: v("osLimit") || undefined };
    if (s.action === "remove") ask.percent = v("osPercent");
    if (s.action === "add" || s.action === "open") { ask.side = s.side; ask.amount = v("osAmount"); }
    if (s.action === "open") { if (s.own) { ask.priceLower = v("osLo"); ask.priceUpper = v("osHi"); } else ask.widthPct = v("osWidth"); }
    return ask;
  }

  async function review(s) {
    const ask = askOf(s), btn = shade.querySelector("#osPreview");
    btn.disabled = true; btn.textContent = "Checking…"; shade.querySelector("#osErr").textContent = "";
    const p = await post("/api/cosmos/cl-preview", { wallet: s.wallet.id, action: s.action, ask });
    if (!shade) return;
    if (!p.ok) { form(s); shade.querySelector("#osErr").textContent = p.error || "Could not preview"; return; }
    const body = '<dl class="rd-facts">' + p.lines.map(l => "<dt>" + esc(l[0]) + "</dt><dd>" + esc(l[1]) + "</dd>").join("") + "</dl>" + p.notes.map(x => '<p class="rd-warn">' + esc(x) + "</p>").join("")
      + '<p style="font-size:0.76rem;color:rgba(255,255,255,0.5)">Signed by ' + esc(p.wallet) + (p.signs_with === "vault" ? " with the vault and its server" : " with its key") + '. Everything is read again before signing.</p><div class="rd-err" id="osErr"></div>';
    box(p.title + " · " + p.pair, body, '<button type="button" class="modal-cancel" id="osBack">Back</button><button type="button" class="' + (s.action === "remove" ? "modal-confirm-red" : "modal-confirm-green") + '" id="osSign"' + (p.can_start ? "" : " disabled") + ">Sign</button>");
    shade.querySelector("#osBack").addEventListener("click", () => form(s));
    shade.querySelector("#osSign").addEventListener("click", async () => {
      const go = shade.querySelector("#osSign");
      go.disabled = true; go.textContent = "Signing…";
      const r = await post("/api/cosmos/cl-run", { wallet: s.wallet.id, action: s.action, ask: { ...ask, seen_tick: p.tick }, confirm: "CONFIRM" });
      if (!shade) return;
      if (!r.ok) { review(s).then(() => { const e = shade && shade.querySelector("#osErr"); if (e) e.textContent = r.error || "It did not go through. Nothing was signed."; }); return; }
      const link = r.hash ? '<p><a href="https://www.mintscan.io/osmosis/tx/' + esc(r.hash) + '" target="_blank" rel="noopener noreferrer" style="color:#A8F1F7">Transaction ' + esc(String(r.hash).slice(0, 10)) + "… ↗</a></p>" : "";
      if (r.done) box("Done", '<p style="color:#4ade80">' + esc(p.title) + " went through.</p>" + link, closeBtn("Close", true));
      else if (r.confirmed) box("It did not complete", '<p style="color:#f87171">The chain rejected the transaction: ' + esc(r.error || "no reason given") + "</p>" + link, closeBtn("Close", true));
      else box("On its way", '<p style="color:#d9fbfd">Sent, but not seen on chain within a minute. Do not repeat it yet: look the transaction up first.</p>' + link, closeBtn("Close", true));
    });
  }

  /** Manage a position. `row` is an Osmosis row of /api/yield/pools. */
  window.osmosisManage = function (row) {
    form({ mode: "manage", action: "collect", position: row.position, pool: row.pool, pair: row.symbol, sym: String(row.symbol).split("/").concat(["", ""]).slice(0, 2), side: 0, own: false,
      wallet: { id: row.wallet_id, name: row.wallet, address: row.wallet_address } });
  };

  /** Open a position: the wallet, then the pool's number (or the one handed in), then the range and amount. */
  window.osmosisOpen = async function (presetPool) {
    box("Open an Osmosis position", "<p>Reading wallets…</p>", closeBtn("Close"));
    const d = await send("/api/cosmos/cl-wallets", {});
    if (!shade) return;
    if (!d.ok || !d.wallets.length) { box("Open an Osmosis position", "<p>" + esc(d.ok ? "No wallet in the app can sign on Osmosis. Add a Keplr key or a Fast Vault share in Settings → Wallets." : d.error) + "</p>", closeBtn("Close")); return; }
    let picked = d.wallets[0], typed = presetPool || "";
    const draw = message => {
      box("Open an Osmosis position", '<p style="font-size:0.78rem;color:rgba(255,255,255,0.55);margin:0 0 0.4rem">Pay from</p>'
        + d.wallets.map((w, i) => '<button type="button" class="rd-pick' + (w.id === picked.id ? " on" : "") + '" data-i="' + i + '">' + esc(w.name) + "<small>" + esc(short(w.address)) + " · " + (w.signs === "vault" ? "Fast Vault" : "Key wallet") + "</small></button>").join("")
        + '<label class="rd-field" style="margin-top:0.7rem">Concentrated pool number (from the pool\'s page on app.osmosis.zone)<input id="osPool" inputmode="numeric" autocomplete="off" placeholder="1135"></label><div class="rd-err" id="osErr">' + esc(message || "") + "</div>",
        closeBtn("Close") + '<button type="button" class="modal-confirm-green" id="osNext">Next</button>');
      const input = shade.querySelector("#osPool");
      input.value = typed;
      input.addEventListener("input", () => { typed = input.value; });
      shade.querySelectorAll("[data-i]").forEach(b => b.addEventListener("click", () => { picked = d.wallets[Number(b.getAttribute("data-i"))]; draw(); }));
      shade.querySelector("#osNext").addEventListener("click", async () => {
        const btn = shade.querySelector("#osNext");
        btn.disabled = true; btn.textContent = "Reading the pool…";
        const p = await post("/api/cosmos/cl-pool", { wallet: picked.id, pool: typed.trim() });
        if (!shade) return;
        if (!p.ok) return draw(p.error || "Could not read the pool");
        form({ mode: "open", action: "open", position: null, pool: p.pool, pair: p.pair, sym: p.symbols, fee_pct: p.fee_pct, price: p.price, price_unit: p.price_unit, held: p.held, side: 0, own: false, wallet: picked });
      });
    };
    draw();
  };
}
