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
    </div>` : `<p style="font-size:0.78rem;color:#fbbf24">No Keychain is available here, so a Cosmos key cannot be saved.</p>`}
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

export const COSMOS_ACTIONS_CSS = `
.ca-row { display: flex; gap: 0.5rem; flex-wrap: wrap; padding: 0.75rem 1rem 0.9rem; border-top: 1px solid rgba(255,255,255,0.06); }
.ca-btn { background: rgba(168,241,247,0.06); border: 1px solid rgba(168,241,247,0.25); color: #A8F1F7; border-radius: 7px; padding: 0.35rem 0.75rem; font-size: 0.76rem; cursor: pointer; }
.ca-btn:hover { background: rgba(168,241,247,0.12); }
.ca-btn span { color: rgba(255,255,255,0.45); margin-left: 0.3rem; }
.ca-back { position: fixed; inset: 0; background: rgba(0,0,0,0.7); z-index: 300; display: flex; align-items: center; justify-content: center; }
.ca-box { background: #111113; border: 1px solid rgba(255,255,255,0.12); border-radius: 14px; padding: 1.5rem; width: min(440px, 92vw); font-size: 0.84rem; color: #e4e4e7; }
.ca-box h3 { font-size: 1rem; font-weight: 600; color: #fafafa; margin-bottom: 0.9rem; }
.ca-box dl { display: grid; grid-template-columns: auto 1fr; gap: 0.4rem 1rem; margin: 0 0 0.9rem; }
.ca-box dt { color: rgba(255,255,255,0.5); }
.ca-box dd { text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.ca-note { color: #fbbf24; font-size: 0.78rem; line-height: 1.45; margin-bottom: 0.4rem; }
.ca-err { color: #f87171; font-size: 0.8rem; line-height: 1.45; }
.ca-ok { color: #4ade80; font-size: 0.82rem; line-height: 1.5; }
.ca-acts { display: flex; gap: 0.6rem; justify-content: flex-end; margin-top: 1.1rem; }
.ca-acts button { border-radius: 7px; padding: 0.4rem 0.9rem; font-size: 0.8rem; cursor: pointer; background: transparent; border: 1px solid rgba(255,255,255,0.2); color: rgba(255,255,255,0.75); }
.ca-acts button.go { border-color: rgba(168,241,247,0.4); color: #A8F1F7; background: rgba(168,241,247,0.08); }
.ca-acts button:disabled { opacity: 0.5; cursor: default; }
`;

export const cosmosActionsScript = () => `(${actionsScript.toString()})();`;

function actionsScript() {
  const post = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const num = n => (n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4) : String(+n.toPrecision(4)));
  const usd = v => (v == null ? "" : " ($" + (v < 0.01 ? "under 0.01" : v.toFixed(2)) + ")");

  async function open(wallet, chain) {
    const back = node("div", "ca-back"), box = node("div", "ca-box");
    back.appendChild(box);
    document.body.appendChild(back);
    const close = () => back.remove();
    const acts = () => { const a = node("div", "ca-acts"); box.appendChild(a); return a; };
    const button = (parent, label, cls, fn) => { const b = node("button", cls, label); b.type = "button"; b.addEventListener("click", fn); parent.appendChild(b); return b; };

    box.appendChild(node("h3", "", "Claim staking rewards"));
    const wait = node("p", "", "Reading the rewards and working out the fee…");
    box.appendChild(wait);
    const p = await post("/api/cosmos/claim-preview", { wallet, chain });
    wait.remove();
    if (!p.ok) { box.appendChild(node("p", "ca-err", p.error || "Could not prepare the claim.")); button(acts(), "Close", "", close); return; }

    const dl = node("dl");
    const row = (k, v) => { dl.appendChild(node("dt", "", k)); dl.appendChild(node("dd", "", v)); };
    row("Wallet", p.wallet);
    row("Chain", p.chain);
    row("Address", p.address);
    row("You receive", num(p.amount) + " " + p.symbol + usd(p.value_usd));
    row("From", p.validators + (p.validators === 1 ? " validator" : " validators"));
    row("Fee", num(p.fee) + " " + p.symbol + usd(p.fee_usd));
    box.appendChild(dl);
    for (const n of p.notes) box.appendChild(node("p", "ca-note", n));
    box.appendChild(node("p", "", "The rewards go to this same wallet. Your stake is not touched."));
    const a = acts();
    button(a, "Cancel", "", close);
    const go = button(a, "Sign and claim", "go", async () => {
      go.disabled = true; go.textContent = "Signing…";
      const d = await post("/api/cosmos/claim", { wallet, chain, confirm: "CLAIM" });
      a.remove();
      if (!d.ok) box.appendChild(node("p", "ca-err", d.error || "The claim failed."));
      else if (d.confirmed && d.done) box.appendChild(node("p", "ca-ok", "Claimed. Transaction " + d.hash));
      else if (d.confirmed) box.appendChild(node("p", "ca-err", "The chain rejected the transaction: " + (d.error || "no reason given") + ". Transaction " + d.hash));
      else box.appendChild(node("p", "ca-note", "Sent, but not confirmed within a minute. Do not claim again yet: look up transaction " + d.hash + " first."));
      button(acts(), "Close", "", () => { close(); if (d.ok && d.done) location.reload(); });
    });
    if (p.can_pay_fee === false) go.disabled = true;
  }

  document.addEventListener("click", e => {
    const btn = e.target.closest(".ca-btn");
    if (btn) open(btn.dataset.wallet, btn.dataset.chain);
  });
}
