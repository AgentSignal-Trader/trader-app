/**
 * vaults-page.mjs — the "Vaults signed with another device" part of Settings → Wallets.
 *
 * Add a vault share, see what it is before it is added, test that it and the
 * other device can sign together (a QR code to scan with the Vultisig app),
 * and remove it. All of the work is in vaults.mjs; this draws it.
 *
 * The page script is a real function turned to text, so nothing in it needs escaping.
 */

const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const VAULTS_CSS = `
.vs-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; padding: 0.65rem 0.85rem; border-radius: 8px; background: rgba(255,255,255,0.045); margin-bottom: 0.45rem; }
.vs-text { flex: 1 1 100%; min-width: 0; }
.vs-addr { overflow-wrap: anywhere; }
.vs-name { font-size: 0.84rem; font-weight: 600; color: #fafafa; }
.vs-addr { font-family: ui-monospace, monospace; font-size: 0.72rem; color: rgba(255,255,255,0.38); margin-top: 0.1rem; }
.vs-sub { font-size: 0.71rem; color: rgba(255,255,255,0.5); margin-top: 0.2rem; line-height: 1.45; }
.vs-btn { background: transparent; border: 1px solid rgba(168,241,247,0.3); color: #A8F1F7; border-radius: 7px; padding: 0.32rem 0.75rem; font-size: 0.74rem; cursor: pointer; white-space: nowrap; }
.vs-btn:hover { background: rgba(168,241,247,0.08); }
.vs-btn.red { border-color: rgba(248,113,113,0.3); color: #f87171; }
.vs-btn:disabled { opacity: 0.5; cursor: default; }
.vs-dialog p { margin: 0 0 0.7rem; }
.vs-dialog dl { display: grid; grid-template-columns: auto 1fr; gap: 0.3rem 1rem; margin: 0 0 0.9rem; font-size: 0.8rem; }
.vs-dialog dt { color: rgba(255,255,255,0.45); }
.vs-dialog dd { margin: 0; color: #fff; word-break: break-all; }
.vs-dialog input[type=text], .vs-dialog input[type=password] { width: 100%; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.18); border-radius: 7px; color: #fff; padding: 0.45rem 0.6rem; font-size: 0.82rem; margin-top: 0.25rem; }
.vs-dialog label { display: block; font-size: 0.75rem; color: rgba(255,255,255,0.55); margin-bottom: 0.7rem; }
.vs-warn { color: #d9fbfd; }
.vs-bad { color: #f87171; }
.vs-good { color: #4ade80; }
.vs-qr { background: #fff; border-radius: 10px; padding: 0.6rem; width: 260px; height: 260px; margin: 0.4rem auto 0.9rem; }
.vs-qr svg { width: 100%; height: 100%; display: block; }
.vs-steps { margin: 0 0 0.8rem 1.1rem; padding: 0; }
.vs-status { text-align: center; font-size: 0.82rem; margin: 0.2rem 0 0.4rem; }
`;

/** `shares` is listShares() from vaults.mjs. */
export function renderVaultsSection(shares, { fingerprint = false } = {}) {
  const rows = shares.map(s => {
    const others = (s.signers ?? []).filter(x => x !== s.localPartyId);
    const what = s.kind === "fast_vault"
      ? "Fast Vault. Signs with Vultisig's server and the vault password."
      : `Secure Vault${s.signers?.length ? `, ${s.threshold ?? s.signers.length} of ${s.signers.length}` : ""}. Signs with ${others.length ? esc(others.join(", ")) : "its other device"}: scan a QR code in the Vultisig app.`;
    return `<div class="vs-row">
        <div class="vs-text">
          <div class="vs-name">${esc(s.name)}</div>
          <div class="vs-addr">${esc(s.address)}</div>
          <div class="vs-sub">${what}${s.localPartyId ? ` This app holds the share of <strong>${esc(s.localPartyId)}</strong>.` : ""}${s.unattended ? ` <strong style="color:#4ade80">Strategies may sign with this vault unattended:</strong> its password is kept in the Keychain${fingerprint ? ", sealed with Touch ID and opened by your touch when the app starts" : ""}.` : s.touch ? ` <strong style="color:#4ade80">Touch ID in place of the password:</strong> you touch the sensor for each signature you start.` : s.encrypted ? " The share is encrypted; its password is asked for at each signature and is not stored." : ""}
            ${s.file_present === false ? `<br><span class="vs-bad">The share file is missing from this computer. Remove this entry and add the share again.</span>` : ""}</div>
        </div>
        <label style="display:flex;align-items:center;gap:0.3rem;cursor:pointer;font-size:0.74rem;color:rgba(255,255,255,0.5)"><input type="checkbox" ${s.show_on_portfolio ? "checked" : ""} onchange="setWalletFlag('${esc(s.id)}','show_on_portfolio',this.checked)" style="accent-color:#A8F1F7" />Dashboard</label>
        <label style="display:flex;align-items:center;gap:0.3rem;cursor:pointer;font-size:0.74rem;color:rgba(255,255,255,0.5)" title="Show this vault's Uniswap positions on the Yield page"><input type="checkbox" ${s.show_on_uniswap ? "checked" : ""} onchange="setWalletFlag('${esc(s.id)}','show_on_uniswap',this.checked)" style="accent-color:#A8F1F7" />Uniswap</label>
        ${s.kind === "fast_vault" && s.unattended ? `<label style="display:flex;align-items:center;gap:0.3rem;font-size:0.74rem;color:rgba(255,255,255,0.5)" title="The most strategies may buy through this vault in a day on Uniswap, in dollars. Empty: no limit. Sales are never limited.">Buys a day $<input type="text" inputmode="decimal" autocomplete="off" placeholder="no limit" value="${esc(s.daily_buy_limit_usd ?? "")}" data-wallet="${esc(s.id)}" data-was="${esc(s.daily_buy_limit_usd ?? "")}" onchange="setWalletDailyLimit(this)" style="width:5rem;background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:6px;color:#fafafa;padding:0.2rem 0.4rem;font-size:0.74rem" /></label>` : ""}
        ${s.kind === "fast_vault" && !s.unattended && (fingerprint || s.touch) ? (s.touch
          ? `<button type="button" class="vs-btn" data-vs-touch-stop="${esc(s.id)}" data-name="${esc(s.name)}">Stop using Touch ID</button>`
          : `<button type="button" class="vs-btn" data-vs-touch="${esc(s.id)}" data-name="${esc(s.name)}" ${s.file_present === false ? "disabled" : ""}>Use Touch ID for the password…</button>`) : ""}
        ${s.kind === "fast_vault" ? (s.unattended
          ? `<button type="button" class="vs-btn" data-vs-stop="${esc(s.id)}" data-name="${esc(s.name)}">Stop unattended signing</button>`
          : `<button type="button" class="vs-btn" data-vs-allow="${esc(s.id)}" data-name="${esc(s.name)}" ${s.file_present === false ? "disabled" : ""}>Allow unattended signing…</button>`) : ""}
        ${s.cosmos_address && s.thor_address !== undefined && s.btc_address !== undefined && s.sol_address !== undefined ? "" : `<button type="button" class="vs-btn" data-vs-cosmos="${esc(s.id)}" data-name="${esc(s.name)}">Read its other accounts…</button>`}
        <button type="button" class="vs-btn" data-vs-test="${esc(s.id)}" data-encrypted="${s.encrypted ? "1" : ""}" data-kind="${esc(s.kind)}" data-name="${esc(s.name)}" data-other="${esc(others.join(", "))}" data-mine="${esc(s.localPartyId ?? "")}" ${s.file_present === false ? "disabled" : ""}>Test signing…</button>
        <button type="button" class="vs-btn red" data-vs-remove="${esc(s.id)}" data-name="${esc(s.name)}">Remove</button>
      </div>`;
  }).join("");

  const html = `
    <style>${VAULTS_CSS}</style>
    <div id="vaultShares">
      <p class="section-label" style="margin:1.6rem 0 0.4rem">Vaults signed with another device</p>
      <p style="font-size:0.75rem;color:rgba(255,255,255,0.4);margin-bottom:0.7rem;line-height:1.5">Add one share of a Vultisig vault. The app cannot sign with it alone: a Secure Vault needs its other device to approve each signature, so nothing on this Mac can move its funds without you. These are always <strong style="color:#d9fbfd">Manual</strong>.</p>
      ${rows || `<p style="font-size:0.78rem;color:rgba(255,255,255,0.3);margin-bottom:0.6rem">None yet.</p>`}
      <div style="margin-top:0.6rem">
        <input type="file" id="vsFile" accept=".vult,.bak,.dat,.txt" style="display:none" />
        <button type="button" class="vs-btn" id="vsAdd">Add a vault share (.vult)…</button>
        <span style="font-size:0.72rem;color:rgba(255,255,255,0.35);margin-left:0.5rem">Use the share exported from the device you will <em>not</em> be scanning with.</span>
      </div>
    </div>`;
  return { html, script: `(${vaultsClient.toString()})(document.getElementById("vaultShares"));` };
}

/** Runs in the page. */
function vaultsClient(root) {
  if (!root) return;
  const post = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const say = (msg, kind) => { if (typeof showToast === "function") showToast(msg, kind); };

  let shade = null, onClose = null;
  const close = () => { if (onClose) { const f = onClose; onClose = null; f(); } if (shade) { shade.remove(); shade = null; } };
  const dialog = html => {
    if (!shade) { shade = document.createElement("div"); shade.className = "modal-overlay open"; document.body.appendChild(shade); }
    shade.innerHTML = '<div class="modal modal-flow vs-dialog">' + html + "</div>";
    shade.querySelectorAll("[data-vs-close]").forEach(b => b.addEventListener("click", close));
    return shade.firstChild;
  };
  const closeBtn = label => '<button type="button" class="modal-cancel" data-vs-close>' + (label || "Cancel") + "</button>";

  // ── Add a share ──
  const file = root.querySelector("#vsFile");
  root.querySelector("#vsAdd").addEventListener("click", () => { file.value = ""; file.click(); });
  file.addEventListener("change", () => {
    const f = file.files && file.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => { file.value = ""; preview(String(reader.result || ""), "", f.name); };   // cleared, so choosing the same file again still counts
    reader.onerror = () => say("The file could not be read", "err");
    reader.readAsText(f);
  });

  async function preview(content, password, fileName, note) {
    dialog("<p>Reading the share…</p>");
    const d = await post("/api/vaults/preview", { content, password });
    if (!d.ok && d.code === "password_required" || (!d.ok && password)) {
      const box = dialog("<h3>This share is encrypted</h3><p>Enter the password it was exported with. It is used to read the share now and is not stored.</p>"
        + (password ? '<p class="vs-bad">' + esc(d.error) + "</p>" : "")
        + '<label>Password<input type="password" id="vsPw" autocomplete="off"></label>'
        + '<div class="modal-actions">' + closeBtn() + '<button type="button" class="modal-confirm-green" id="vsPwGo">Continue</button></div>');
      const pw = box.querySelector("#vsPw"); pw.focus();
      const go = () => preview(content, pw.value, fileName);
      box.querySelector("#vsPwGo").addEventListener("click", go);
      pw.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
      return;
    }
    if (!d.ok) return dialog("<h3>That file could not be used</h3><p class=\"vs-bad\">" + esc(d.error) + '</p><div class="modal-actions">' + closeBtn("Close") + "</div>");
    const p = d.preview;
    const secure = p.kind === "secure_vault";
    const box = dialog("<h3>Add this vault share?</h3>"
      + "<dl><dt>Vault</dt><dd>" + esc(p.name) + "</dd>"
      + "<dt>Type</dt><dd>" + (secure ? "Secure Vault" : "Fast Vault") + (p.signers.length ? ", " + (p.threshold || p.signers.length) + " of " + p.signers.length : "") + "</dd>"
      + "<dt>Address</dt><dd>" + esc(p.address) + "</dd>"
      + "<dt>This share</dt><dd>" + esc(p.localPartyId || "unknown") + "</dd>"
      + "<dt>Signs with</dt><dd>" + (p.other_parties.length ? esc(p.other_parties.join(", ")) : "the vault's other party") + "</dd></dl>"
      + (p.problems.length ? p.problems.map(x => '<p class="vs-bad">' + esc(x) + "</p>").join("") : "")
      + (secure && !p.problems.length ? '<p class="vs-warn"><strong>This is the share of ' + esc(p.localPartyId || "one device") + '.</strong> The app will sign in its place, so you approve on ' + (p.other_parties.length ? "<strong>" + esc(p.other_parties.join(", ")) + "</strong>" : "the other device") + ', not on ' + esc(p.localPartyId || "that device") + '. Scanning with ' + esc(p.localPartyId || "the same device") + ' cannot work: it would be signing with itself.</p>' : "")
      + (!secure && !p.problems.length ? "<p>This is a Fast Vault: Vultisig's server co-signs when given the vault password. The app will ask for the password at each signature.</p>" : "")
      + "<p>The share file is copied into this app's data folder" + (p.encrypted ? ", still encrypted" : ". <span class=\"vs-warn\">This file is not encrypted; consider exporting it again with a password.</span>") + ". On its own it cannot sign anything.</p>"
      + '<label>Name in this app<input type="text" id="vsName" maxlength="40" value="' + esc(p.name) + '"></label>'
      + '<div class="modal-actions">' + closeBtn() + (p.problems.length ? "" : '<button type="button" class="modal-confirm-green" id="vsAddGo">Add share</button>') + "</div>");
    const go = box.querySelector("#vsAddGo");
    if (go) go.addEventListener("click", async () => {
      go.disabled = true; go.textContent = "Adding…";
      const r = await post("/api/vaults/add", { content, password, name: box.querySelector("#vsName").value });
      if (!r.ok) { go.disabled = false; go.textContent = "Add share"; return say(r.error || "Could not add the share", "err"); }
      say("Vault share added", "ok");
      setTimeout(() => location.reload(), 700);
    });
  }

  // ── The share's Cosmos account (an encrypted share needs its password once) ──
  root.querySelectorAll("[data-vs-cosmos]").forEach(btn => btn.addEventListener("click", () => {
    const box = dialog("<h3>Read the Cosmos account of " + esc(btn.dataset.name) + "</h3>"
      + "<p>The app works out this vault's address on Cosmos Hub, Osmosis and Akash and keeps the address, so the Dashboard can read it. Nothing is signed and the password is not stored.</p>"
      + '<label>Vault password<input type="password" id="vsCosPw" autocomplete="off"></label>'
      + '<div class="modal-actions">' + closeBtn() + '<button type="button" class="modal-confirm-green" id="vsCosGo">Read</button></div>');
    const go = async () => {
      const r = await post("/api/vaults/read-cosmos", { id: btn.dataset.vsCosmos, password: box.querySelector("#vsCosPw").value });
      if (!r.ok) return say(r.error || "Could not read it", "err");
      say("Cosmos account added", "ok");
      setTimeout(() => location.reload(), 700);
    };
    box.querySelector("#vsCosGo").addEventListener("click", go);
    const pw = box.querySelector("#vsCosPw");
    pw.focus(); pw.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
  }));

  // ── Remove ──
  root.querySelectorAll("[data-vs-remove]").forEach(btn => btn.addEventListener("click", () => {
    const box = dialog("<h3>Remove " + esc(btn.dataset.name) + "?</h3>"
      + "<p>This deletes the app's copy of the share. The vault, its funds and your own backup of the share are not touched. To use the vault here again you would add the share again.</p>"
      + '<div class="modal-actions">' + closeBtn() + '<button type="button" class="modal-confirm-red" id="vsRemoveGo">Remove share</button></div>');
    box.querySelector("#vsRemoveGo").addEventListener("click", async () => {
      const r = await post("/api/vaults/remove", { id: btn.dataset.vsRemove });
      if (!r.ok) return say(r.error || "Could not remove", "err");
      say("Share removed", "ok");
      setTimeout(() => location.reload(), 600);
    });
  }));

  // ── Unattended signing with a Fast Vault ──
  root.querySelectorAll("[data-vs-allow]").forEach(btn => btn.addEventListener("click", () => {
    const box = dialog("<h3>Let strategies sign with " + esc(btn.dataset.name) + "?</h3>"
      + "<p>Strategies will be able to buy and sell with this vault <strong>with nobody approving</strong>. For that the app keeps the vault password in the Keychain and gives it to Vultisig's server each time it signs.</p>"
      + "<p><strong>The password is this vault's whole second factor.</strong> With the share and the password both on this computer, whoever controls the computer can sign alone. Keep only working funds in this vault, and set a daily buy limit.</p>"
      + "<p>The password is checked first: the app and Vultisig's server sign a message that moves nothing.</p>"
      + '<label>Vault password<input type="password" id="vsAllowPw" autocomplete="off"></label>'
      + '<div class="modal-actions">' + closeBtn() + '<button type="button" class="modal-confirm-green" id="vsAllowGo">Allow</button></div>');
    const go = async () => {
      const b = box.querySelector("#vsAllowGo");
      b.disabled = true; b.textContent = "Checking the password…";
      const r = await post("/api/vaults/allow-unattended", { id: btn.dataset.vsAllow, password: box.querySelector("#vsAllowPw").value });
      if (!r.ok) { b.disabled = false; b.textContent = "Allow"; return say(r.error || "Could not allow it", "err"); }
      say("Strategies may now sign with this vault", "ok");
      setTimeout(() => location.reload(), 700);
    };
    box.querySelector("#vsAllowGo").addEventListener("click", go);
    const pw = box.querySelector("#vsAllowPw");
    pw.focus(); pw.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
  }));
  root.querySelectorAll("[data-vs-stop]").forEach(btn => btn.addEventListener("click", async () => {
    const r = await post("/api/vaults/stop-unattended", { id: btn.dataset.vsStop });
    if (!r.ok) return say(r.error || "Could not stop it", "err");
    say("Password deleted. This vault asks you again for every signature.", "ok");
    setTimeout(() => location.reload(), 700);
  }));

  // ── Touch ID in place of typing a Fast Vault's password ──
  root.querySelectorAll("[data-vs-touch]").forEach(btn => btn.addEventListener("click", () => {
    const box = dialog("<h3>Use Touch ID for " + esc(btn.dataset.name) + "?</h3>"
      + "<p>The vault password is kept on this Mac, sealed so that it opens only with your fingerprint. Each time you sign with this vault you touch the sensor in place of typing the password. One touch covers the steps of an action for two minutes.</p>"
      + "<p>Strategies still cannot sign with this vault: it stays Manual. That is the separate choice, \"Allow unattended signing\".</p>"
      + "<p><strong>What changes:</strong> the password is now on this computer. It cannot be read without your fingerprint, but while you are signing it is in the app's memory.</p>"
      + "<p>The password is checked first: the app and Vultisig's server sign a message that moves nothing.</p>"
      + '<label>Vault password<input type="password" id="vsTouchPw" autocomplete="off"></label>'
      + '<div class="modal-actions">' + closeBtn() + '<button type="button" class="modal-confirm-green" id="vsTouchGo">Use Touch ID</button></div>');
    const go = async () => {
      const b = box.querySelector("#vsTouchGo");
      b.disabled = true; b.textContent = "Checking the password…";
      const r = await post("/api/vaults/touch", { id: btn.dataset.vsTouch, password: box.querySelector("#vsTouchPw").value });
      if (!r.ok) { b.disabled = false; b.textContent = "Use Touch ID"; return say(r.error || "Could not set it up", "err"); }
      say("This vault now asks for your fingerprint", "ok");
      setTimeout(() => location.reload(), 700);
    };
    box.querySelector("#vsTouchGo").addEventListener("click", go);
    const pw = box.querySelector("#vsTouchPw");
    pw.focus(); pw.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
  }));
  root.querySelectorAll("[data-vs-touch-stop]").forEach(btn => btn.addEventListener("click", async () => {
    const r = await post("/api/vaults/touch-stop", { id: btn.dataset.vsTouchStop });
    if (!r.ok) return say(r.error || "Could not stop it", "err");
    say("Password deleted. This vault asks for its password again.", "ok");
    setTimeout(() => location.reload(), 700);
  }));

  // ── Test signing ──
  root.querySelectorAll("[data-vs-test]").forEach(btn => btn.addEventListener("click", () => {
    const secure = btn.dataset.kind === "secure_vault";
    const other = btn.dataset.other || "the vault's other device", mine = btn.dataset.mine || "";
    const needsPw = !!btn.dataset.encrypted || !secure;
    const box = dialog("<h3>Test signing with " + esc(btn.dataset.name) + "</h3>"
      + (secure
          ? "<p>The app prepares the smallest possible transaction: <strong>1 wei of ETH on Base, from this vault to itself</strong> (far less than a cent). You approve it on <strong>" + esc(other) + "</strong>.</p>"
            + "<p><strong>It is a real transaction and it will be sent.</strong> Once both have signed, the Vultisig app on " + esc(other) + " sends it: 1 wei goes from the vault back to the vault, and the vault pays the network fee, a small fraction of a cent. It has to be a real transaction because that is the only thing the other device can display and sign.</p>"
          : "<p>The app and Vultisig's server sign a short message together. <strong>It moves no funds and approves nothing.</strong> It proves the two can sign, and that the result is this vault's signature.</p>")
      + (needsPw ? '<label>' + (secure ? "Password of this share" : "Vault password") + '<input type="password" id="vsTestPw" autocomplete="off"></label>' : "")
      + '<div class="modal-actions">' + closeBtn() + '<button type="button" class="modal-confirm-green" id="vsTestGo">Start</button></div>');
    const start = async () => {
      const pw = needsPw ? box.querySelector("#vsTestPw").value : "";
      const r = await post("/api/vaults/test", { id: btn.dataset.vsTest, password: pw });
      if (!r.ok) return say(r.error || "Could not start", "err");
      follow(r.job, secure, btn.dataset.name, other, mine);
    };
    box.querySelector("#vsTestGo").addEventListener("click", start);
    const pwEl = box.querySelector("#vsTestPw");
    if (pwEl) { pwEl.focus(); pwEl.addEventListener("keydown", e => { if (e.key === "Enter") start(); }); }
  }));

  function follow(job, secure, name, other, mine) {
    let stopped = false, shownQr = null;
    const finished = s => s === "done" || s === "failed" || s === "cancelled";
    onClose = () => { stopped = true; if (!finished(job.status)) post("/api/vaults/cancel", { id: job.id }); };
    const draw = j => {
      if (j.status === "done") {
        dialog('<h3 class="vs-good">Signed by both</h3><p>' + esc(name) + " and " + (secure ? esc(other) : "Vultisig's server") + " signed together, and the signature is this vault's:</p>"
          + "<dl><dt>Address</dt><dd>" + esc(j.result.address) + "</dd><dt>Signed</dt><dd>" + esc(j.message) + "</dd></dl>"
          + "<p>Pairing works. " + (secure ? "The Vultisig app on " + esc(other) + " sends the transaction it approved: 1 wei from the vault to itself, plus a network fee of a fraction of a cent. This app sent nothing." : "Nothing was moved.") + "</p>" + '<div class="modal-actions">' + closeBtn("Done") + "</div>");
        return;
      }
      if (j.status === "failed" || j.status === "cancelled") {
        dialog("<h3>" + (j.status === "cancelled" ? "Cancelled" : "The test did not complete") + "</h3>"
          + (j.error ? '<p class="vs-bad">' + esc(j.error) + "</p>" : "") + "<p>Nothing was signed.</p>"
          + (secure ? "<p>If the other device kept spinning: the usual cause is scanning with " + (mine ? "<strong>" + esc(mine) + "</strong>" : "the device whose share was added here") + ", which is the share this app holds. Scan with <strong>" + esc(other) + "</strong> instead. Other causes: a different vault was open on the device, or one side could not reach Vultisig's relay.</p>" : "")
          + '<div class="modal-actions">' + closeBtn("Close") + "</div>");
        return;
      }
      const waitingText = j.status === "starting" ? "Preparing…"
        : j.status === "joined" ? esc(other) + " joined (" + j.joined + (j.required ? " of " + j.required : "") + "). Signing…"
        : "Waiting for " + other + "…";
      if (secure && j.qr_svg) {
        if (shownQr !== j.qr_svg) {
          shownQr = j.qr_svg;
          dialog("<h3>Scan with " + esc(other) + "</h3>"
            + (mine ? '<p class="vs-warn">Not with ' + esc(mine) + ": this app is signing as " + esc(mine) + ", so that device would be signing with itself and will spin without finishing.</p>" : "")
            + '<ol class="vs-steps"><li>Open the Vultisig app on <strong>' + esc(other) + "</strong> and choose <strong>" + esc(name) + "</strong>.</li><li>Tap scan and point it at this code.</li><li>It should show: <strong>send 0.000000000000000001 ETH on Base to this vault's own address</strong>. If it shows anything else, do not approve.</li></ol>"
            + '<div class="vs-qr">' + j.qr_svg + "</div>"
            + '<p class="vs-status" id="vsStatus"></p>'
            + '<p style="font-size:0.74rem;color:rgba(255,255,255,0.45)">Approving sends this transaction from ' + esc(other) + '. The request is dropped if nothing is approved in 5 minutes.</p>'
            + '<div class="modal-actions">' + closeBtn() + "</div>");
        }
        const st = shade && shade.querySelector("#vsStatus");
        if (st) st.textContent = waitingText;
      } else {
        dialog("<h3>Signing…</h3><p class=\"vs-status\">" + esc(secure ? waitingText : "Signing with Vultisig's server…") + '</p><div class="modal-actions">' + closeBtn() + "</div>");
      }
    };
    const tick = async () => {
      if (stopped) return;
      const r = await fetch("/api/vaults/job?id=" + encodeURIComponent(job.id)).then(x => x.json()).catch(() => null);
      if (stopped) return;
      if (r && r.ok && r.job) { job = r.job; draw(job); if (finished(job.status)) { onClose = null; return; } }
      setTimeout(tick, 1000);
    };
    draw(job);
    setTimeout(tick, 600);
  }
}
