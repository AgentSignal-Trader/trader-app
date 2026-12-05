/**
 * staking-page.mjs — the Cosmos staking section of the Yield page: one accordion per chain.
 *
 * The page asks GET /api/yield/staking (cosmos/staking-view.mjs) and draws each chain like the
 * Uniswap chains above it: name, wallets and validators, rewards waiting, value. Open, it lists
 * each wallet's stake with a Claim button where the app holds the key. The buttons are the ones
 * cosmos-page.mjs already handles (classes ca-btn, ca-move, ca-swap), so the dialogs are the same.
 *
 * The script is a real function turned to text; keep it that way. Names come from the wallet list
 * and chains: everything shown goes through esc().
 */

export const STAKING_CSS = `
.st-wallet { color: #fafafa; font-weight: 600; }
.st-addr { font-size: 0.68rem; color: rgba(255,255,255,0.35); font-family: monospace; }
.st-sub { font-size: 0.68rem; color: rgba(255,255,255,0.35); margin-top: 0.1rem; }
.st-why { font-size: 0.68rem; color: rgba(255,255,255,0.4); }
.st-failed { font-size: 0.74rem; color: #d9fbfd; margin: 0.4rem 0 0; }
#stakingChains .uni-table tbody tr { cursor: default; }
#stakingChains .ca-btn { white-space: nowrap; }
`;

export const stakingScript = () => `(${stakingClient.toString()})();`;

/** Runs in the page. */
function stakingClient() {
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const usd = n => (n == null ? "—" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const amt = n => (n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : n >= 1 ? n.toFixed(2) : n > 0 ? String(+n.toPrecision(3)) : "0");
  const short = a => (a ? a.slice(0, a.indexOf("1") + 5) + "…" + a.slice(-4) : "");
  const sub = v => (v != null && v >= 0.01 ? '<div class="st-sub">' + usd(v) + "</div>" : "");
  const host = document.getElementById("stakingChains"), note = document.getElementById("stakingNote");
  if (!host) return;

  function walletRow(c, w) {
    const claim = w.can_claim
      ? '<button type="button" class="ca-btn" data-wallet="' + esc(w.id) + '" data-chain="' + esc(c.key) + '">Claim ' + amt(w.rewards) + " " + esc(c.symbol) + "</button>"
      : w.why_not ? '<span class="st-why">' + esc(w.why_not) + "</span>" : "";
    return '<tr><td style="text-align:left"><div class="st-wallet">' + esc(w.name) + '</div><div class="st-addr" title="' + esc(w.address) + '">' + esc(short(w.address)) + (w.validators ? " · " + w.validators + " validator" + (w.validators > 1 ? "s" : "") : "") + "</div></td>"
      + "<td>" + (w.staked > 0 ? amt(w.staked) + " " + esc(c.symbol) + sub(c.price > 0 ? w.staked * c.price : null) : '<span class="st-why">Nothing staked</span>') + "</td>"
      + '<td style="color:' + (w.rewards > 0 ? "#A8F1F7" : "rgba(255,255,255,0.3)") + '">' + (w.rewards > 0 ? amt(w.rewards) + " " + esc(c.symbol) + sub(w.rewards_usd) : "—") + "</td>"
      + "<td>" + (w.unbonding > 0 ? amt(w.unbonding) + " " + esc(c.symbol) : "—") + "</td>"
      + "<td>" + (w.can_manage ? '<button type="button" class="ca-stake" data-wallet="' + esc(w.id) + '" data-chain="' + esc(c.key) + '">Manage stake</button> ' : "") + claim + "</td></tr>";
  }
  function moreButtons(c) {
    const out = [];
    for (const w of c.wallets) {
      for (const m of w.moves || []) out.push('<button type="button" class="ca-move" data-wallet="' + esc(w.id) + '" data-from="' + esc(m.from) + '" data-to="' + esc(m.to) + '" data-symbol="' + esc(m.symbol) + '" data-from-name="' + esc(m.from_name) + '" data-to-name="' + esc(m.to_name) + '">Move ' + esc(m.symbol) + " <span>" + amt(m.amount) + " in " + esc(w.name) + "</span> → " + esc(m.to_name) + "</button>");
      for (const s of w.swaps || []) out.push('<button type="button" class="ca-swap" data-wallet="' + esc(w.id) + '" data-denom="' + esc(s.denom) + '" data-symbol="' + esc(s.symbol) + '">Swap ' + esc(s.symbol) + " <span>" + amt(s.amount) + " in " + esc(w.name) + "</span> → USDC</button>");
    }
    return out.length ? '<div class="ca-row">' + out.join("") + "</div>" : "";
  }
  function chainHtml(c, open) {
    const rows = c.wallets.filter(w => w.staked > 0 || w.rewards > 0 || w.unbonding > 0 || w.can_manage);
    const staking = c.wallets.filter(w => w.staked > 0 || w.rewards > 0 || w.unbonding > 0).length;
    const meta = [staking ? staking + " wallet" + (staking > 1 ? "s" : "") : "Nothing staked", c.validators ? c.validators + " validator" + (c.validators > 1 ? "s" : "") : "", c.unbonding_days ? c.unbonding_days + " days to unstake" : ""].filter(Boolean).join(" · ");
    const zero = !(c.value_usd > 0);
    return '<details class="yl-chain" id="stchain-' + esc(c.key) + '"' + (open ? " open" : "") + ">"
      + '<summary><span class="yl-chev">▶</span>' + tokIcon("cosmos", c.symbol) + '<span class="yl-name">' + esc(c.name) + '</span><span class="yl-meta">' + esc(meta) + "</span>"
      + '<span class="yl-fees">' + (c.rewards > 0 ? "+" + (c.rewards_usd != null && c.rewards_usd >= 0.01 ? usd(c.rewards_usd) : amt(c.rewards) + " " + esc(c.symbol)) + " rewards" : "") + "</span>"
      + '<span class="yl-total' + (zero ? " zero" : "") + '">' + (c.value_usd != null ? usd(c.value_usd) : amt(c.staked) + " " + esc(c.symbol)) + "</span></summary>"
      // A wallet with nothing staked here has no line; what it can move or swap is in the buttons underneath.
      + '<div class="yl-body">' + (rows.length ? '<table class="uni-table"><thead><tr><th style="text-align:left">Wallet</th><th>Staked</th><th>Rewards</th><th>Unbonding</th><th style="width:18rem"></th></tr></thead><tbody>'
      + rows.map(w => walletRow(c, w)).join("") + "</tbody></table>" : "") + moreButtons(c) + "</div></details>";
  }

  window.loadStaking = async function (fresh) {
    const wasOpen = new Set([...host.querySelectorAll("details[open]")].map(d => d.id));
    if (!host.children.length) host.innerHTML = '<p class="hint">Reading staked balances…</p>';
    let d;
    try { d = await fetch("/api/yield/staking" + (fresh ? "?fresh=1" : "")).then(r => r.json()); } catch (e) { d = { ok: false, error: e.message }; }
    if (!d.ok) { host.innerHTML = '<p class="hint" style="color:#f87171">Staking could not be read: ' + esc(d.error || "unknown error") + "</p>"; return; }
    if (!d.wallets) { host.innerHTML = '<p class="hint">No Cosmos wallet is listed. Add an address or a Keplr key in Settings → Wallets.</p>'; note.textContent = ""; return; }
    host.innerHTML = d.chains.length ? d.chains.map(c => chainHtml(c, wasOpen.has("stchain-" + c.key))).join("") : '<p class="hint">Nothing is staked in the listed wallets.</p>';
    note.textContent = d.chains.length ? usd(d.totals.value_usd) + " staked" + (d.totals.rewards_usd >= 0.01 ? " · " + usd(d.totals.rewards_usd) + " in rewards waiting" : "") : "";
    if (typeof yStakeTiles === "function") yStakeTiles(d.chains.length ? d.totals : null);       // the tiles at the top of the page
    if (d.failed.length) host.insertAdjacentHTML("beforeend", '<p class="st-failed">Not read, so not shown: ' + d.failed.map(f => esc(f.wallet) + (f.chain ? " on " + esc(f.chain) : "") + " (" + esc(f.error) + ")").join("; ") + "</p>");
  };
  window.loadStaking(false);
}
