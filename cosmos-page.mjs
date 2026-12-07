/**
 * Screens for Cosmos key wallets: the Settings section that adds and removes
 * them, and the dialog that claims staking rewards from the Wallets tab.
 *
 * Page scripts are real functions turned to text (`.toString()`), so a stray
 * apostrophe in a message cannot break the page.
 */
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** `wallets`: wallet-book entries of kind cosmos_key. */
export function renderCosmosKeysSection(wallets, { keychain = true } = {}) {
  const rows = wallets.map(w => `<div style="display:flex;align-items:center;gap:0.75rem;padding:0.5rem 0;border-top:1px solid rgba(255,255,255,0.06);flex-wrap:wrap">
      <span style="font-weight:600;font-size:0.82rem;min-width:9rem">${esc(w.name)}</span>
      <span style="font-family:ui-monospace,monospace;font-size:0.72rem;color:rgba(255,255,255,0.5);flex:1;min-width:14rem;overflow-wrap:anywhere">${esc(w.address)}</span>
      <span style="font-size:0.7rem;color:${w.key_missing ? "#f87171" : "#4ade80"}">${w.key_missing ? "Key missing from the Keychain" : "Key in the Keychain"}</span>
      <button type="button" data-id="${esc(w.id)}" data-name="${esc(w.name)}" class="ck-remove" style="background:none;border:1px solid rgba(248,113,113,0.3);color:#f87171;border-radius:6px;padding:0.2rem 0.55rem;font-size:0.72rem;cursor:pointer">Remove</button>
    </div>`).join("");
  const field = "background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:7px;color:#fff;font-size:0.78rem;padding:0.45rem 0.6rem";
  const html = `<div id="cosmosKeys">
    <p class="section-label" style="margin:1.4rem 0 0.4rem">Cosmos wallets (Keplr key)</p>
    <p style="font-size:0.75rem;color:rgba(255,255,255,0.4);margin-bottom:0.7rem;line-height:1.5">A wallet the app can sign for on Cosmos Hub, Osmosis, Akash and the other chains that share a key. The key is kept in the macOS Keychain only. Every action shows what it will do and cost before it is signed.</p>
    <p style="font-size:0.75rem;color:rgba(255,255,255,0.4);margin-bottom:0.7rem;line-height:1.5">Paste the wallet's private key, or its recovery phrase. From a phrase the app works out the Cosmos key the way Keplr does and keeps only that key: the phrase is not stored. A phrase controls every account made from it, so only type it on a computer you trust.</p>
    ${rows || `<p style="font-size:0.78rem;color:rgba(255,255,255,0.3);margin-bottom:0.6rem">None yet.</p>`}
    ${keychain ? `<div style="display:flex;gap:0.5rem;align-items:center;margin-top:0.7rem;flex-wrap:wrap">
      <input id="ckName" placeholder="Name" maxlength="40" style="${field};flex:1;min-width:9rem" />
      <input id="ckKey" type="password" autocomplete="off" spellcheck="false" placeholder="Private key, or recovery phrase" style="${field};flex:2;min-width:16rem;font-family:ui-monospace,monospace" />
      <label style="font-size:0.72rem;color:rgba(255,255,255,0.45);display:flex;align-items:center;gap:0.35rem" title="Only used with a recovery phrase. Keplr's first account is 0; an account added later under the same phrase is 1, 2, …">Account
        <input id="ckAccount" type="number" min="0" max="99" step="1" value="0" style="${field};width:4.2rem" /></label>
      <button type="button" class="btn btn-cyan" id="ckCheck">Check address</button>
    </div>
    <div id="ckFound" style="display:none;margin-top:0.6rem;padding:0.7rem 0.85rem;border:1px solid rgba(168,241,247,0.2);border-radius:8px;font-size:0.78rem;line-height:1.5">
      <div><span id="ckFrom">This key controls</span> <span id="ckAddr" style="font-family:ui-monospace,monospace;color:#A8F1F7;overflow-wrap:anywhere"></span></div>
      <div style="color:rgba(255,255,255,0.5);margin:0.2rem 0 0.6rem">Check it against the address Keplr shows for Cosmos Hub. If it matches, save it. If it does not and you pasted a phrase, try the next account number.</div>
      <button type="button" class="btn btn-cyan" id="ckSave">Save to the Keychain</button>
    </div>` : `<p style="font-size:0.78rem;color:#d9fbfd">No Keychain is available here, so a Cosmos key cannot be saved.</p>`}
    <div id="ckError" style="display:none;font-size:0.75rem;color:#f87171;margin-top:0.5rem"></div>
  </div>`;
  return { html, script: `(${keysScript.toString()})();` };
}

function keysScript() {
  const box = document.getElementById("cosmosKeys");
  if (!box) return;
  const el = id => document.getElementById(id);
  const post = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const fail = msg => { const e = el("ckError"); e.textContent = msg; e.style.display = msg ? "block" : "none"; };
  const say = (msg, kind) => { if (typeof showToast === "function") showToast(msg, kind); };

  const check = el("ckCheck");
  if (check) {
    const changed = () => { el("ckFound").style.display = "none"; fail(""); };
    el("ckKey").addEventListener("input", changed);
    el("ckAccount").addEventListener("input", changed);
    const account = () => Number(el("ckAccount").value || 0);
    check.addEventListener("click", async () => {
      fail("");
      const d = await post("/api/cosmos/key-preview", { key: el("ckKey").value, account: account() });
      if (!d.ok) return fail(d.error || "Could not read the key");
      el("ckFrom").textContent = d.from === "phrase" ? "Account " + d.account + " of this phrase is" : "This key controls";
      el("ckAddr").textContent = d.address;
      el("ckFound").style.display = "block";
    });
    el("ckSave").addEventListener("click", async () => {
      fail("");
      const btn = el("ckSave");
      btn.disabled = true;
      const d = await post("/api/cosmos/key-add", { name: el("ckName").value, key: el("ckKey").value, account: account() });
      btn.disabled = false;
      if (!d.ok) return fail(d.error || "Could not save");
      el("ckKey").value = "";
      say("Saved " + d.name, "ok");
      setTimeout(() => location.reload(), 800);
    });
  }
  box.querySelectorAll(".ck-remove").forEach(btn => btn.addEventListener("click", async () => {
    const typed = prompt("Remove " + btn.dataset.name + " and delete its key from the Keychain? The app will no longer be able to sign for it. Keep your own copy of the key first.\n\nType REMOVE to confirm.");
    if (typed !== "REMOVE") return;
    const d = await post("/api/cosmos/key-remove", { id: btn.dataset.id, confirm: "REMOVE" });
    if (!d.ok) return fail(d.error || "Could not remove");
    say("Removed", "ok");
    setTimeout(() => location.reload(), 800);
  }));
}

/** The buttons under a key wallet's card on the Wallets tab. `claims` from claimableChains(). */
export function renderClaimButtons(walletId, claims) {
  if (!claims.length) return "";
  const amount = n => (n >= 100 ? n.toFixed(1) : n >= 1 ? n.toFixed(3) : +n.toPrecision(3));
  return `<div class="ca-row">${claims.map(c => `<button type="button" class="ca-btn" data-wallet="${esc(walletId)}" data-chain="${esc(c.chain_key)}">Claim ${amount(c.amount)} ${esc(c.symbol)} rewards${c.value_usd != null && c.value_usd >= 0.01 ? ` <span>$${c.value_usd.toFixed(2)}</span>` : ""}</button>`).join("")}</div>`;
}

/** "Move …" buttons under a signing wallet's card. `options` from movable() in cosmos/ibc.mjs. */
export function renderMoveButtons(walletId, options) {
  if (!options.length) return "";
  const amount = n => (n >= 100 ? n.toFixed(1) : n >= 1 ? n.toFixed(3) : +n.toPrecision(3));
  return `<div class="ca-row">${options.map(o => `<button type="button" class="ca-move" data-wallet="${esc(walletId)}" data-from="${esc(o.from)}" data-to="${esc(o.to)}" data-symbol="${esc(o.symbol)}" data-from-name="${esc(o.from_name)}" data-to-name="${esc(o.to_name)}">Move ${esc(o.symbol)} <span>${amount(o.amount)} on ${esc(o.from_name)}</span> → ${esc(o.to_name)}</button>`).join("")}</div>`;
}

/** "Swap … to USDC" buttons for what a signing wallet holds on Osmosis. `options` from swappable() in cosmos/swap.mjs. */
export function renderSwapButtons(walletId, options) {
  if (!options.length) return "";
  const amount = n => (n >= 100 ? n.toFixed(1) : n >= 1 ? n.toFixed(3) : +n.toPrecision(3));
  return `<div class="ca-row">${options.map(o => `<button type="button" class="ca-swap" data-wallet="${esc(walletId)}" data-denom="${esc(o.denom)}" data-symbol="${esc(o.symbol)}">Swap ${esc(o.symbol)} <span>${amount(o.amount)} on Osmosis</span> → USDC</button>`).join("")}</div>`;
}

export const COSMOS_ACTIONS_CSS = `
.ca-row { display: flex; gap: 0.5rem; flex-wrap: wrap; padding: 0.75rem 1rem 0.9rem; border-top: 1px solid rgba(255,255,255,0.06); }
.ca-btn, .ca-move, .ca-swap { background: rgba(168,241,247,0.06); border: 1px solid rgba(168,241,247,0.25); color: #A8F1F7; border-radius: 7px; padding: 0.35rem 0.75rem; font-size: 0.76rem; cursor: pointer; }
.ca-btn:hover, .ca-move:hover, .ca-swap:hover { background: rgba(168,241,247,0.12); }
.ca-move { border-color: rgba(255,255,255,0.2); color: #e4e4e7; background: rgba(255,255,255,0.04); }
.ca-amount { display: flex; gap: 0.5rem; align-items: center; margin: 0 0 0.9rem; }
.ca-amount input { flex: 1; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.15); border-radius: 7px; color: #fff; font-size: 0.9rem; padding: 0.45rem 0.6rem; font-variant-numeric: tabular-nums; }
.ca-amount button { background: transparent; border: 1px solid rgba(255,255,255,0.2); color: rgba(255,255,255,0.75); border-radius: 7px; padding: 0.4rem 0.7rem; font-size: 0.76rem; cursor: pointer; }
.ca-btn span, .ca-move span, .ca-swap span { color: rgba(255,255,255,0.45); margin-left: 0.3rem; }
.ca-box dl { display: grid; grid-template-columns: auto 1fr; gap: 0.4rem 1rem; margin: 0 0 0.9rem; }
.ca-box dt { color: rgba(255,255,255,0.5); }
.ca-box dd { text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.ca-note { color: #d9fbfd; font-size: 0.78rem; line-height: 1.45; margin-bottom: 0.4rem; }
.ca-err { color: #f87171; font-size: 0.8rem; line-height: 1.45; }
.ca-ok { color: #4ade80; font-size: 0.82rem; line-height: 1.5; }
.cs-steps { margin: 0.2rem 0 0.8rem; padding: 0; list-style: none; font-size: 0.8rem; }
.cs-steps li { padding: 0.22rem 0 0.22rem 1.5rem; position: relative; color: rgba(255,255,255,0.5); }
.cs-steps li::before { content: "○"; position: absolute; left: 0.2rem; }
.cs-steps li.now { color: #fff; } .cs-steps li.now::before { content: "●"; color: #A8F1F7; }
.cs-steps li.done { color: rgba(255,255,255,0.65); } .cs-steps li.done::before { content: "✓"; color: #4ade80; }
.ca-stake { border: 1px solid rgba(168,241,247,0.4); color: #A8F1F7; background: transparent; border-radius: 7px; padding: 0.3rem 0.7rem; font-size: 0.76rem; cursor: pointer; white-space: nowrap; }
.sk-box.modal-flow { width: min(720px, 94vw); max-width: 720px; }
.sk-tabs { display: flex; gap: 0.4rem; flex-wrap: wrap; margin: 0 0 0.7rem; }
.sk-tabs button { background: transparent; border: 1px solid rgba(255,255,255,0.15); color: rgba(255,255,255,0.6); border-radius: 7px; padding: 0.3rem 0.7rem; font-size: 0.76rem; cursor: pointer; }
.sk-tabs button.on { border-color: #A8F1F7; color: #A8F1F7; }
.sk-sum { font-size: 0.76rem; color: rgba(255,255,255,0.55); margin: 0 0 0.7rem; }
.sk-list { max-height: 15rem; overflow-y: auto; border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; margin: 0 0 0.8rem; }
.sk-row { display: grid; grid-template-columns: 1fr 4.5rem 3.5rem 7rem 6rem; gap: 0.5rem; width: 100%; text-align: right; background: transparent; border: 0; border-bottom: 1px solid rgba(255,255,255,0.06); color: #e4e4e7; font-size: 0.74rem; padding: 0.4rem 0.6rem; font-variant-numeric: tabular-nums; }
button.sk-row { cursor: pointer; }
button.sk-row.on { background: rgba(168,241,247,0.12); }
.sk-row span:first-child { text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sk-head { color: rgba(255,255,255,0.4); position: sticky; top: 0; background: #141414; }
.sk-Active { color: #4ade80; } .sk-Jailed { color: #f87171; } .sk-Inactive { color: #d9fbfd; }
.sk-find { width: 100%; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.15); border-radius: 7px; color: #fff; font-size: 0.8rem; padding: 0.4rem 0.6rem; margin: 0 0 0.5rem; }
`;

export const cosmosActionsScript = () => `(${actionsScript.toString()})();`;

function actionsScript() {
  const send_ = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  // A vault share's password, kept for this page only (gone when it is left or reloaded)
  const passwords = {};
  const askPassword = message => new Promise(done => {
    const back = node("div", "modal-overlay open"), box = node("div", "modal");
    back.appendChild(box);
    box.appendChild(node("div", "modal-title", "Vault password"));
    box.appendChild(node("div", "modal-body", message));
    const input = node("input");
    input.type = "password"; input.autocomplete = "off"; input.setAttribute("aria-label", "Vault password");
    box.appendChild(input);
    const acts = node("div", "modal-actions");
    box.appendChild(acts);
    const finish = value => { back.remove(); done(value); };
    const cancel = node("button", "modal-cancel", "Cancel"), go = node("button", "modal-confirm-green", "Continue");
    cancel.type = go.type = "button";
    cancel.addEventListener("click", () => finish(null));
    go.addEventListener("click", () => finish(input.value));
    input.addEventListener("keydown", e => { if (e.key === "Enter") finish(input.value); });
    acts.appendChild(cancel); acts.appendChild(go);
    document.body.appendChild(back);
    input.focus();
  });
  const post = async (path, body) => {
    let r = await send_(path, { ...body, password: passwords[body.wallet] });
    if (r.code === "password_required") {
      const typed = await askPassword(r.error);
      if (!typed) return { ok: false, error: "No password was given. Nothing was signed." };
      passwords[body.wallet] = typed;
      r = await send_(path, { ...body, password: typed });
    }
    if (!r.ok) delete passwords[body.wallet];
    return r;
  };
  const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const num = n => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : String(+n.toPrecision(4)));
  const usd = v => (v == null ? "" : v < 0.01 ? " (under $0.01)" : " ($" + v.toFixed(2) + ")");

  async function open(wallet, chain) {
    const back = node("div", "modal-overlay open"), box = node("div", "modal modal-flow ca-box");
    back.appendChild(box);
    document.body.appendChild(back);
    const close = () => back.remove();
    const acts = () => { const a = node("div", "modal-actions"); box.appendChild(a); return a; };
    const button = (parent, label, cls, fn) => { const b = node("button", cls, label); b.type = "button"; b.addEventListener("click", fn); parent.appendChild(b); return b; };

    box.appendChild(node("h3", "", "Claim staking rewards"));
    const wait = node("p", "", "Reading the rewards and working out the fee…");
    box.appendChild(wait);
    const p = await post("/api/cosmos/claim-preview", { wallet, chain });
    wait.remove();
    if (!p.ok) { box.appendChild(node("p", "ca-err", p.error || "Could not prepare the claim.")); button(acts(), "Close", "modal-cancel", close); return; }

    const dl = node("dl");
    const row = (k, v) => { dl.appendChild(node("dt", "", k)); dl.appendChild(node("dd", "", v)); };
    row("Wallet", p.wallet);
    row("Chain", p.chain);
    row("Address", p.address);
    row("Rewards", num(p.amount) + " " + p.symbol + usd(p.value_usd));
    if (p.service_fee > 0) row("Service fee (" + p.service_fee_pct + "% of rewards)", num(p.service_fee) + " " + p.symbol + usd(p.service_fee_usd));
    row("You receive", num(p.service_fee > 0 ? p.net : p.amount) + " " + p.symbol + usd(p.service_fee > 0 ? p.net_usd : p.value_usd));
    row("From", p.validators + (p.validators === 1 ? " validator" : " validators"));
    row("Network fee", num(p.fee) + " " + p.symbol + usd(p.fee_usd));
    box.appendChild(dl);
    for (const n of p.notes) box.appendChild(node("p", "ca-note", n));
    box.appendChild(node("p", "", "The rewards go to this same wallet. Your stake is not touched."));
    const a = acts();
    button(a, "Cancel", "modal-cancel", close);
    button(a, "Claim and swap to USDC…", "modal-cancel", () => { close(); openClaimSwap(wallet, chain); });
    const go = button(a, "Sign and claim", "modal-confirm-green", async () => {
      go.disabled = true; go.textContent = "Signing…";
      const d = await post("/api/cosmos/claim", { wallet, chain, confirm: "CLAIM" });
      a.remove();
      if (!d.ok) box.appendChild(node("p", "ca-err", d.error || "The claim failed."));
      else if (d.confirmed && d.done) box.appendChild(node("p", "ca-ok", "Claimed. Transaction " + d.hash));
      else if (d.confirmed) box.appendChild(node("p", "ca-err", "The chain rejected the transaction: " + (d.error || "no reason given") + ". Transaction " + d.hash));
      else box.appendChild(node("p", "ca-note", "Sent, but not confirmed within a minute. Do not claim again yet: look up transaction " + d.hash + " first."));
      button(acts(), "Close", "modal-cancel", () => { close(); if (d.ok && d.done) location.reload(); });
    });
    if (p.can_pay_fee === false) go.disabled = true;
  }

  // Claim, move to Osmosis and swap to USDC, as one job the dialog follows (cosmos/claim-swap.mjs)
  async function openClaimSwap(wallet, chain) {
    const back = node("div", "modal-overlay open"), box = node("div", "modal modal-flow ca-box");
    back.appendChild(box);
    document.body.appendChild(back);
    let closed = false;
    const close = () => { closed = true; back.remove(); };
    const button = (parent, label, cls, fn) => { const b = node("button", cls, label); b.type = "button"; b.addEventListener("click", fn); parent.appendChild(b); return b; };
    const steps = (list, at, doneAll) => { const ul = node("ul", "cs-steps"); list.forEach((t, i) => ul.appendChild(node("li", doneAll || i < at ? "done" : i === at ? "now" : "", t))); return ul; };
    let percent = 100;

    async function draw() {
      box.textContent = "";
      box.appendChild(node("h3", "", "Claim and swap to USDC"));
      const wait = node("p", "", "Reading the rewards and working out the fees…");
      box.appendChild(wait);
      const p = await post("/api/cosmos/claim-swap-preview", { wallet, chain, percent });
      if (closed) return;
      wait.remove();
      if (!p.ok) { box.appendChild(node("p", "ca-err", p.error || "Could not prepare this.")); const a = node("div", "modal-actions"); box.appendChild(a); button(a, "Close", "modal-cancel", close); return; }
      const field = node("label", "ca-amount", "Share of the rewards to swap, % ");
      const input = node("input"); input.type = "text"; input.inputMode = "decimal"; input.value = String(percent); input.style.flex = "0 0 5rem";
      field.appendChild(input);
      const again = node("button", "ca-btn", "Update"); again.type = "button"; again.style.marginLeft = "0.5rem";
      again.addEventListener("click", () => { const n = Number(input.value); if (n >= 1 && n <= 100) { percent = n; draw(); } });
      field.appendChild(again);
      box.appendChild(field);
      const dl = node("dl");
      const row = (k, v) => { dl.appendChild(node("dt", "", k)); dl.appendChild(node("dd", "", v)); };
      row("Wallet", p.wallet + " · " + p.chain);
      row("Rewards", num(p.claimed) + " " + p.symbol + usd(p.claimed_usd));
      if (p.service_fee > 0) row("Service fee (" + p.service_fee_pct + "% of rewards)", num(p.service_fee) + " " + p.symbol + usd(p.service_fee_usd));
      row("Swapped", num(p.swapped) + " " + p.symbol);
      if (p.kept > 0) row("Stays on " + p.chain, num(p.kept) + " " + p.symbol);
      row("You receive, about", p.about_usdc == null ? "not known until the swap is quoted" : num(p.about_usdc) + " USDC, on Osmosis");
      box.appendChild(dl);
      box.appendChild(steps(p.steps, -1, false));
      for (const n of p.notes) box.appendChild(node("p", "ca-note", n));
      const a = node("div", "modal-actions"); box.appendChild(a);
      button(a, "Cancel", "modal-cancel", close);
      const go = button(a, "Sign " + p.steps.length + " steps", "modal-confirm-green", async () => {
        go.disabled = true; go.textContent = "Starting…";
        const d = await post("/api/cosmos/claim-swap", { wallet, chain, percent, confirm: "CLAIM" });
        if (closed) return;
        if (!d.ok) { go.disabled = false; go.textContent = "Sign " + p.steps.length + " steps"; box.appendChild(node("p", "ca-err", d.error || "Could not start.")); return; }
        follow(d.job);
      });
      if (!p.can_start) go.disabled = true;
    }

    function follow(job) {
      const show = j => {
        box.textContent = "";
        box.appendChild(node("h3", "", j.title));
        box.appendChild(steps(j.steps, j.step, j.status === "done" && j.outcome && j.outcome.kind === "success"));
        for (const d of j.done || []) box.appendChild(node("p", "ca-note", "✓ " + d.label + (d.hash ? " · " + d.hash.slice(0, 10) + "…" : "")));
        if (j.status !== "done") { box.appendChild(node("p", "", j.text + " Keep this open.")); return; }
        box.appendChild(node("p", j.outcome.kind === "success" ? "ca-ok" : j.outcome.kind === "pending" ? "ca-note" : "ca-err", j.outcome.text));
        const a = node("div", "modal-actions"); box.appendChild(a);
        button(a, "Close", "modal-cancel", () => { close(); location.reload(); });
      };
      const tick = async () => {
        if (closed) return;
        const r = await fetch("/api/cosmos/claim-swap-job?id=" + encodeURIComponent(job.id)).then(x => x.json()).catch(() => null);
        if (closed) return;
        if (r && r.ok && r.job) { job = r.job; show(job); if (job.status === "done") return; }
        setTimeout(tick, 1500);
      };
      show(job); tick();
    }
    draw();
  }

  // Move a token to the same account on another chain
  function openMove(d) {
    const back = node("div", "modal-overlay open"), box = node("div", "modal modal-flow ca-box");
    back.appendChild(box);
    document.body.appendChild(back);
    const close = () => back.remove();
    const button = (parent, label, cls, fn) => { const b = node("button", cls, label); b.type = "button"; b.addEventListener("click", fn); parent.appendChild(b); return b; };
    box.appendChild(node("h3", "", "Move " + d.symbol + " from " + d.fromName + " to " + d.toName));
    box.appendChild(node("p", "", "It goes to your own account on " + d.toName + ". Nothing is sent to anyone else."));
    const line = node("div", "ca-amount");
    line.style.marginTop = "0.8rem";
    const input = node("input");
    input.value = "max"; input.setAttribute("aria-label", "Amount of " + d.symbol); input.spellcheck = false;
    line.appendChild(input);
    line.appendChild(node("span", "", d.symbol));
    button(line, "Max", "", () => { input.value = "max"; reset(); });
    box.appendChild(line);
    const area = node("div");
    box.appendChild(area);
    const acts = node("div", "modal-actions");
    box.appendChild(acts);
    button(acts, "Cancel", "modal-cancel", close);
    const check = button(acts, "Check", "modal-confirm-green", preview);
    const reset = () => { area.textContent = ""; check.textContent = "Check"; check.onclick = null; check.disabled = false; shown = false; };
    let shown = false;
    input.addEventListener("input", reset);
    const ask = { wallet: d.wallet, from: d.from, to: d.to };

    async function preview() {
      if (shown) return send();
      check.disabled = true; check.textContent = "Checking the route…";
      const p = await post("/api/cosmos/ibc-preview", { ...ask, amount: input.value });
      check.disabled = false;
      area.textContent = "";
      if (!p.ok) { check.textContent = "Check"; area.appendChild(node("p", "ca-err", p.error || "Could not prepare the transfer.")); return; }
      const dl = node("dl");
      const row = (k, v) => { dl.appendChild(node("dt", "", k)); dl.appendChild(node("dd", "", v)); };
      row("Wallet", p.wallet);
      row("You move", num(p.amount) + " " + p.symbol + usd(p.value_usd));
      row("From", p.sender);
      row("To", p.receiver);
      row("Route", p.from + " " + p.channel + " → " + p.to + " (checked on " + p.from + ")");
      row("Fee", num(p.fee) + " " + p.fee_symbol + usd(p.fee_usd));
      area.appendChild(dl);
      area.appendChild(node("p", "", "If it is not picked up within " + p.timeout_minutes + " minutes, " + p.from + " returns it to you."));
      for (const n of p.notes || []) area.appendChild(node("p", "ca-note", n));
      if (p.signs_with === "vault") area.appendChild(node("p", "ca-note", "Signed by the vault with its server. This can take up to a minute."));
      shown = true;
      check.textContent = "Sign and send";
    }
    async function send() {
      check.disabled = true; input.disabled = true; check.textContent = "Signing and sending…";
      const r = await post("/api/cosmos/ibc", { ...ask, amount: input.value, confirm: "SEND" });
      acts.textContent = "";
      area.textContent = "";
      if (!r.ok) area.appendChild(node("p", "ca-err", r.error || "The transfer failed."));
      else if (r.confirmed && r.done && r.arrived) area.appendChild(node("p", "ca-ok", "Arrived on " + d.toName + ": " + num(r.amount) + " " + r.symbol + ". Transaction " + r.hash));
      else if (r.confirmed && r.done) area.appendChild(node("p", "ca-note", "Sent from " + d.fromName + " (transaction " + r.hash + "), but not seen on " + d.toName + " yet. This can take a few minutes. If it is not picked up, " + d.fromName + " returns it. Do not send it again."));
      else if (r.confirmed) area.appendChild(node("p", "ca-err", "The chain rejected the transaction: " + (r.error || "no reason given") + ". Transaction " + r.hash));
      else area.appendChild(node("p", "ca-note", "Sent, but not confirmed within a minute. Do not send again yet: look up transaction " + r.hash + " first."));
      button(acts, "Close", "modal-cancel", () => { close(); if (r.ok && r.done) location.reload(); });
    }
  }

  // Swap a token on Osmosis to USDC
  function openSwap(d) {
    const back = node("div", "modal-overlay open"), box = node("div", "modal modal-flow ca-box");
    back.appendChild(box);
    document.body.appendChild(back);
    const close = () => back.remove();
    const button = (parent, label, cls, fn) => { const b = node("button", cls, label); b.type = "button"; b.addEventListener("click", fn); parent.appendChild(b); return b; };
    box.appendChild(node("h3", "", "Swap " + d.symbol + " to USDC on Osmosis"));
    box.appendChild(node("p", "", "The USDC stays in this wallet on Osmosis."));
    const line = node("div", "ca-amount");
    line.style.marginTop = "0.8rem";
    const input = node("input");
    input.value = "max"; input.setAttribute("aria-label", "Amount of " + d.symbol); input.spellcheck = false;
    line.appendChild(input);
    line.appendChild(node("span", "", d.symbol));
    button(line, "Max", "", () => { input.value = "max"; reset(); });
    box.appendChild(line);
    const area = node("div");
    box.appendChild(area);
    const acts = node("div", "modal-actions");
    box.appendChild(acts);
    button(acts, "Cancel", "modal-cancel", close);
    const check = button(acts, "Get a quote", "modal-confirm-green", step);
    let shown = false;
    const reset = () => { area.textContent = ""; check.textContent = "Get a quote"; check.disabled = false; shown = false; };
    input.addEventListener("input", reset);
    const ask = { wallet: d.wallet, denom: d.denom };

    async function step() {
      if (shown) return send();
      check.disabled = true; check.textContent = "Asking Osmosis…";
      const p = await post("/api/cosmos/swap-preview", { ...ask, amount: input.value });
      check.disabled = false;
      area.textContent = "";
      if (!p.ok) { check.textContent = "Get a quote"; area.appendChild(node("p", "ca-err", p.error || "Could not prepare the swap.")); return; }
      const dl = node("dl");
      const row = (k, v) => { dl.appendChild(node("dt", "", k)); dl.appendChild(node("dd", "", v)); };
      row("Wallet", p.wallet);
      row("You sell", num(p.amount) + " " + p.symbol);
      row("You receive about", p.receive.toFixed(2) + " USDC");
      row("At least", p.receive_min.toFixed(2) + " USDC, or the swap is refused");
      row("Rate", "1 " + p.symbol + " = " + num(p.rate) + " USDC");
      if (p.price_impact != null) row("Moves the price by", (p.price_impact * 100).toFixed(2) + "%");
      row("Fee", num(p.fee) + " " + p.fee_symbol + usd(p.fee_usd));
      area.appendChild(dl);
      for (const n of p.notes || []) area.appendChild(node("p", "ca-note", n));
      if (p.signs_with === "vault") area.appendChild(node("p", "ca-note", "Signed by the vault with its server. This can take up to a minute."));
      area.appendChild(node("p", "", "The price is quoted again at the moment of signing."));
      shown = true;
      check.textContent = "Sign and swap";
    }
    async function send() {
      check.disabled = true; input.disabled = true; check.textContent = "Signing and swapping…";
      const r = await post("/api/cosmos/swap", { ...ask, amount: input.value, confirm: "SWAP" });
      acts.textContent = "";
      area.textContent = "";
      if (!r.ok) area.appendChild(node("p", "ca-err", r.error || "The swap failed."));
      else if (r.confirmed && r.done) area.appendChild(node("p", "ca-ok", "Swapped " + num(r.amount) + " " + r.symbol + " for " + (r.received != null ? r.received.toFixed(2) : "about " + r.receive.toFixed(2)) + " USDC. Transaction " + r.hash));
      else if (r.confirmed) area.appendChild(node("p", "ca-err", "The chain refused the swap, so nothing changed hands: " + (r.error || "no reason given") + ". Transaction " + r.hash));
      else area.appendChild(node("p", "ca-note", "Sent, but not confirmed within a minute. Do not swap again yet: look up transaction " + r.hash + " first."));
      button(acts, "Close", "modal-cancel", () => { close(); if (r.ok && r.done) location.reload(); });
    }
  }

  // Stake, unstake, redelegate, claim and compound on one chain for one wallet
  async function openStake(wallet, chain) {
    const back = node("div", "modal-overlay open"), box = node("div", "modal modal-flow ca-box sk-box");
    back.appendChild(box);
    document.body.appendChild(back);
    const close = () => back.remove();
    const button = (parent, label, cls, fn) => { const b = node("button", cls, label); b.type = "button"; b.addEventListener("click", fn); parent.appendChild(b); return b; };
    const title = node("h3", "", "Staking");
    box.appendChild(title);
    const body = node("div");
    box.appendChild(body);
    const acts = node("div", "modal-actions");
    box.appendChild(acts);
    const shut = button(acts, "Close", "modal-cancel", close);
    body.appendChild(node("p", "", "Reading the validators…"));
    const s = await post("/api/cosmos/staking-state", { wallet, chain });
    body.textContent = "";
    if (!s.ok) { body.appendChild(node("p", "ca-err", s.error || "Could not read the staking.")); return; }
    title.textContent = "Staking on " + s.chain + " · " + s.wallet;
    body.appendChild(node("p", "sk-sum", "Free " + num(s.available) + " · Staked " + num(s.staked) + " · Rewards " + num(s.rewards) + " · Unbonding " + num(s.unbonding) + " " + s.symbol + (s.unbonding_days ? " · " + s.unbonding_days + " days to unstake" : "")));

    const labels = { stake: "Stake", unstake: "Unstake", redelegate: "Redelegate", claim: "Claim rewards", compound: "Compound" };
    let action = "stake", from = null, to = null, find = "", ready = false;
    const tabs = node("div", "sk-tabs"), area = node("div"), result = node("div");
    body.appendChild(tabs); body.appendChild(area); body.appendChild(result);
    const go = button(acts, "Check", "modal-confirm-green", step);
    const unready = () => { ready = false; result.textContent = ""; go.textContent = "Check"; go.disabled = false; };
    let input = null;

    // One list of validators. `pick` null: shown only. The owner's own come first, as the server sorted them.
    function list(rows, chosen, pick, searchable) {
      if (searchable) {
        const search = node("input", "sk-find");
        search.placeholder = "Find a validator"; search.value = find; search.spellcheck = false;
        search.addEventListener("input", () => { find = search.value; fill(); });
        area.appendChild(search);
      }
      const holder = node("div", "sk-list");
      area.appendChild(holder);
      function fill() {
        holder.textContent = "";
        const head = node("div", "sk-row sk-head");
        for (const t of ["Validator", "Status", "Fee", "Your stake", "Rewards"]) head.appendChild(node("span", "", t));
        holder.appendChild(head);
        const shown = rows.filter(v => !find || !searchable || v.name.toLowerCase().includes(find.toLowerCase()));
        for (const v of shown) {
          const row = node(pick ? "button" : "div", "sk-row" + (chosen() === v.address ? " on" : ""));
          if (pick) { row.type = "button"; row.addEventListener("click", () => { pick(v.address); unready(); fill(); }); }
          row.appendChild(node("span", "", v.name));
          row.appendChild(node("span", "sk-" + v.status, v.status));
          row.appendChild(node("span", "", (v.commission * 100).toFixed(0) + "%"));
          row.appendChild(node("span", "", v.staked > 0 ? num(v.staked) : "—"));
          row.appendChild(node("span", "", v.reward > 0 ? num(v.reward) : "—"));
          holder.appendChild(row);
        }
        if (!shown.length) holder.appendChild(node("div", "sk-row", "None"));
      }
      fill();
    }

    function draw() {
      unready();
      area.textContent = "";
      input = null;
      for (const b of tabs.children) b.className = b.dataset.action === action ? "on" : "";
      const mine = s.validators.filter(v => v.staked > 0 || v.reward > 0);
      if (action === "stake") list(s.validators, () => from, a => { from = a; }, true);
      else if (action === "unstake") list(mine, () => from, a => { from = a; }, false);
      else if (action === "redelegate") {
        area.appendChild(node("p", "sk-sum", "Move from"));
        list(mine, () => from, a => { from = a; }, false);
        area.appendChild(node("p", "sk-sum", "To"));
        list(s.validators, () => to, a => { to = a; }, true);
      } else list(mine, () => null, null, false);
      if (action === "stake" || action === "unstake" || action === "redelegate") {
        const line = node("div", "ca-amount");
        input = node("input");
        input.placeholder = "Amount"; input.setAttribute("aria-label", "Amount of " + s.symbol); input.spellcheck = false;
        input.addEventListener("input", unready);
        line.appendChild(input);
        line.appendChild(node("span", "", s.symbol));
        // "max" is worked out by the app at signing, from what the chain says then
        button(line, "Max", "", () => { input.value = "max"; unready(); });
        area.appendChild(line);
        if (action === "stake") area.appendChild(node("p", "sk-sum", "Max keeps " + s.reserve + " " + s.symbol + " back for fees."));
      }
    }
    for (const key of Object.keys(labels)) button(tabs, labels[key], "", () => { action = key; draw(); }).dataset.action = key;
    draw();

    const ask = () => ({ wallet, chain, action, validator: from, to, amount: input ? input.value : "" });
    async function step() {
      const request = ask();
      go.disabled = true;
      if (!ready) {
        go.textContent = "Checking…";
        const p = await post("/api/cosmos/stake-preview", request);
        go.disabled = false;
        result.textContent = "";
        if (!p.ok) { go.textContent = "Check"; result.appendChild(node("p", "ca-err", p.error || "Could not prepare it.")); return; }
        const dl = node("dl");
        const row = (k, v) => { dl.appendChild(node("dt", "", k)); dl.appendChild(node("dd", "", v)); };
        row(labels[p.action], num(p.amount) + " " + p.symbol + usd(p.value_usd));
        if (p.from) row(p.to ? "From" : "Validator", p.from);
        else row("Validators", String(p.validators));
        if (p.to) row("To", p.to);
        if (p.service_fee > 0) row("Service fee (" + p.service_fee_pct + "% of rewards)", num(p.service_fee) + " " + p.symbol + usd(p.service_fee_usd));
        row("Network fee", num(p.fee) + " " + p.symbol + usd(p.fee_usd));
        result.appendChild(dl);
        for (const n of p.notes || []) result.appendChild(node("p", "ca-note", n));
        if (p.signs_with === "vault") result.appendChild(node("p", "ca-note", "Signed by the vault with its server. This can take up to a minute."));
        ready = true;
        go.textContent = "Sign and send";
        result.scrollIntoView({ block: "nearest" });
        return;
      }
      go.textContent = "Signing and sending…";
      shut.disabled = true;
      const r = await post("/api/cosmos/stake", { ...request, confirm: "STAKE" });
      shut.disabled = false;
      go.remove(); tabs.remove(); area.remove();
      result.textContent = "";
      if (!r.ok) result.appendChild(node("p", "ca-err", r.error || "It failed."));
      else if (r.confirmed && r.done) result.appendChild(node("p", "ca-ok", "Done. Transaction " + r.hash));
      else if (r.confirmed) result.appendChild(node("p", "ca-err", "The chain rejected the transaction: " + (r.error || "no reason given") + ". Transaction " + r.hash));
      else result.appendChild(node("p", "ca-note", "Sent, but not confirmed within a minute. Do not send it again yet: look up transaction " + r.hash + " first."));
      if (r.ok && window.loadStaking) window.loadStaking(true);
    }
  }

  document.addEventListener("click", e => {
    const sk = e.target.closest(".ca-stake");
    if (sk) return openStake(sk.dataset.wallet, sk.dataset.chain);
    const sw = e.target.closest(".ca-swap");
    if (sw) return openSwap({ wallet: sw.dataset.wallet, denom: sw.dataset.denom, symbol: sw.dataset.symbol });
    const btn = e.target.closest(".ca-btn");
    if (btn) return open(btn.dataset.wallet, btn.dataset.chain);
    const mv = e.target.closest(".ca-move");
    if (mv) openMove({ wallet: mv.dataset.wallet, from: mv.dataset.from, to: mv.dataset.to, symbol: mv.dataset.symbol, fromName: mv.dataset.fromName, toName: mv.dataset.toName });
  });
}
