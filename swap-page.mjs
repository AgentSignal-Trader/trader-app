/**
 * swap-page.mjs — the Swap page (/swap): one card for every network the app can swap on.
 *
 * The card is toknwrks components/swap/CrossChainSwap.tsx rebuilt without a browser wallet:
 * the wallets are the app's own (swap/senders.mjs), a swap is a job on the server
 * (swap/engine.mjs) and this page only draws what the job says. It holds no backend-specific
 * logic: providers, routes and checks all live in swap/.
 *
 * The script is a real function turned to text; keep it that way.
 */

export const SWAP_CSS = `
.sw-wrap { max-width: 560px; margin: 0 auto; }
.sw-card { background: #141414; border: 1px solid rgba(255,255,255,0.1); border-radius: 14px; padding: 1.1rem; }
.sw-side { background: #0d0d0d; border: 1px solid rgba(255,255,255,0.08); border-radius: 11px; padding: 0.8rem 0.9rem; }
.sw-side-head { display: flex; justify-content: space-between; align-items: center; font-size: 0.72rem; color: rgba(255,255,255,0.45); margin-bottom: 0.55rem; }
.sw-row { display: flex; gap: 0.5rem; align-items: center; }
.sw-amount { flex: 1; min-width: 0; background: transparent; border: none; outline: none; color: #fff; font-size: 1.5rem; font-variant-numeric: tabular-nums; padding: 0; }
.sw-amount::placeholder { color: rgba(255,255,255,0.2); }
.sw-out { flex: 1; min-width: 0; font-size: 1.5rem; color: #fff; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sw-out.dim { color: rgba(255,255,255,0.25); }
.sw-pick { display: flex; align-items: center; gap: 0.4rem; background: #1c1c1c; border: 1px solid rgba(255,255,255,0.14); border-radius: 999px; color: #fff; padding: 0.3rem 0.7rem 0.3rem 0.35rem; font-size: 0.88rem; cursor: pointer; white-space: nowrap; }
.sw-pick img, .sw-tok img { width: 22px; height: 22px; border-radius: 50%; background: #222; }
.sw-sel { background: #1c1c1c; border: 1px solid rgba(255,255,255,0.14); border-radius: 7px; color: #fff; font-size: 0.76rem; padding: 0.25rem 0.4rem; max-width: 100%; }
.sw-meta { display: flex; justify-content: space-between; gap: 0.6rem; align-items: center; margin-top: 0.55rem; font-size: 0.74rem; color: rgba(255,255,255,0.5); flex-wrap: wrap; }
.sw-link { background: none; border: none; color: #A8F1F7; font-size: 0.74rem; cursor: pointer; padding: 0; }
.sw-text { width: 100%; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.16); border-radius: 7px; color: #fff; padding: 0.4rem 0.55rem; font-size: 0.78rem; margin-top: 0.45rem; font-family: ui-monospace, monospace; }
.sw-flip { display: flex; justify-content: center; margin: -0.45rem 0; position: relative; z-index: 1; }
.sw-flip button { width: 32px; height: 32px; border-radius: 9px; background: #1c1c1c; border: 3px solid #141414; color: #A8F1F7; cursor: pointer; font-size: 0.95rem; }
.sw-opts { display: flex; justify-content: space-between; align-items: center; font-size: 0.74rem; color: rgba(255,255,255,0.5); margin: 0.8rem 0 0.2rem; }
.sw-opts input { width: 3.4rem; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.16); border-radius: 6px; color: #fff; padding: 0.2rem 0.35rem; font-size: 0.76rem; text-align: right; }
.sw-routes { margin-top: 0.7rem; display: flex; flex-direction: column; gap: 0.45rem; }
.sw-route { border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; padding: 0.6rem 0.75rem; cursor: pointer; font-size: 0.78rem; color: rgba(255,255,255,0.7); background: #0d0d0d; text-align: left; width: 100%; }
.sw-route.on { border-color: #A8F1F7; background: rgba(168,241,247,0.05); }
.sw-route-top { display: flex; justify-content: space-between; gap: 0.6rem; color: #fff; font-size: 0.86rem; }
.sw-route ol { margin: 0.35rem 0 0 1.1rem; padding: 0; font-size: 0.74rem; color: rgba(255,255,255,0.55); }
.sw-facts { display: flex; flex-wrap: wrap; gap: 0.2rem 0.9rem; margin-top: 0.35rem; font-size: 0.72rem; color: rgba(255,255,255,0.45); }
.sw-badge { font-size: 0.66rem; border: 1px solid rgba(74,222,128,0.4); color: #4ade80; border-radius: 999px; padding: 0 0.4rem; margin-left: 0.4rem; }
.sw-note { font-size: 0.75rem; line-height: 1.5; border-radius: 8px; padding: 0.55rem 0.7rem; margin-top: 0.6rem; }
.sw-note.warn { color: #d9fbfd; background: rgba(217,251,253,0.05); border: 1px solid rgba(217,251,253,0.2); }
.sw-note.bad { color: #f87171; background: rgba(248,113,113,0.05); border: 1px solid rgba(248,113,113,0.2); }
.sw-note.info { color: rgba(255,255,255,0.6); background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); }
.sw-go { width: 100%; margin-top: 0.9rem; background: #A8F1F7; color: #000; border: none; border-radius: 10px; padding: 0.7rem; font-size: 0.92rem; font-weight: 600; cursor: pointer; }
.sw-go:disabled { opacity: 0.4; cursor: default; }
.modal.sw-modal { max-width: 460px; max-height: 88vh; overflow: auto; }
.sw-modal dl { display: grid; grid-template-columns: auto 1fr; gap: 0.3rem 1rem; margin: 0 0 0.9rem; font-size: 0.8rem; }
.sw-modal dt { color: rgba(255,255,255,0.45); } .sw-modal dd { margin: 0; color: #fafafa; word-break: break-all; }
.sw-modal p { margin: 0 0 0.7rem; }
.sw-tag { font-size: 0.66rem; border: 1px solid rgba(255,255,255,0.16); color: rgba(255,255,255,0.6); border-radius: 999px; padding: 0 0.4rem; margin-left: 0.4rem; white-space: nowrap; }
.sw-tok.on { background: rgba(168,241,247,0.06); outline: 1px solid rgba(168,241,247,0.35); }
.sw-tok .sw-right { margin-left: auto; color: rgba(255,255,255,0.55); font-size: 0.76rem; font-variant-numeric: tabular-nums; }
.sw-dot { width: 22px; height: 22px; border-radius: 50%; background: rgba(168,241,247,0.12); color: #A8F1F7; display: flex; align-items: center; justify-content: center; font-size: 0.7rem; font-weight: 700; flex-shrink: 0; }
button.sw-sel { cursor: pointer; text-align: left; }
.sw-search { width: 100%; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.18); border-radius: 8px; color: #fff; padding: 0.5rem 0.65rem; font-size: 0.84rem; margin-bottom: 0.6rem; }
.sw-chains { display: flex; flex-wrap: wrap; gap: 0.35rem; margin-bottom: 0.7rem; }
.sw-chip { display: flex; align-items: center; gap: 0.3rem; background: #1c1c1c; border: 1px solid rgba(255,255,255,0.12); border-radius: 999px; color: rgba(255,255,255,0.75); padding: 0.2rem 0.55rem 0.2rem 0.3rem; font-size: 0.72rem; cursor: pointer; }
.sw-chip img { width: 16px; height: 16px; border-radius: 50%; }
.sw-chip.on { border-color: #A8F1F7; color: #fff; }
.sw-tok { display: flex; align-items: center; gap: 0.6rem; width: 100%; background: none; border: none; border-radius: 8px; color: #fff; padding: 0.45rem 0.5rem; cursor: pointer; text-align: left; font-size: 0.84rem; }
.sw-tok:hover { background: rgba(255,255,255,0.05); }
.sw-tok small { display: block; color: rgba(255,255,255,0.4); font-size: 0.7rem; }
.sw-steps { margin: 0 0 0.8rem; padding: 0; list-style: none; font-size: 0.8rem; }
.sw-steps li { padding: 0.25rem 0 0.25rem 1.5rem; position: relative; color: rgba(255,255,255,0.45); }
.sw-steps li::before { content: "○"; position: absolute; left: 0.2rem; }
.sw-steps li.now { color: #fff; } .sw-steps li.now::before { content: "●"; color: #A8F1F7; }
.sw-steps li.done { color: rgba(255,255,255,0.6); } .sw-steps li.done::before { content: "✓"; color: #4ade80; }
.sw-qr { background: #fff; border-radius: 10px; padding: 0.6rem; width: 240px; height: 240px; margin: 0.5rem auto 0.8rem; }
.sw-qr svg { width: 100%; height: 100%; display: block; }
.sw-status { text-align: center; margin: 0.3rem 0 0.5rem; color: #fff; }
.sw-good { color: #4ade80; } .sw-bad { color: #f87171; } .sw-warn { color: #d9fbfd; }
.sw-copy { font-family: ui-monospace, monospace; font-size: 0.78rem; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.14); border-radius: 7px; padding: 0.45rem 0.55rem; word-break: break-all; color: #fff; }
`;

export function renderSwapPage() {
  return `
<div class="sw-wrap">
  <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:0.8rem">
    <h2 style="margin:0;font-size:1.15rem">Swap</h2>
  </div>
  <div id="swTop" style="margin-bottom:0.7rem"></div>
  <div class="sw-card" id="swCard"><p style="color:rgba(255,255,255,0.4);font-size:0.82rem;margin:0">Loading…</p></div>
  <p style="font-size:0.7rem;color:rgba(255,255,255,0.35);line-height:1.5;margin-top:0.8rem">
    Routes come from Uniswap, SwapKit and Osmosis and are priced again at the moment of signing. A swap starts only when you confirm it here.
    A fee of <span id="swFee">0.25</span>% is taken once per swap.
  </p>
</div>
<script>${swapPageScript()}</script>`;
}

export const swapPageScript = () => `(${swapPageClient.toString()})();`;

/** Runs in the page. */
function swapPageClient() {
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const $ = id => document.getElementById(id);
  const get = path => fetch(path).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const post = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body || {}) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const short = a => (a && a.length > 16 ? a.slice(0, 8) + "…" + a.slice(-6) : a || "");
  const img = (src, alt) => (src ? '<img src="' + esc(src) + '" alt="" onerror="this.style.visibility=\'hidden\'">' : '<img alt="" style="visibility:hidden">');

  let cfg = null;
  const s = { from: null, to: null, amount: "", wallet: "", sourceAddress: "", dest: "", destCustom: false, slip: "1", quote: null, routeIndex: 0, quoting: false, quoteError: "", balance: null, seq: 0 };
  const chain = key => cfg.chains.find(c => c.key === key);
  const assetsOn = key => cfg.assets.filter(a => a.chain === key);
  const sendersFor = c => (c.signs === "evm" ? cfg.senders.evm : c.signs === "cosmos" ? cfg.senders.cosmos : c.key === "bitcoin" ? cfg.senders.bitcoin || [] : c.signs === "solana" ? cfg.senders.solana || [] : []).filter(w => w.chains.indexOf(c.key) >= 0);
  const sender = () => { const c = chain(s.from.chain); return sendersFor(c).find(w => w.id === s.wallet) || null; };
  const save = () => { try { localStorage.setItem("swapPair", JSON.stringify({ from: s.from, to: s.to, wallet: s.wallet, slip: s.slip })); } catch (e) {} };

  function pickWallet() {
    const list = sendersFor(chain(s.from.chain));
    if (!list.find(w => w.id === s.wallet)) s.wallet = list.length ? list[0].id : "";
  }
  // Where the swap is received when nothing else is chosen: the paying wallet, when it has an address on that chain.
  function defaultDest() {
    const to = chain(s.to.chain), w = sender();
    if (!w) return "";
    if (to.kind === "evm" && chain(s.from.chain).kind === "evm") return w.address;
    const own = (cfg.own[to.key] || []);
    if (to.kind === "cosmos" && chain(s.from.chain).kind === "cosmos") { const m = own.find(o => o.name === w.name); return m ? m.address : ""; }
    return own.length ? own[0].address : "";
  }

  const needsBtcWallet = r => !!r && r.needs.some(n => n.kind === "bitcoin-wallet");
  function draw() {
    const fc = chain(s.from.chain), tc = chain(s.to.chain), wallets = sendersFor(fc), w = sender();
    const q = s.quote, route = q && q.routes[s.routeIndex];
    const own = cfg.own[tc.key] || [];
    if (!s.destCustom) s.dest = defaultDest();
    // Bitcoin: a wallet in the app pays THORChain routes (with the memo); without one, only a deposit from outside
    if (fc.key === "bitcoin" && w) s.sourceAddress = w.address;
    const walletHtml = fc.signs === "deposit" && !wallets.length
      ? '<input class="sw-text" id="swSource" placeholder="Your own ' + esc(fc.name) + ' address (refunds go there)" value="' + esc(s.sourceAddress) + '">'
      : fc.signs === "none" ? '<div class="sw-note warn" style="margin-top:0.45rem">The app holds no ' + esc(fc.name) + " wallet. " + esc(s.from.symbol) + " can be received here, not paid from here.</div>"
      : wallets.length ? '<button type="button" class="sw-sel" id="swWalletBtn">' + (w ? esc(w.name) + " · " + esc(short(w.address)) : "Choose a wallet") + " ▾</button>"
      : '<span class="sw-warn">No wallet in the app can pay on ' + esc(fc.name) + '. Add one in Settings → Wallets.</span>';
    const destOwn = own.find(o => o.address === s.dest);
    const destHtml = '<button type="button" class="sw-sel" id="swDestBtn">' + (destOwn && !s.destCustom ? esc(destOwn.name) + " · " + esc(short(destOwn.address)) : s.dest ? esc(short(s.dest)) : "Choose an address") + " ▾</button>";

    let routes = "";
    if (s.quoting) routes = '<div class="sw-note info">Getting quotes…</div>';
    else if (q) {
      routes = q.routes.map((r, i) => '<button type="button" class="sw-route' + (i === s.routeIndex ? " on" : "") + '" data-route="' + i + '">'
        + '<div class="sw-route-top"><span>' + esc(r.via.filter((v, k, a) => a.indexOf(v) === k).join(" + ")) + (i === 0 && q.routes.length > 1 ? '<span class="sw-badge">most received</span>' : "") + "</span><span>" + esc(r.amount_out_text) + " " + esc(q.to.symbol) + "</span></div>"
        + (r.steps.length > 1 ? "<ol>" + r.steps.map(st => "<li>" + esc(st.label) + (st.amount_out ? " → " + esc(st.amount_out) : "") + "</li>").join("") + "</ol>" : '<div style="font-size:0.74rem;color:rgba(255,255,255,0.55);margin-top:0.3rem">' + esc(r.steps[0].label) + "</div>")
        + '<div class="sw-facts">'
        + "<span>about " + (r.eta_seconds < 90 ? r.eta_seconds + " s" : Math.round(r.eta_seconds / 60) + " min") + "</span>"
        + (r.gas_usd != null ? "<span>network fee about $" + Number(r.gas_usd).toFixed(2) + "</span>" : "")
        + (r.price_impact_pct != null ? "<span" + (r.price_impact_pct > 2 ? ' class="sw-warn"' : "") + ">price impact " + Number(r.price_impact_pct).toFixed(2) + "%</span>" : "")
        + (r.our_fee ? "<span>fee " + esc(r.our_fee) + "</span>" : "")
        + (r.fee_pct != null && r.fee_pct >= cfg.fee_warn_pct ? '<span class="sw-warn">fees take about ' + Math.round(r.fee_pct) + "%</span>" : "")
        + r.needs.filter(n => n.kind === "gas").map(n => '<span class="sw-warn">needs gas on ' + esc(n.chain) + "</span>").join("")
        + "</div></button>").join("")
        + q.errors.map(e => '<div class="sw-note ' + (q.routes.length ? "info" : "warn") + '">' + esc(e.provider) + ": " + esc(e.message) + "</div>").join("");
    } else if (s.quoteError) routes = '<div class="sw-note bad">' + esc(s.quoteError) + "</div>";

    const over = s.balance && s.balance.raw != null && s.amount && Number(s.amount) > Number(s.balance.balance);
    let why = "";
    if (cfg.dry_run) why = "Dry-run mode: nothing is signed";
    else if (!route) why = s.amount ? (s.quoting ? "Getting quotes…" : "No route") : "Enter an amount";
    else if (fc.signs === "evm" || fc.signs === "cosmos" || fc.signs === "solana" || needsBtcWallet(route)) { if (!w) why = needsBtcWallet(route) ? "This route needs a Bitcoin wallet in the app" : "No wallet to pay from"; else if (over) why = "More than the wallet holds"; }
    if (!why && route && route.needs.some(n => n.kind === "recipient") && !s.dest) why = "Enter where to receive";

    $("swCard").innerHTML =
      '<div class="sw-side"><div class="sw-side-head"><span>From</span><span>' + esc(fc.name) + "</span></div>"
      + '<div class="sw-row"><input class="sw-amount" id="swAmount" inputmode="decimal" placeholder="0" autocomplete="off" value="' + esc(s.amount) + '">'
      + '<button type="button" class="sw-pick" data-pick="from">' + img(s.from.logoURI) + esc(s.from.symbol) + " ▾</button></div>"
      + '<div class="sw-meta"><span style="flex:1;min-width:0">' + walletHtml + "</span>"
      + (s.balance && s.balance.balance != null ? '<span' + (over ? ' class="sw-bad"' : "") + ">Holds " + esc(Number(s.balance.balance).toLocaleString("en-US", { maximumFractionDigits: 6 })) + ' <button type="button" class="sw-link" id="swMax">Max</button></span>' : "") + "</div></div>"
      + '<div class="sw-flip"><button type="button" id="swFlip" title="Swap the two sides">⇅</button></div>'
      + '<div class="sw-side"><div class="sw-side-head"><span>To</span><span>' + esc(tc.name) + "</span></div>"
      + '<div class="sw-row"><div class="sw-out' + (route ? "" : " dim") + '">' + (route ? esc(route.amount_out_text) : "0") + "</div>"
      + '<button type="button" class="sw-pick" data-pick="to">' + img(s.to.logoURI) + esc(s.to.symbol) + " ▾</button></div>"
      + '<div class="sw-meta"><span>Receive at ' + destHtml + "</span></div></div>"
      + '<div class="sw-opts"><span>Limit: the swap is refused if the price moves further than this</span><span><input id="swSlip" inputmode="decimal" value="' + esc(s.slip) + '"> %</span></div>'
      + '<div class="sw-routes">' + routes + "</div>"
      + '<button type="button" class="sw-go" id="swGo"' + (why ? " disabled" : "") + ">" + esc(why || "Review swap") + "</button>";

    const on = (id, ev, f) => { const el = $(id); if (el) el.addEventListener(ev, f); };
    on("swAmount", "input", e => { s.amount = e.target.value.trim(); s.quote = null; requote(600); drawSoft(); });
    on("swSlip", "change", e => { s.slip = e.target.value.trim() || "1"; save(); requote(0); });
    on("swWalletBtn", "click", walletPicker);
    on("swSource", "input", e => { s.sourceAddress = e.target.value.trim(); });
    on("swDestBtn", "click", destPicker);
    on("swMax", "click", () => { s.amount = s.balance.balance; requote(0); draw(); });
    on("swFlip", "click", () => { const a = s.from; s.from = s.to; s.to = a; s.destCustom = false; s.quote = null; pickWallet(); save(); loadBalance(); requote(0); draw(); });
    on("swGo", "click", review);
    document.querySelectorAll("#swCard [data-pick]").forEach(b => b.addEventListener("click", () => picker(b.getAttribute("data-pick"))));
    document.querySelectorAll("#swCard [data-route]").forEach(b => b.addEventListener("click", () => { s.routeIndex = Number(b.getAttribute("data-route")); draw(); }));
  }
  // Typing must not lose the caret: only the button's words change.
  function drawSoft() {
    const go = $("swGo");
    if (go && !s.quote) { go.disabled = true; go.textContent = s.amount ? "Getting quotes…" : "Enter an amount"; }
  }

  let timer = null;
  function requote(delay) {
    clearTimeout(timer);
    s.quote = null; s.quoteError = ""; s.routeIndex = 0;
    if (!(Number(s.amount) > 0)) { s.quoting = false; return; }
    s.quoting = true;
    const mine = ++s.seq;
    timer = setTimeout(async () => {
      const r = await post("/api/swap/quote", { from: s.from, to: s.to, amount: s.amount, slippagePct: Number(s.slip), wallet: s.wallet });
      if (mine !== s.seq) return;                                 // an older answer
      s.quoting = false;
      if (r.ok) s.quote = r; else s.quoteError = r.error || "No quote";
      const el = document.activeElement, id = el && el.id, at = el && el.selectionStart;
      draw();
      if (id && $(id)) { $(id).focus(); try { $(id).setSelectionRange(at, at); } catch (e) {} }
    }, delay);
    if (delay === 0) draw();
  }

  async function loadBalance() {
    s.balance = null;
    const want = s.from.id + "|" + s.wallet;
    if (!s.wallet) return;
    const r = await post("/api/swap/balance", { asset: s.from, wallet: s.wallet });
    if (want !== s.from.id + "|" + s.wallet) return;
    s.balance = r.ok ? r : null;
    const el = document.activeElement, id = el && el.id, at = el && el.selectionStart;
    draw();
    if (id && $(id)) { $(id).focus(); try { $(id).setSelectionRange(at, at); } catch (e) {} }
  }

  // ── dialogs ──────────────────────────────────────────────────────────────────────────
  let shade = null, onClose = null;
  const close = () => { const f = onClose; onClose = null; if (shade) { shade.remove(); shade = null; } if (f) f(); };
  // Every dialog here is the app's standard modal (.modal-overlay / .modal / .modal-title / .modal-body / .modal-actions in the dashboard's CSS).
  function box(title, body, actions, tone) {
    if (!shade) { shade = document.createElement("div"); shade.className = "modal-overlay open"; document.body.appendChild(shade); }
    shade.innerHTML = '<div class="modal sw-modal"><div class="modal-title' + (tone ? " " + tone : "") + '">' + esc(title) + '</div><div class="modal-body">' + body + '</div><div class="modal-actions">' + actions + "</div></div>";
    shade.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", close));
    return shade.firstChild;
  }
  const closeBtn = label => '<button type="button" class="modal-cancel" data-close>' + esc(label || "Cancel") + "</button>";
  const goBtn = (id, label) => '<button type="button" class="modal-confirm-green" id="' + id + '">' + esc(label) + "</button>";
  const kindTag = x => (x.kind === "secure_vault" ? "Secure Vault · phone approves" : x.kind === "fast_vault" ? "Fast Vault · password" : x.kind === "vault" ? "Vultisig vault" : "Key wallet");

  // Which of the app's wallets pays. Each row shows what it holds of the token being paid.
  function walletPicker() {
    const fc = chain(s.from.chain), list = sendersFor(fc);
    const b = box("Pay from", "<p>Wallets in this app that can sign on " + esc(fc.name) + '.</p><div id="swWallets">'
      + list.map((x, i) => '<button type="button" class="sw-tok' + (x.id === s.wallet ? " on" : "") + '" data-i="' + i + '"><span class="sw-dot">' + esc(x.name.slice(0, 1).toUpperCase()) + "</span><span>" + esc(x.name) + '<span class="sw-tag">' + esc(kindTag(x)) + "</span><small>" + esc(short(x.address)) + '</small></span><span class="sw-right" data-bal="' + i + '">…</span></button>').join("")
      + "</div>", closeBtn("Close"));
    b.querySelectorAll("[data-i]").forEach(el => el.addEventListener("click", () => { s.wallet = list[Number(el.getAttribute("data-i"))].id; s.destCustom = false; s.balance = null; save(); close(); loadBalance(); requote(0); draw(); }));
    list.forEach(async (x, i) => {
      const r = await post("/api/swap/balance", { asset: s.from, wallet: x.id });
      const el = shade && shade.querySelector('[data-bal="' + i + '"]');
      if (el) el.textContent = r.ok && r.balance != null ? Number(r.balance).toLocaleString("en-US", { maximumFractionDigits: 6 }) + " " + s.from.symbol : "";
    });
  }

  // Where the swap is received: one of the owner's own addresses on that network, or one typed in.
  function destPicker() {
    const tc = chain(s.to.chain), own = cfg.own[tc.key] || [];
    const b = box("Receive at", (own.length ? "<p>Your own addresses on " + esc(tc.name) + ".</p>" : "<p>The app has no wallet on " + esc(tc.name) + ". Enter the address to receive at.</p>")
      + own.map((o, i) => '<button type="button" class="sw-tok' + (!s.destCustom && o.address === s.dest ? " on" : "") + '" data-i="' + i + '"><span class="sw-dot">' + esc(o.name.slice(0, 1).toUpperCase()) + "</span><span>" + esc(o.name) + "<small>" + esc(short(o.address)) + "</small></span></button>").join("")
      + '<p style="margin:0.9rem 0 0">Another ' + esc(tc.name) + ' address</p><input class="sw-text" id="swDestIn" autocomplete="off" spellcheck="false" placeholder="' + esc(tc.name) + ' address" value="' + esc(s.destCustom ? s.dest : "") + '">'
      + '<p id="swDestErr" class="sw-bad" style="display:none;margin:0.4rem 0 0"></p>'
      + '<p style="margin:0.6rem 0 0;font-size:0.74rem;color:rgba(255,255,255,0.45)">Only routes through SwapKit or THORChain can pay an address other than the wallet that sends. A wrong address cannot be undone.</p>',
      closeBtn() + goBtn("swDestUse", "Use this address"));
    b.querySelectorAll("[data-i]").forEach(el => el.addEventListener("click", () => { s.dest = own[Number(el.getAttribute("data-i"))].address; s.destCustom = false; close(); draw(); }));
    const use = () => {
      const v = b.querySelector("#swDestIn").value.trim(), err = b.querySelector("#swDestErr");
      if (!new RegExp(tc.addressPattern).test(v)) { err.style.display = "block"; err.textContent = "That is not a " + tc.name + " address."; return; }
      s.dest = v; s.destCustom = !own.some(o => o.address.toLowerCase() === v.toLowerCase()); close(); draw();
    };
    b.querySelector("#swDestUse").addEventListener("click", use);
    b.querySelector("#swDestIn").addEventListener("keydown", e => { if (e.key === "Enter") use(); });
  }

  function picker(side) {
    let key = s[side].chain, seq = 0;
    const b = box(side === "from" ? "Pay with" : "Receive", '<div class="sw-chains" id="swChains"></div><input class="sw-search" id="swQ" placeholder="Search a name or symbol, or paste an address" autocomplete="off"><div id="swList"></div>', closeBtn("Close"));
    const chips = () => { b.querySelector("#swChains").innerHTML = cfg.chains.map(c => '<button type="button" class="sw-chip' + (c.key === key ? " on" : "") + '" data-chain="' + esc(c.key) + '">' + img(c.icon) + esc(c.name) + "</button>").join("");
      b.querySelectorAll("[data-chain]").forEach(x => x.addEventListener("click", () => { key = x.getAttribute("data-chain"); chips(); list(); })); };
    const show = (tokens, note) => {
      const other = s[side === "from" ? "to" : "from"].id;
      b.querySelector("#swList").innerHTML = (note ? '<div class="sw-note info" style="margin:0 0 0.5rem">' + esc(note) + "</div>" : "")
        + (tokens.length ? tokens.filter(t => t.id !== other).map((t, i) => '<button type="button" class="sw-tok" data-i="' + i + '">' + img(t.logoURI) + "<span>" + esc(t.symbol) + (t.stock ? ' <span style="font-size:0.66rem;color:#d9fbfd">stock token</span>' : "") + "<small>" + esc(t.name) + "</small></span></button>").join("") : '<p style="color:rgba(255,255,255,0.4);font-size:0.8rem">Nothing found.</p>');
      const shown = tokens.filter(t => t.id !== other);
      b.querySelectorAll("[data-i]").forEach(x => x.addEventListener("click", () => {
        s[side] = shown[Number(x.getAttribute("data-i"))];
        s.destCustom = false; s.quote = null;
        pickWallet(); save(); close(); loadBalance(); requote(0); draw();
      }));
    };
    const list = async () => {
      const q = b.querySelector("#swQ").value.trim(), mine = ++seq;
      if (!q) show(assetsOn(key), null);
      const r = await get("/api/swap/tokens?chain=" + encodeURIComponent(key) + "&q=" + encodeURIComponent(q));
      if (mine !== seq || !shade) return;
      if (r.ok) show(r.tokens, r.note); else show(q ? [] : assetsOn(key), r.error);
    };
    let t = null;
    b.querySelector("#swQ").addEventListener("input", () => { clearTimeout(t); t = setTimeout(list, 250); });
    chips(); list(); b.querySelector("#swQ").focus();
  }

  function review() {
    const q = s.quote, route = q.routes[s.routeIndex], fc = chain(s.from.chain), tc = chain(s.to.chain), w = sender();
    const byDeposit = fc.signs === "deposit" && !needsBtcWallet(route);
    if (byDeposit && !new RegExp(fc.addressPattern).test(s.sourceAddress)) { box("Your " + fc.name + " address", "<p>Enter your own " + esc(fc.name) + " address under From first. If the swap cannot complete, the refund goes there.</p>", closeBtn("Close")); return; }
    const vault = !byDeposit && w && (w.kind === "fast_vault" || w.kind === "secure_vault");
    const needsPw = vault && (w.kind === "fast_vault" || w.encrypted) && !(w.remembered > 0);
    const signs = route.steps.length;
    const heavy = route.fee_pct != null && route.fee_pct >= cfg.fee_warn_pct, consent = heavy && route.fee_pct >= cfg.fee_consent_pct;
    const b = box("Review swap", "<dl>"
      + "<dt>Pay</dt><dd>" + esc(q.amount) + " " + esc(q.from.symbol) + " on " + esc(fc.name) + "</dd>"
      + "<dt>Receive about</dt><dd>" + esc(route.amount_out_text) + " " + esc(q.to.symbol) + " on " + esc(tc.name) + "</dd>"
      + "<dt>Through</dt><dd>" + esc(route.via.filter((v, k, a) => a.indexOf(v) === k).join(" + ")) + "</dd>"
      + "<dt>From</dt><dd>" + (byDeposit ? "your own wallet, by paying a deposit address" : esc(w.name) + " · " + esc(short(w.address))) + "</dd>"
      + (s.dest ? "<dt>Receive at</dt><dd>" + esc(s.dest) + "</dd>" : "")
      + (route.our_fee ? "<dt>Fee</dt><dd>" + esc(route.our_fee) + "</dd>" : "")
      + "<dt>Limit</dt><dd>" + esc(s.slip) + "%</dd></dl>"
      + (route.steps.length > 1 ? "<p>" + signs + " steps, each its own transaction, each sized by what the one before delivered:</p><ol style=\"margin:0 0 0.8rem 1.1rem;padding:0\">" + route.steps.map(st => "<li>" + esc(st.label) + "</li>").join("") + "</ol>" : "")
      + "<p>The price is asked again when each step is signed. An allowance, where one is needed, is for this amount only and is one more transaction.</p>"
      + (heavy ? '<p class="sw-warn"><strong>Fees take about ' + Math.round(route.fee_pct) + "% of this swap.</strong>" + (route.payout_fee ? " " + esc(route.payout_fee) + " of that is a flat network fee for paying out on " + esc(tc.name) + ", the same whatever the size: a larger swap loses a smaller share." : "") + "</p>" : "")
      + (consent ? '<label style="display:flex;align-items:flex-start;gap:0.45rem;font-size:0.78rem;color:#d9fbfd;cursor:pointer;margin-bottom:0.7rem"><input type="checkbox" id="swFeeOk" style="accent-color:#A8F1F7;margin-top:0.15rem">I understand that about ' + Math.round(route.fee_pct) + "% of this swap goes to fees, and want to go ahead.</label>" : "")
      + (byDeposit ? '<p class="sw-warn">Next you are shown an address and an exact amount to pay from your own wallet. Nothing leaves this app.</p>' : "")
      + (w && w.kind === "secure_vault" ? '<p class="sw-warn">Each transaction is approved on ' + esc(w.other || "the vault's other device") + ", which shows it, co-signs it and sends it. A QR code appears here for each one." + (signs > 1 ? "" : "") + "</p>" : "")
      + (needsPw ? '<label style="display:block;font-size:0.75rem;color:rgba(255,255,255,0.55)">' + (w.kind === "fast_vault" ? "Vault password" : "Password of this share") + '<input type="password" class="sw-search" id="swPw" autocomplete="off" style="margin-top:0.25rem"></label><label style="display:flex;align-items:center;gap:0.4rem;font-size:0.74rem;color:rgba(255,255,255,0.55);cursor:pointer"><input type="checkbox" id="swKeep"> Remember it for 10 minutes. Kept in this app\'s memory only, never saved.</label>' : "")
      + '<p id="swErr" class="sw-bad" style="display:none"></p>',
      closeBtn() + goBtn("swConfirm", byDeposit ? "Open deposit address" : "Swap"));
    const go = b.querySelector("#swConfirm"), feeOk = b.querySelector("#swFeeOk");
    if (feeOk) { go.disabled = true; feeOk.addEventListener("change", () => { go.disabled = !feeOk.checked; }); }
    go.addEventListener("click", async () => {
      go.disabled = true; go.textContent = "Starting…";
      const pw = b.querySelector("#swPw"), keep = b.querySelector("#swKeep");
      const r = await post("/api/swap/start", { quote_id: q.quote_id, index: route.index, wallet: s.wallet, password: pw ? pw.value : "", remember: !!(keep && keep.checked), destination: s.dest || "", source_address: s.sourceAddress, fee_ok: !!(feeOk && feeOk.checked), confirm: "SWAP" });
      if (!r.ok) { go.disabled = false; go.textContent = byDeposit ? "Open deposit address" : "Swap"; const e = b.querySelector("#swErr"); e.style.display = "block"; e.textContent = r.error || "Could not start"; return; }
      s.quote = null; follow(r.job);
    });
    const pw = b.querySelector("#swPw"); if (pw) pw.focus();
  }

  function follow(job) {
    let stopped = false, drawnKey = "";
    onClose = () => { stopped = true; refresh(); };
    const show = j => {
      const out = j.outcome;
      if (j.status === "done" && out) {
        onClose = () => { refresh(); };
        box(out.kind === "success" ? "Done" : out.kind === "pending" ? "On its way" : "It did not complete", "<p>" + esc(out.text) + "</p>"
          + (out.links || []).map(l => '<p style="margin:0.2rem 0"><a href="' + esc(l.href) + '" target="_blank" rel="noopener" style="color:#A8F1F7">' + esc(l.label) + " ↗</a></p>").join(""),
          closeBtn("Close"), out.kind === "success" ? "sw-good" : out.kind === "pending" ? "sw-warn" : "sw-bad");
        return;
      }
      const v = j.vault, d = j.deposit;
      const steps = '<ul class="sw-steps">' + j.steps.map((t, i) => '<li class="' + (i < j.step ? "done" : i === j.step ? "now" : "") + '">' + esc(t) + "</li>").join("") + "</ul>";
      const key = (v && v.qr_svg ? "q" + v.id : "") + (d ? "d" + d.address : "") + "|" + j.step + "|" + (v ? v.status + (v.stage ? "s" : "") : "");
      if (key !== drawnKey) {
        drawnKey = key;
        let body = steps;
        if (d) body += '<p>Pay <strong>exactly</strong> this amount to this address from your own ' + esc(d.chain) + " wallet. Pay it once.</p>"
          + (d.qr_svg ? '<div class="sw-qr">' + d.qr_svg + "</div>" : "")
          + '<div class="sw-copy" id="swDepAmt">' + esc(d.amount) + " " + esc(d.symbol) + '</div><div class="sw-copy" style="margin-top:0.4rem">' + esc(d.address) + "</div>"
          + (d.expiresAt ? '<p style="font-size:0.74rem;color:rgba(255,255,255,0.5);margin-top:0.5rem">The address stops accepting payment at ' + esc(new Date(d.expiresAt).toLocaleTimeString()) + ". Do not pay after that.</p>" : "")
          + '<p style="font-size:0.74rem;color:rgba(255,255,255,0.5)">You can close this; the app keeps watching and the swap is shown again when you come back to this page.</p>';
        else if (v && v.qr_svg && !v.stage) body += "<p>Scan with <strong>" + esc((j.signer && j.signer.other) || "the vault's other device") + "</strong>" + (j.signer && j.signer.mine ? ', not with ' + esc(j.signer.mine) : "") + ". It shows the transaction, co-signs it and sends it.</p>"
          + '<div class="sw-qr">' + v.qr_svg + "</div>";
        body += '<p class="sw-status" id="swStatus"></p>';
        // While a swap signs, the button stops it between steps; the dialog stays until the job says how it ended.
        box(j.title || "Swap", body, d ? closeBtn("Close") : '<button type="button" class="modal-cancel" id="swStop">Stop after this step</button>');
        const stop = shade.querySelector("#swStop");
        if (stop) stop.addEventListener("click", async () => { stop.disabled = true; stop.textContent = "Stopping…"; await post("/api/swap/cancel", { id: j.id }); });
      }
      const st = shade && shade.querySelector("#swStatus");
      if (st) st.textContent = v ? (v.stage || (v.status === "joined" ? "Other device joined. Signing…" : v.status === "waiting" ? "Waiting for the other device…" : "Signing…")) : j.text;
    };
    const tick = async () => {
      if (stopped) return;
      const r = await get("/api/swap/job?id=" + encodeURIComponent(job.id));
      if (stopped) return;
      if (r.ok && r.job) { job = r.job; show(job); if (job.status === "done") return; }
      setTimeout(tick, 1000);
    };
    show(job); setTimeout(tick, 600);
  }

  function top() {
    const notes = [];
    if (cfg.dry_run) notes.push('<div class="sw-note warn">Dry-run mode: quotes work, nothing is signed.</div>');
    const p = cfg.pending;
    if (p && p.kind === "continue" && p.held) notes.push('<div class="sw-note warn">A swap from ' + esc(p.from.symbol) + " to " + esc(p.to.symbol) + " stopped partway. The wallet " + (p.held.arriving ? "should receive about " : "holds ") + esc(p.held.amount) + " " + esc(p.held.asset.symbol) + '. <button type="button" class="sw-link" id="swFinish">Finish from there</button> · <button type="button" class="sw-link" id="swDismiss">Dismiss</button></div>');
    if (p && p.kind !== "continue") notes.push('<div class="sw-note warn">A swap of ' + esc(p.amount) + " " + esc(p.from.symbol) + " to " + esc(p.to.symbol) + (p.kind === "deposit" ? " is waiting for your payment" : " is on its way") + '. <button type="button" class="sw-link" id="swResume">Show it</button> · <button type="button" class="sw-link" id="swDismiss">Stop watching</button></div>');
    $("swTop").innerHTML = notes.join("");
    $("swFee").textContent = (cfg.fee_varies ? "up to " : "") + (cfg.fee_bips / 100).toString();
    const on = (id, f) => { const el = $(id); if (el) el.addEventListener("click", f); };
    on("swFinish", () => { s.from = p.held.asset; s.to = p.to; s.amount = p.held.amount; if (p.held.wallet) s.wallet = p.held.wallet; pickWallet(); loadBalance(); requote(0); draw(); });
    on("swDismiss", async () => { await post("/api/swap/dismiss"); refresh(); });
    on("swResume", async () => { const r = await post("/api/swap/resume"); if (r.ok && r.job) follow(r.job); else refresh(); });
  }

  async function refresh() {
    const r = await get("/api/swap/config");
    if (!r.ok) { $("swCard").innerHTML = '<p class="sw-bad">The page could not load: ' + esc(r.error) + "</p>"; return; }
    cfg = r;
    if (!s.from) {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem("swapPair") || "null"); } catch (e) {}
      const known = a => a && a.id && a.chain && cfg.chains.some(c => c.key === a.chain);
      const find = id => cfg.assets.find(a => a.id === id);
      s.from = saved && known(saved.from) ? saved.from : find("base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
      s.to = saved && known(saved.to) ? saved.to : find("base:0x0000000000000000000000000000000000000000");
      if (saved) { s.wallet = saved.wallet || ""; s.slip = saved.slip || "1"; }
    }
    pickWallet(); top(); draw(); loadBalance();
    // A swap being watched is picked up again without asking.
    if (cfg.pending && cfg.pending.kind !== "continue" && cfg.pending.job_id && !shade) follow({ id: cfg.pending.job_id, status: "running", steps: [], step: 0, title: "", text: "" });
  }
  refresh();
}
