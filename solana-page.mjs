/**
 * solana-page.mjs — the Settings section that adds and removes Solana key wallets (solana/keys.mjs).
 * The script is a real function turned to text; keep it that way.
 */
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** `wallets`: wallet-book entries of kind solana_key. */
export function renderSolanaKeysSection(wallets, { keychain = true } = {}) {
  const rows = wallets.map(w => `<div style="display:flex;align-items:center;gap:0.75rem;padding:0.5rem 0;border-top:1px solid rgba(255,255,255,0.06);flex-wrap:wrap">
      <span style="font-weight:600;font-size:0.82rem;min-width:9rem">${esc(w.name)}</span>
      <span style="font-family:ui-monospace,monospace;font-size:0.72rem;color:rgba(255,255,255,0.5);flex:1;min-width:14rem;overflow-wrap:anywhere">${esc(w.address)}</span>
      <span style="font-size:0.7rem;color:${w.key_missing ? "#f87171" : "#4ade80"}">${w.key_missing ? "Key missing from the Keychain" : "Key in the Keychain"}</span>
      <button type="button" data-id="${esc(w.id)}" data-name="${esc(w.name)}" class="sk-remove" style="background:none;border:1px solid rgba(248,113,113,0.3);color:#f87171;border-radius:6px;padding:0.2rem 0.55rem;font-size:0.72rem;cursor:pointer">Remove</button>
    </div>`).join("");
  const field = "background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:7px;color:#fff;font-size:0.78rem;padding:0.45rem 0.6rem";
  const html = `<div id="solanaKeys">
    <p class="section-label" style="margin:1.4rem 0 0.4rem">Solana wallets (Phantom or Solflare key)</p>
    <p style="font-size:0.75rem;color:rgba(255,255,255,0.4);margin-bottom:0.7rem;line-height:1.5">A wallet the app can sign with on Solana: swaps, and Raydium liquidity positions. The key is kept in the macOS Keychain only. Every action shows what it will do before it is signed.</p>
    <p style="font-size:0.75rem;color:rgba(255,255,255,0.4);margin-bottom:0.7rem;line-height:1.5">Paste the private key your wallet exports, or the recovery phrase. From a phrase the app works out the key the way Phantom and Solflare do and keeps only that key: the phrase is not stored. A phrase controls every account made from it, so only type it on a computer you trust.</p>
    ${rows || `<p style="font-size:0.78rem;color:rgba(255,255,255,0.3);margin-bottom:0.6rem">None yet.</p>`}
    ${keychain ? `<div style="display:flex;gap:0.5rem;align-items:center;margin-top:0.7rem;flex-wrap:wrap">
      <input id="skName" placeholder="Name" maxlength="40" style="${field};flex:1;min-width:9rem" />
      <input id="skKey" type="password" autocomplete="off" spellcheck="false" placeholder="Recovery phrase, or private key" style="${field};flex:2;min-width:16rem;font-family:ui-monospace,monospace" />
      <label style="font-size:0.72rem;color:rgba(255,255,255,0.45);display:flex;align-items:center;gap:0.35rem" title="Only used with a recovery phrase. The first address is 0.">Account
        <input id="skAccount" type="number" min="0" max="99" step="1" value="0" style="${field};width:4.2rem" /></label>
      <button type="button" class="btn btn-cyan" id="skCheck">Check address</button>
    </div>
    <div id="skFound" style="display:none;margin-top:0.6rem;padding:0.7rem 0.85rem;border:1px solid rgba(168,241,247,0.2);border-radius:8px;font-size:0.78rem;line-height:1.5">
      <div><span id="skFrom">This key controls</span> <span id="skAddr" style="font-family:ui-monospace,monospace;color:#A8F1F7;overflow-wrap:anywhere"></span></div>
      <div style="color:rgba(255,255,255,0.5);margin:0.2rem 0 0.6rem">Check it against the address your wallet shows. Save it only if it matches.</div>
      <button type="button" class="btn btn-cyan" id="skSave">Save to the Keychain</button>
    </div>` : `<p style="font-size:0.78rem;color:#d9fbfd">No Keychain is available here, so a Solana key cannot be saved.</p>`}
    <div id="skError" style="display:none;font-size:0.75rem;color:#f87171;margin-top:0.5rem"></div>
  </div>`;
  return { html, script: `(${keysScript.toString()})();` };
}

function keysScript() {
  const box = document.getElementById("solanaKeys");
  if (!box) return;
  const el = id => document.getElementById(id);
  const post = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const fail = msg => { const e = el("skError"); e.textContent = msg; e.style.display = msg ? "block" : "none"; };
  const say = (msg, kind) => { if (typeof showToast === "function") showToast(msg, kind); };
  const check = el("skCheck");
  if (check) {
    const changed = () => { el("skFound").style.display = "none"; fail(""); };
    el("skKey").addEventListener("input", changed);
    el("skAccount").addEventListener("input", changed);
    const account = () => Number(el("skAccount").value || 0);
    check.addEventListener("click", async () => {
      fail("");
      const d = await post("/api/solana/key-preview", { key: el("skKey").value, account: account() });
      if (!d.ok) return fail(d.error || "Could not read the key");
      el("skFrom").textContent = d.from === "phrase" ? "Address " + d.account + " of this phrase is" : "This key controls";
      el("skAddr").textContent = d.address;
      el("skFound").style.display = "block";
    });
    el("skSave").addEventListener("click", async () => {
      fail("");
      const btn = el("skSave");
      btn.disabled = true;
      const d = await post("/api/solana/key-add", { name: el("skName").value, key: el("skKey").value, account: account() });
      btn.disabled = false;
      if (!d.ok) return fail(d.error || "Could not save");
      el("skKey").value = "";
      say("Saved " + d.name, "ok");
      setTimeout(() => location.reload(), 800);
    });
  }
  // The app's standard modal, with the word typed to confirm
  box.querySelectorAll(".sk-remove").forEach(btn => btn.addEventListener("click", () => {
    const shade = document.createElement("div");
    shade.className = "modal-overlay open";
    shade.innerHTML = '<div class="modal"><div class="modal-title">Remove this Solana wallet</div><div class="modal-body"><p></p><input id="skWord" autocomplete="off" placeholder="Type REMOVE" style="width:100%;background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:7px;color:#fff;font-size:0.85rem;padding:0.5rem 0.6rem"></div><div class="modal-actions"><button type="button" class="modal-cancel">Cancel</button><button type="button" class="modal-confirm-red" disabled>Remove</button></div></div>';
    shade.querySelector("p").textContent = "Remove " + btn.dataset.name + " and delete its key from the Keychain? The app will no longer be able to sign for it. What it holds stays at the address: keep your own copy of the key or phrase first.";
    document.body.appendChild(shade);
    const go = shade.querySelector(".modal-confirm-red"), word = shade.querySelector("#skWord");
    word.addEventListener("input", () => { go.disabled = word.value.trim() !== "REMOVE"; });
    shade.querySelector(".modal-cancel").addEventListener("click", () => shade.remove());
    go.addEventListener("click", async () => {
      go.disabled = true;
      const d = await post("/api/solana/key-remove", { id: btn.dataset.id, confirm: "REMOVE" });
      shade.remove();
      if (!d.ok) return fail(d.error || "Could not remove");
      say("Removed", "ok");
      setTimeout(() => location.reload(), 800);
    });
    word.focus();
  }));
}
