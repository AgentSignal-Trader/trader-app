/**
 * vault-dialog.mjs — the dialog a page shows while a vault and its other device sign something.
 *
 * It asks the server to start (any route that answers { ok, job }), then follows
 * the job from vaults.mjs: QR code, other device joined, signed, on chain, or
 * failed. Used by the Yield page for collecting fees. The script is a real
 * function turned to text; it defines `window.vaultSign(options)`.
 */

export const VAULT_DIALOG_CSS = `
.vd-shade { position: fixed; inset: 0; background: rgba(0,0,0,0.72); z-index: 80; display: flex; align-items: center; justify-content: center; padding: 1.5rem; }
.vd-box { background: #141414; border: 1px solid rgba(255,255,255,0.14); border-radius: 12px; max-width: 560px; width: 100%; max-height: 90vh; overflow: auto; padding: 1.5rem; font-size: 0.85rem; line-height: 1.55; color: rgba(255,255,255,0.8); text-align: left; }
.vd-box h3 { margin: 0 0 0.8rem; font-size: 1rem; color: #fff; }
.vd-box p { margin: 0 0 0.7rem; }
.vd-box dl { display: grid; grid-template-columns: auto 1fr; gap: 0.3rem 1rem; margin: 0 0 0.9rem; font-size: 0.8rem; }
.vd-box dt { color: rgba(255,255,255,0.45); }
.vd-box dd { margin: 0; color: #fff; word-break: break-all; }
.vd-box label { display: block; font-size: 0.75rem; color: rgba(255,255,255,0.55); margin-bottom: 0.7rem; }
.vd-box input[type=password] { width: 100%; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.18); border-radius: 7px; color: #fff; padding: 0.45rem 0.6rem; font-size: 0.82rem; margin-top: 0.25rem; }
.vd-actions { display: flex; justify-content: flex-end; gap: 0.6rem; margin-top: 1.1rem; }
.vd-btn { background: transparent; border: 1px solid rgba(168,241,247,0.3); color: #A8F1F7; border-radius: 7px; padding: 0.35rem 0.8rem; font-size: 0.76rem; cursor: pointer; }
.vd-btn.solid { background: #A8F1F7; color: #000; border-color: #A8F1F7; font-weight: 600; }
.vd-btn:disabled { opacity: 0.5; cursor: default; }
.vd-qr { background: #fff; border-radius: 10px; padding: 0.6rem; width: 260px; height: 260px; margin: 0.4rem auto 0.9rem; }
.vd-qr svg { width: 100%; height: 100%; display: block; }
.vd-steps { margin: 0 0 0.8rem 1.1rem; padding: 0; }
.vd-status { text-align: center; font-size: 0.82rem; margin: 0.2rem 0 0.4rem; }
.vd-warn { color: #fbbf24; } .vd-bad { color: #f87171; } .vd-good { color: #4ade80; }
`;

export const vaultDialogScript = () => `(${vaultDialogClient.toString()})();`;

/** Runs in the page. */
function vaultDialogClient() {
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const post = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  let shade = null, onClose = null;
  const close = () => { if (onClose) { const f = onClose; onClose = null; f(); } if (shade) { shade.remove(); shade = null; } };
  const draw = html => {
    if (!shade) { shade = document.createElement("div"); shade.className = "vd-shade"; document.body.appendChild(shade); }
    shade.innerHTML = '<div class="vd-box">' + html + "</div>";
    shade.querySelectorAll("[data-vd-close]").forEach(b => b.addEventListener("click", close));
    return shade.firstChild;
  };
  const closeBtn = label => '<button type="button" class="vd-btn" data-vd-close>' + (label || "Cancel") + "</button>";

  /**
   * options:
   *   title        heading of the first screen
   *   intro        HTML: what is about to happen
   *   expect       HTML: what the other device should show before approving
   *   share        { name, mine, other, encrypted, kind, id, remembered }   remembered: seconds the app still holds the password for
   *   start        (password, remember) => Promise<{ ok, job, error }>
   *   result       (job) => HTML for the finished screen
   *   onDone       () => void, after a finished job's screen is closed
 *   doneLabel    (job) => text of the finished screen's button (default "Done")
 *   keepOpen     true when another step follows this one: the "Signed" screen then asks to stay
   */
  window.vaultSign = function (o) {
    const share = o.share || {};
    const secure = share.kind !== "fast_vault";
    const other = share.other || "the vault's other device", mine = share.mine || "";
    const wantsPw = !!share.encrypted || !secure;
    const held = wantsPw && share.remembered > 0;            // typed a few minutes ago and kept in the app's memory
    const needsPw = wantsPw && !held;
    const mins = Math.max(1, Math.round((share.remembered || 0) / 60));
    const keep = () => { try { return localStorage.getItem("vdRemember") === "1"; } catch (e) { return false; } };
    const finished = s => s === "done" || s === "failed" || s === "cancelled";

    const box = draw("<h3>" + esc(o.title) + "</h3>" + o.intro
      + (secure ? "<p>You approve on <strong>" + esc(other) + "</strong>. That device shows the transaction, co-signs it and <strong>sends it</strong>; the vault pays the network fee.</p>" : "")
      + (needsPw ? "<label>" + (secure ? "Password of this share" : "Vault password") + '<input type="password" id="vdPw" autocomplete="off"></label>'
          + '<label style="display:flex;align-items:center;gap:0.4rem;cursor:pointer"><input type="checkbox" id="vdKeep"' + (keep() ? " checked" : "") + "> Remember it for 10 minutes. Kept in this app's memory only, never saved.</label>" : "")
      + (held ? '<p style="font-size:0.76rem;color:rgba(255,255,255,0.55)">Password remembered for about ' + mins + " more minute" + (mins === 1 ? "" : "s") + '. <a href="#" id="vdForget" style="color:#A8F1F7">Forget it now</a></p>' : "")
      + '<div class="vd-actions">' + closeBtn() + '<button type="button" class="vd-btn solid" id="vdGo">Continue</button></div>');
    const go = box.querySelector("#vdGo");
    const begin = async () => {
      go.disabled = true; go.textContent = "Preparing…";
      const pwEl = box.querySelector("#vdPw");
      const keepEl = box.querySelector("#vdKeep");
      if (keepEl) { try { localStorage.setItem("vdRemember", keepEl.checked ? "1" : "0"); } catch (e) {} }
      const r = await o.start(pwEl ? pwEl.value : "", !!(keepEl && keepEl.checked));
      if (!r.ok) { go.disabled = false; go.textContent = "Continue"; draw("<h3>Could not start</h3><p class=\"vd-bad\">" + esc(r.error || "Unknown error") + "</p><p>Nothing was signed.</p><div class=\"vd-actions\">" + closeBtn("Close") + "</div>"); return; }
      follow(r.job);
    };
    go.addEventListener("click", begin);
    const forget = box.querySelector("#vdForget");
    if (forget) forget.addEventListener("click", async e => { e.preventDefault(); await post("/api/vaults/forget", { id: share.id }); share.remembered = 0; window.vaultSign(o); });
    const pw = box.querySelector("#vdPw");
    if (pw) { pw.focus(); pw.addEventListener("keydown", e => { if (e.key === "Enter") begin(); }); }

    function follow(job) {
      let stopped = false, shownQr = null, signedShown = false;
      onClose = () => { stopped = true; if (!finished(job.status)) post("/api/vaults/cancel", { id: job.id }); };
      const show = j => {
        if (j.status === "done") {
          onClose = () => { if (o.onDone) o.onDone(); };
          const html = o.result(j);                                // first: it decides what the button says
          draw(html + '<div class="vd-actions">' + closeBtn(o.doneLabel ? o.doneLabel(j) : "Done").replace('class="vd-btn"', 'class="vd-btn solid"') + "</div>");
          return;
        }
        if (j.status === "failed" || j.status === "cancelled") {
          draw("<h3>" + (j.status === "cancelled" ? "Cancelled" : "It did not complete") + "</h3>" + (j.error ? '<p class="vd-bad">' + esc(j.error) + "</p>" : "")
            + (j.stage ? "<p class=\"vd-warn\">It had already been signed by both devices, so it may still be sent. Check the vault's activity before trying again.</p>" : "<p>Nothing was signed.</p>")
            + (secure && !j.stage && j.status === "failed" ? "<p>If the other device kept spinning: the usual cause is scanning with " + (mine ? "<strong>" + esc(mine) + "</strong>" : "the device whose share is in this app") + ". Scan with <strong>" + esc(other) + "</strong> instead.</p>" : "")
            + '<div class="vd-actions">' + closeBtn("Close") + "</div>");
          return;
        }
        if (j.stage) {                                            // signed; waiting for it to land
          if (!signedShown) { signedShown = true; draw('<h3 class="vd-good">Signed</h3><p class="vd-status" id="vdStatus"></p>' + (o.keepOpen ? '<p class="vd-warn">Keep this open. More steps follow, and the next one is shown here once this one is on chain.</p><div class="vd-actions">' + closeBtn("Stop here") : '<p style="font-size:0.74rem;color:rgba(255,255,255,0.45)">You can close this; the transaction is on its way either way.</p><div class="vd-actions">' + closeBtn("Close")) + "</div>"); onClose = () => { stopped = true; }; }
          const st = shade && shade.querySelector("#vdStatus"); if (st) st.textContent = j.stage;
          return;
        }
        const waiting = j.status === "starting" ? "Preparing the transaction…" : j.status === "joined" ? other + " joined (" + j.joined + (j.required ? " of " + j.required : "") + "). Signing…" : "Waiting for " + other + "…";
        if (secure && j.qr_svg) {
          if (shownQr !== j.qr_svg) {
            shownQr = j.qr_svg;
            draw("<h3>Scan with " + esc(other) + "</h3>"
              + (mine ? '<p class="vd-warn">Not with ' + esc(mine) + ": this app is signing as " + esc(mine) + ".</p>" : "")
              + '<ol class="vd-steps"><li>Open the Vultisig app on <strong>' + esc(other) + "</strong> and choose <strong>" + esc(share.name) + "</strong>.</li><li>Tap scan and point it at this code.</li><li>" + o.expect + "</li></ol>"
              + '<div class="vd-qr">' + j.qr_svg + "</div>"
              + '<p class="vd-status" id="vdStatus"></p>'
              + '<p style="font-size:0.74rem;color:rgba(255,255,255,0.45)">Approving sends the transaction from ' + esc(other) + ". The request is dropped if nothing is approved in 5 minutes.</p>"
              + '<div class="vd-actions">' + closeBtn() + "</div>");
          }
          const st = shade && shade.querySelector("#vdStatus"); if (st) st.textContent = waiting;
        } else {
          draw("<h3>Working…</h3><p class=\"vd-status\">" + esc(secure ? waiting : "Signing with Vultisig's server…") + '</p><div class="vd-actions">' + closeBtn() + "</div>");
        }
      };
      const tick = async () => {
        if (stopped) return;
        const r = await fetch("/api/vaults/job?id=" + encodeURIComponent(job.id)).then(x => x.json()).catch(() => null);
        if (stopped) return;
        if (r && r.ok && r.job) { job = r.job; show(job); if (finished(job.status)) return; }
        setTimeout(tick, 1000);
      };
      show(job);
      setTimeout(tick, 600);
    }
  };
}
