/**
 * raydium-page.mjs — the dialogs for Raydium positions on the Yield page: Manage (collect, add,
 * remove, move range) and Open a position. The rows themselves are drawn by pools-page.mjs.
 *
 * Every dialog is the app's standard modal (.modal-overlay › .modal.modal-flow). A wallet is
 * chosen from rows, never a <select>. Each action is previewed (read-only) before the Sign
 * button exists. The script is a real function turned to text; keep it that way.
 */
export const RAYDIUM_CSS = `
.rd-tabs { display: flex; gap: 0.35rem; margin: 0 0 0.9rem; flex-wrap: wrap; }
.rd-tab { background: transparent; border: 1px solid rgba(255,255,255,0.14); color: rgba(255,255,255,0.6); border-radius: 7px; padding: 0.3rem 0.7rem; font-size: 0.76rem; cursor: pointer; }
.rd-tab.on { border-color: #A8F1F7; color: #A8F1F7; background: rgba(168,241,247,0.08); }
.rd-field { display: block; font-size: 0.75rem; color: rgba(255,255,255,0.55); margin: 0 0 0.7rem; }
.rd-field input { width: 100%; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.18); border-radius: 7px; color: #fff; padding: 0.45rem 0.6rem; font-size: 0.84rem; margin-top: 0.25rem; }
.rd-two { display: flex; gap: 0.6rem; } .rd-two > * { flex: 1; min-width: 0; }
.rd-facts { display: grid; grid-template-columns: auto 1fr; gap: 0.25rem 1rem; margin: 0 0 0.8rem; font-size: 0.8rem; }
.rd-facts dt { color: rgba(255,255,255,0.45); } .rd-facts dd { margin: 0; color: #fff; overflow-wrap: anywhere; }
.rd-does { border: 1px solid rgba(168,241,247,0.2); border-radius: 8px; padding: 0.6rem 0.8rem; margin: 0 0 0.8rem; font-size: 0.82rem; }
.rd-does div { display: flex; justify-content: space-between; gap: 1rem; padding: 0.12rem 0; }
.rd-in { color: #4ade80; } .rd-out { color: #fafafa; }
.rd-warn { color: #d9fbfd; font-size: 0.76rem; line-height: 1.45; margin: 0 0 0.6rem; }
.rd-err { color: #f87171; font-size: 0.78rem; margin: 0.4rem 0 0; }
.rd-pick { display: block; width: 100%; text-align: left; background: rgba(255,255,255,0.045); border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; color: #fff; padding: 0.55rem 0.75rem; margin: 0 0 0.4rem; cursor: pointer; font-size: 0.82rem; }
.rd-pick.on { border-color: #A8F1F7; }
.rd-pick small { display: block; color: rgba(255,255,255,0.4); font-size: 0.7rem; margin-top: 0.1rem; }
.rd-steps { margin: 0 0 0.8rem; padding: 0; list-style: none; font-size: 0.8rem; }
.rd-steps li { padding: 0.25rem 0 0.25rem 1.5rem; position: relative; color: rgba(255,255,255,0.45); }
.rd-steps li::before { content: "○"; position: absolute; left: 0.2rem; }
.rd-steps li.now { color: #fff; } .rd-steps li.now::before { content: "●"; color: #A8F1F7; }
.rd-steps li.done { color: rgba(255,255,255,0.6); } .rd-steps li.done::before { content: "✓"; color: #4ade80; }
.rd-qr { background: #fff; border-radius: 10px; padding: 0.6rem; width: 240px; height: 240px; margin: 0.5rem auto 0.8rem; }
.rd-qr svg { width: 100%; height: 100%; display: block; }
.rd-btn { background: transparent; border: 1px solid rgba(168,241,247,0.3); color: #A8F1F7; border-radius: 7px; padding: 0.28rem 0.7rem; font-size: 0.74rem; cursor: pointer; white-space: nowrap; }
.rd-btn:hover { background: rgba(168,241,247,0.08); }
`;

export const raydiumScript = () => `(${raydiumClient.toString()})();`;

/** Runs in the page. */
function raydiumClient() {
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const post = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const get = path => fetch(path).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const short = a => (a ? a.slice(0, 5) + "…" + a.slice(-4) : "");
  const num = (n, d) => (n == null ? "?" : Number(n).toLocaleString("en-US", { maximumFractionDigits: d == null ? 6 : d }));
  const kindTag = w => (w.kind === "secure_vault" ? "Secure Vault · phone approves" : w.kind === "fast_vault" ? "Fast Vault · password" : "Key wallet");
  let shade = null, stopped = false;

  function close() { stopped = true; if (shade) { shade.remove(); shade = null; } }
  function box(title, body, actions) {
    if (!shade) { shade = document.createElement("div"); shade.className = "modal-overlay open"; document.body.appendChild(shade); }
    shade.innerHTML = '<div class="modal modal-flow"><div class="modal-title">' + esc(title) + '</div><div class="modal-body">' + body + '</div><div class="modal-actions">' + actions + "</div></div>";
    const c = shade.querySelector("[data-rd-close]");
    if (c) c.addEventListener("click", () => { close(); if (typeof loadPools === "function") loadPools(true); });
  }
  const closeBtn = text => '<button type="button" class="modal-cancel" data-rd-close>' + esc(text || "Cancel") + "</button>";
  const doesHtml = p => '<div class="rd-does">' + p.does.map(d => '<div><span>' + esc(d.symbol) + (d.note ? ' <span style="color:rgba(255,255,255,0.35);font-size:0.7rem">(' + esc(d.note) + ")</span>" : "") + '</span><span class="' + (d.amount > 0 ? "rd-in" : "rd-out") + '">' + (d.amount > 0 ? "+" : "") + esc(num(d.amount)) + "</span></div>").join("") + "</div>";

  // ── The form of one action ──
  const TABS = [["collect", "Collect fees"], ["add", "Add"], ["remove", "Remove"], ["rerange", "Move range"]];
  const limitField = '<label class="rd-field">Limit: refused if the price moves further than this, %<input id="rdLimit" inputmode="decimal" value="1"></label>';
  const rangeFields = s => '<div class="rd-tabs"><button type="button" class="rd-tab' + (s.own ? "" : " on") + '" data-rd-range="width">± a width round the price</button><button type="button" class="rd-tab' + (s.own ? " on" : "") + '" data-rd-range="own">My own prices</button></div>'
    + (s.own ? '<div class="rd-two"><label class="rd-field">Lower price (' + esc(s.b) + " per " + esc(s.a) + ')<input id="rdLo" inputmode="decimal"></label><label class="rd-field">Upper price<input id="rdHi" inputmode="decimal"></label></div>'
      : '<label class="rd-field">Width each side of the price, %<input id="rdWidth" inputmode="decimal" value="10"></label>');
  const sideFields = s => '<div class="rd-tabs"><button type="button" class="rd-tab' + (s.side === "A" ? " on" : "") + '" data-rd-side="A">I name the ' + esc(s.a) + '</button><button type="button" class="rd-tab' + (s.side === "B" ? " on" : "") + '" data-rd-side="B">I name the ' + esc(s.b) + "</button></div>"
    + '<label class="rd-field">Amount of ' + esc(s.side === "A" ? s.a : s.b) + ' (the other token is worked out for the range)<input id="rdAmount" inputmode="decimal" placeholder="0"></label>';

  function form(s) {
    const p = s.info, pos = p && p.position;
    let body = "";
    if (s.mode === "manage") body += '<div class="rd-tabs">' + TABS.map(t => '<button type="button" class="rd-tab' + (s.action === t[0] ? " on" : "") + '" data-rd-tab="' + t[0] + '">' + t[1] + "</button>").join("") + "</div>";
    body += '<dl class="rd-facts"><dt>Pool</dt><dd>' + esc(s.pair) + (p && p.fee_pct != null ? " · " + esc(num(p.fee_pct, 4)) + "% fee" : "") + "</dd><dt>Wallet</dt><dd>" + esc(s.wallet.name) + " · " + esc(short(s.wallet.address)) + " · " + esc(kindTag(s.wallet)) + "</dd>"
      + (p ? "<dt>Price now</dt><dd>" + esc(num(p.price)) + " " + esc(s.b) + " per " + esc(s.a) + "</dd>" : "")
      + (pos ? "<dt>Range</dt><dd>" + esc(num(pos.price_lower)) + " to " + esc(num(pos.price_upper)) + "</dd><dt>Holds</dt><dd>" + esc(num(pos.amount_a)) + " " + esc(s.a) + " + " + esc(num(pos.amount_b)) + " " + esc(s.b) + "</dd><dt>Uncollected</dt><dd>" + esc(num(pos.fee_a)) + " " + esc(s.a) + " + " + esc(num(pos.fee_b)) + " " + esc(s.b) + "</dd>" : "") + "</dl>";
    if (s.action === "collect") body += '<p style="font-size:0.8rem;color:rgba(255,255,255,0.6)">Fees and rewards go to the wallet. The liquidity stays where it is.</p>';
    if (s.action === "remove") body += '<label class="rd-field">How much to remove, % (100 closes the position)<input id="rdPercent" inputmode="decimal" value="100"></label>' + limitField;
    if (s.action === "add") body += sideFields(s) + limitField;
    if (s.action === "open") body += rangeFields(s) + sideFields(s) + limitField;
    if (s.action === "rerange") body += '<p style="font-size:0.8rem;color:rgba(255,255,255,0.6)">Removes everything, then opens a new position with what came out. Nothing is swapped: what does not fit the new range stays in the wallet.</p>' + rangeFields(s) + limitField;
    body += '<div class="rd-err" id="rdErr"></div>';
    box(s.mode === "open" ? "Open a Raydium position" : "Manage position · " + s.pair, body, closeBtn("Close") + '<button type="button" class="modal-confirm-green" id="rdPreview">Preview</button>');
    shade.querySelectorAll("[data-rd-tab]").forEach(b => b.addEventListener("click", () => { s.action = b.getAttribute("data-rd-tab"); form(s); }));
    shade.querySelectorAll("[data-rd-range]").forEach(b => b.addEventListener("click", () => { s.own = b.getAttribute("data-rd-range") === "own"; form(s); }));
    shade.querySelectorAll("[data-rd-side]").forEach(b => b.addEventListener("click", () => { s.side = b.getAttribute("data-rd-side"); form(s); }));
    shade.querySelector("#rdPreview").addEventListener("click", () => review(s));
  }

  function optionsOf(s) {
    const v = id => { const el = shade.querySelector("#" + id); return el ? el.value.trim() : undefined; };
    const o = { limit_pct: v("rdLimit") };
    if (s.action === "remove") o.percent = v("rdPercent");
    if (s.action === "add" || s.action === "open") { o.side = s.side; o.amount = v("rdAmount"); }
    if (s.action === "open" || s.action === "rerange") { if (s.own) { o.price_lower = v("rdLo"); o.price_upper = v("rdHi"); } else o.width_pct = v("rdWidth"); }
    return o;
  }
  const ask = (s, options) => ({ action: s.action, wallet: s.wallet.id, nft: s.nft, pool: s.pool, options });

  async function review(s) {
    const options = optionsOf(s), err = shade.querySelector("#rdErr"), btn = shade.querySelector("#rdPreview");
    btn.disabled = true; btn.textContent = "Checking…"; err.textContent = "";
    const p = await post("/api/raydium/preview", ask(s, options));
    if (!shade) return;
    if (!p.ok) { btn.disabled = false; btn.textContent = "Preview"; err.textContent = p.error || "Could not preview"; return; }
    const w = p.wallet, needsPw = (w.kind === "fast_vault" || (w.kind === "secure_vault" && w.encrypted)) && !(w.remembered > 0);
    const body = '<ul class="rd-steps">' + p.steps.map((t, i) => '<li class="' + (i === 0 ? "now" : "") + '">' + esc(t) + "</li>").join("") + "</ul>"
      + '<p style="font-size:0.78rem;color:rgba(255,255,255,0.55);margin:0 0 0.4rem">What ' + (p.steps.length > 1 ? "the first step" : "it") + " does to " + esc(w.name) + ", from a read-only run just now:</p>" + doesHtml(p)
      + (p.range ? '<dl class="rd-facts"><dt>New range</dt><dd>' + esc(num(p.range.price_lower)) + " to " + esc(num(p.range.price_upper)) + " " + esc(s.b) + " per " + esc(s.a) + "</dd></dl>" : "")
      + p.warnings.map(x => '<p class="rd-warn">' + esc(x) + "</p>").join("")
      + (needsPw ? '<label class="rd-field">' + (w.kind === "fast_vault" ? "Vault password" : "Password of this share") + '<input type="password" id="rdPw" autocomplete="off"></label><label style="display:flex;gap:0.4rem;align-items:center;font-size:0.74rem;color:rgba(255,255,255,0.5);margin-bottom:0.6rem"><input type="checkbox" id="rdKeep" style="accent-color:#A8F1F7">Remember it for 10 minutes</label>' : "")
      + '<div class="rd-err" id="rdErr"></div>';
    box((s.mode === "open" ? "Open a position" : "Review") + " · " + p.pair, body, '<button type="button" class="modal-cancel" id="rdBack">Back</button><button type="button" class="' + (s.action === "remove" || s.action === "rerange" ? "modal-confirm-red" : "modal-confirm-green") + '" id="rdSign">Sign</button>');
    shade.querySelector("#rdBack").addEventListener("click", () => form(s));
    shade.querySelector("#rdSign").addEventListener("click", async () => {
      const go = shade.querySelector("#rdSign"), pw = shade.querySelector("#rdPw"), keep = shade.querySelector("#rdKeep");
      go.disabled = true; go.textContent = "Starting…";
      const r = await post("/api/raydium/start", { ...ask(s, options), seen_tick: p.seen_tick, password: pw ? pw.value : "", remember: !!(keep && keep.checked), confirm: "CONFIRM" });
      if (!shade) return;
      if (!r.ok) { go.disabled = false; go.textContent = "Sign"; shade.querySelector("#rdErr").textContent = r.error || "Could not start"; return; }
      follow(r.job);
    });
  }

  function follow(job) {
    stopped = false;
    let drawn = "";
    const show = j => {
      const out = j.outcome;
      if (j.status === "done" && out) {
        box(out.kind === "success" ? "Done" : out.kind === "pending" ? "On its way" : "It did not complete", '<p style="color:' + (out.kind === "success" ? "#4ade80" : out.kind === "pending" ? "#d9fbfd" : "#f87171") + '">' + esc(out.text) + "</p>"
          + (out.links || []).map(l => '<p style="margin:0.2rem 0"><a href="' + esc(l.href) + '" target="_blank" rel="noopener" style="color:#A8F1F7">' + esc(l.label) + " ↗</a></p>").join(""), closeBtn("Close"));
        return;
      }
      const v = j.vault, key = (v && v.qr_svg ? "q" + v.id : "") + "|" + j.step + "|" + (v ? v.status + (v.stage ? "s" : "") : "");
      if (key !== drawn) {
        drawn = key;
        let body = '<ul class="rd-steps">' + j.steps.map((t, i) => '<li class="' + (i < j.step ? "done" : i === j.step ? "now" : "") + '">' + esc(t) + "</li>").join("") + "</ul>";
        if (v && v.qr_svg && !v.stage) body += "<p>Scan with <strong>" + esc((j.signer && j.signer.other) || "the vault's other device") + "</strong>" + (j.signer && j.signer.mine ? ", not with " + esc(j.signer.mine) : "") + ". It co-signs the transaction and sends it. A Solana transaction is only good for about a minute.</p>" + '<div class="rd-qr">' + v.qr_svg + "</div>";
        body += '<p style="text-align:center;font-size:0.82rem" id="rdStatus"></p>';
        box(j.title, body, '<button type="button" class="modal-cancel" id="rdStop">Stop after this step</button>');
        const stop = shade.querySelector("#rdStop");
        stop.addEventListener("click", async () => { stop.disabled = true; stop.textContent = "Stopping…"; await post("/api/raydium/cancel", { id: j.id }); });
      }
      const st = shade && shade.querySelector("#rdStatus");
      if (st) st.textContent = v ? (v.stage || (v.status === "joined" ? "Other device joined. Signing…" : v.status === "waiting" ? "Waiting for the other device…" : "Signing…")) : j.text;
    };
    const tick = async () => {
      if (stopped || !shade) return;
      const r = await get("/api/raydium/job?id=" + encodeURIComponent(job.id));
      if (stopped || !shade) return;
      if (r.ok && r.job) { job = r.job; show(job); if (job.status === "done") return; }
      setTimeout(tick, 1000);
    };
    show(job); tick();
  }

  /** Manage a position. `row` is a Raydium row of /api/yield/pools. */
  window.raydiumManage = async function (row) {
    const names = String(row.symbol).split("/");
    const s = { mode: "manage", action: "collect", nft: row.nft, pool: row.pool, pair: row.symbol, a: names[0], b: names[1] || "", side: "A", own: false, wallet: { id: row.wallet_id, name: row.wallet, address: row.wallet_address, kind: row.wallet_kind }, info: null };
    box("Manage position · " + s.pair, "<p>Reading the position…</p>", closeBtn("Close"));
    const p = await get("/api/raydium/pool?nft=" + encodeURIComponent(row.nft) + "&wallet=" + encodeURIComponent(row.wallet_id));
    if (!shade) return;
    if (!p.ok) { box("Manage position · " + s.pair, '<p class="rd-err">' + esc(p.error || "The position could not be read") + "</p>", closeBtn("Close")); return; }
    s.info = p; s.a = p.token_a.symbol; s.b = p.token_b.symbol; s.pair = p.pair;
    form(s);
  };

  /** Open a position: wallet, then the pool's address, then the range and amount. */
  window.raydiumOpen = async function (presetPool) {
    box("Open a Raydium position", "<p>Reading wallets…</p>", closeBtn("Close"));
    const d = await get("/api/raydium/wallets");
    if (!shade) return;
    if (!d.ok || !d.wallets.length) { box("Open a Raydium position", "<p>" + esc(d.ok ? "No wallet in the app can sign on Solana. Add one in Settings → Wallets." : d.error) + "</p>", closeBtn("Close")); return; }
    let picked = d.wallets[0];
    const draw = () => {
      box("Open a Raydium position", '<p style="font-size:0.78rem;color:rgba(255,255,255,0.55);margin:0 0 0.4rem">Pay from</p>'
        + d.wallets.map((w, i) => '<button type="button" class="rd-pick' + (w.id === picked.id ? " on" : "") + '" data-i="' + i + '">' + esc(w.name) + "<small>" + esc(short(w.address)) + " · " + esc(kindTag(w)) + "</small></button>").join("")
        + '<label class="rd-field" style="margin-top:0.7rem">Raydium concentrated pool address (from the pool\'s page on raydium.io)<input id="rdPool" autocomplete="off" spellcheck="false" placeholder="Pool ID"></label><div class="rd-err" id="rdErr"></div>',
        closeBtn("Close") + '<button type="button" class="modal-confirm-green" id="rdNext">Next</button>');
      if (presetPool) { shade.querySelector("#rdPool").value = presetPool; presetPool = null; }
      shade.querySelectorAll("[data-i]").forEach(b => b.addEventListener("click", () => { const keep = shade.querySelector("#rdPool").value; picked = d.wallets[Number(b.getAttribute("data-i"))]; draw(); shade.querySelector("#rdPool").value = keep; }));
      shade.querySelector("#rdNext").addEventListener("click", async () => {
        const pool = shade.querySelector("#rdPool").value.trim(), btn = shade.querySelector("#rdNext");
        btn.disabled = true; btn.textContent = "Reading the pool…";
        const p = await get("/api/raydium/pool?address=" + encodeURIComponent(pool) + "&wallet=" + encodeURIComponent(picked.id));
        if (!shade) return;
        if (!p.ok) { btn.disabled = false; btn.textContent = "Next"; shade.querySelector("#rdErr").textContent = p.error || "Could not read the pool"; return; }
        form({ mode: "open", action: "open", pool, nft: null, pair: p.pair, a: p.token_a.symbol, b: p.token_b.symbol, side: "A", own: false, wallet: picked, info: p });
      });
    };
    draw();
  };
}
