/**
 * pools-page.mjs — the Osmosis, THORChain and Raydium (Solana) accordions of the Yield page, under the Uniswap chains.
 * Osmosis and THORChain are view only; a Raydium row has a Manage button (dialogs in raydium-page.mjs). The page asks GET /api/yield/pools (cosmos/pools-view.mjs).
 *
 * The script is a real function turned to text; keep it that way. It uses the page's own
 * rangeGauge, tokIcon, tokPair, ySetChain and yThorStake. Everything from the chains goes through esc().
 */
export const poolsScript = () => `(${poolsClient.toString()})();`;

/** Runs in the page. */
function poolsClient() {
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const usd = n => (n == null ? "—" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const amt = n => (n == null ? "?" : n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : String(+Number(n).toPrecision(4)));
  const host = document.getElementById("yCosmosPools");
  if (!host) return;
  const isReward = p => / (rewards|fees)$/.test(p.symbol);
  const sum = (rows, of) => rows.reduce((s, r) => s + (of(r) || 0), 0);
  const rewardsOf = r => sum(r.parts.filter(isReward), p => p.value_usd);
  const parts = (list) => list.map(p => esc(amt(p.amount)) + " " + esc(p.symbol.replace(/ (rewards|fees)$/, ""))).join(" + ");

  function line(r, gauge) {
    const held = r.parts.filter(p => !isReward(p)), owed = r.parts.filter(isReward);
    // "BTC/RUNE" and "ATOM/OSMO" show both coins; a stake shows its one
    const names = String(r.symbol).split("/");
    const icons = names.length > 1 ? tokPair(r.chain, names.map(n => [n])) : '<span class="tk-one">' + tokIcon(r.chain, r.symbol) + "</span>";
    return '<tr><td style="text-align:left"><div style="display:flex;align-items:center">' + icons + '<div><div style="color:#fafafa;font-weight:600">' + esc(gauge ? r.symbol : r.name) + '</div><div style="font-size:0.68rem;color:rgba(255,255,255,0.35)">' + esc(gauge ? r.name : r.note) + "</div></div></div></td>"
      + "<td>" + esc(r.wallet) + "</td>"
      + (gauge ? "<td>" + (r.range ? rangeGauge(r.range) : "—") + "</td>" : "")
      + "<td>" + (held.length ? parts(held) : esc(amt(r.amount)) + " " + esc(r.symbol)) + "</td>"
      + '<td style="color:' + (owed.length ? "#A8F1F7" : "rgba(255,255,255,0.3)") + '">' + (owed.length ? parts(owed) : "—") + "</td>"
      + "<td>" + (r.value_usd == null ? "No price" : usd(r.value_usd)) + "</td>"
      + (r.chain === "osmosis" ? "<td>" + (r.can_manage ? '<button type="button" class="rd-btn" data-os-manage="' + esc(r.position) + '">Manage position</button>' : '<span style="font-size:0.7rem;color:rgba(255,255,255,0.3)">Watched only</span>') + "</td>" : "")
      + (r.chain === "solana" ? "<td>" + (r.can_manage ? '<button type="button" class="rd-btn" data-rd-manage="' + esc(r.nft) + '">Manage position</button>' : '<span style="font-size:0.7rem;color:rgba(255,255,255,0.3)">Watched only</span>') + "</td>" : "") + "</tr>";
  }
  function section(key, title, rows, gauge, meta, note, open) {
    const total = sum(rows, r => r.value_usd), rewards = sum(rows, rewardsOf);
    return '<details class="yl-chain" id="ychain-' + key + '"' + (open ? " open" : "") + '><summary><span class="yl-chev">▶</span><span class="yl-name">' + title + '</span><span class="yl-meta">' + esc(meta) + "</span>"
      + '<span class="yl-fees">' + (rewards >= 0.01 ? "+" + usd(rewards) + " rewards" : "") + '</span><span class="yl-total' + (total > 0 ? "" : " zero") + '">' + usd(total) + "</span></summary>"
      + '<div class="yl-body">' + (rows.length ? '<table class="uni-table"><thead><tr><th style="text-align:left">Position</th><th>Wallet</th>' + (gauge ? "<th>Range</th>" : "") + "<th>Holds</th><th>" + (key === "solana" ? "Uncollected" : "Rewards") + "</th><th>Value</th>" + (key === "solana" || key === "osmosis" ? "<th></th>" : "") + "</tr></thead><tbody>"
      + rows.map(r => line({ ...r, chain: key }, gauge)).join("") + "</tbody></table>" : "") + (note ? '<p class="hint" style="padding:0.6rem 1rem;margin:0">' + note + "</p>" : "") + "</div></details>";
  }
  const totals = rows => rows.map(r => ({ totalLiquidityUsd: r.value_usd, totalFeesUsd: rewardsOf(r), inRange: !!(r.range && r.range.inRange) }));

  window.loadPools = async function (fresh) {
    const wasOpen = new Set([...host.querySelectorAll("details[open]")].map(d => d.id));
    let d;
    try { d = await fetch("/api/yield/pools" + (fresh ? "?fresh=1" : "")).then(r => r.json()); } catch (e) { d = { ok: false, error: e.message }; }
    if (!d.ok) { host.innerHTML = '<p class="hint" style="color:#f87171">Osmosis, THORChain and Raydium could not be read: ' + esc(d.error || "unknown error") + "</p>"; return; }
    const failedAt = where => d.failed.filter(f => f.where === where).map(f => esc(f.wallet) + " (" + esc(f.error) + ")").join("; ");
    const notRead = where => (failedAt(where) ? "Not read, so not shown: " + failedAt(where) + ". " : "");
    let html = "";
    if (d.asked.osmosis) {
      const n = d.osmosis.length;
      html += section("osmosis", "Osmosis", d.osmosis, true, n ? n + " position" + (n > 1 ? "s" : "") + " · " + d.osmosis.filter(r => r.range && r.range.inRange).length + " in range" : notRead("Osmosis") ? "Not read" : "No positions",
        notRead("Osmosis") + (d.can_open_osmosis ? '<button type="button" class="rd-btn" id="osOpenBtn">Open a position…</button>' : ""), wasOpen.has("ychain-osmosis"));
    }
    if (d.asked.thorchain || d.thorchain.length) {
      const n = d.thorchain.length;
      html += section("thorchain", "THORChain", d.thorchain, false, n ? n + " position" + (n > 1 ? "s" : "") + " in pools, stakes and bonds" : notRead("THORChain") ? "Not read" : "No positions",
        notRead("THORChain") + "A position recorded only under a Bitcoin or other non-EVM address is not found.", wasOpen.has("ychain-thorchain"));
    }
    const ray = d.raydium || [];
    if (d.asked.solana) {
      const n = ray.length;
      html += section("solana", "Raydium · Solana", ray, true, n ? n + " position" + (n > 1 ? "s" : "") + " · " + ray.filter(r => r.range && r.range.inRange).length + " in range" : notRead("Raydium") ? "Not read" : "No positions",
        notRead("Raydium") + (d.can_open_raydium ? '<button type="button" class="rd-btn" id="rdOpenBtn">Open a position…</button>' : "Add a Solana wallet in Settings → Wallets to open or manage positions."), wasOpen.has("ychain-solana"));
    }
    host.innerHTML = html;
    host.querySelectorAll("[data-rd-manage]").forEach(b => b.addEventListener("click", () => { const row = ray.find(r => r.nft === b.getAttribute("data-rd-manage")); if (row && typeof raydiumManage === "function") raydiumManage(row); }));
    host.querySelectorAll("[data-os-manage]").forEach(b => b.addEventListener("click", () => { const row = d.osmosis.find(r => String(r.position) === b.getAttribute("data-os-manage")); if (row && typeof osmosisManage === "function") osmosisManage(row); }));
    const osOpen = host.querySelector("#osOpenBtn");
    if (osOpen) osOpen.addEventListener("click", () => { if (typeof osmosisOpen === "function") osmosisOpen(); });
    const openBtn = host.querySelector("#rdOpenBtn");
    if (openBtn) openBtn.addEventListener("click", () => { if (typeof raydiumOpen === "function") raydiumOpen(); });
    if (typeof ySetChain === "function") ySetChain("solana", totals(ray));
    const pools = d.thorchain.filter(r => r.kind === "lp-thor"), staked = d.thorchain.filter(r => r.kind !== "lp-thor");
    if (typeof ySetChain === "function") { ySetChain("osmosis", totals(d.osmosis)); ySetChain("thorchain", totals(pools)); }
    if (typeof yThorStake === "function") yThorStake(staked.length ? { staked_usd: sum(staked, r => r.value_usd) - sum(staked, rewardsOf), rewards_usd: sum(staked, rewardsOf) } : null);
  };
  window.loadPools(false);
}
