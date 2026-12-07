/**
 * lp-page.mjs — the "Manage" dialog of a liquidity position on the Yield page.
 *
 * `window.lpManage({ chain, version, tokenId })` opens it: remove liquidity, add,
 * put the fees back in, or move to a new range. The dialog asks the server for a
 * preview (lp/actions.mjs), shows it, and only then offers the button.
 *   key wallet    the click runs the whole action on the server and the outcome is listed
 *   vault share   each transaction goes through the vault dialog (vault-dialog.mjs); when
 *                 one lands and there is more to do, the next is previewed and offered
 *
 * The script is a real function turned to text; keep it that way. Everything the
 * server sends is text, and token symbols come from contracts anyone can deploy:
 * all of it goes through esc(). Uses the vault dialog's styles (.vd-*).
 */

export const LP_PAGE_CSS = `
.lp-tabs { display: flex; gap: 0.4rem; margin: 0 0 0.9rem; flex-wrap: wrap; }
.lp-tab, .lp-opt { background: transparent; border: 1px solid rgba(255,255,255,0.14); color: rgba(255,255,255,0.65); border-radius: 7px; padding: 0.28rem 0.7rem; font-size: 0.75rem; cursor: pointer; }
.lp-tab.on, .lp-opt.on { border-color: #A8F1F7; color: #A8F1F7; background: rgba(168,241,247,0.07); }
.lp-tab:disabled, .lp-opt:disabled { opacity: 0.5; cursor: default; }
.lp-row { display: flex; align-items: center; gap: 0.4rem; margin: 0 0 0.7rem; flex-wrap: wrap; font-size: 0.75rem; color: rgba(255,255,255,0.5); }
.lp-row > span:first-child { min-width: 5.5rem; }
.lp-row input { width: 8rem; background: #0b0b0b; border: 1px solid rgba(255,255,255,0.18); border-radius: 7px; color: #fff; padding: 0.3rem 0.5rem; font-size: 0.78rem; }
.lp-sub { color: rgba(255,255,255,0.4); font-size: 0.72rem; }
.lp-note { font-size: 0.74rem; color: #d9fbfd; margin: 0 0 0.5rem; }
.lp-stages { margin: 0 0 0.8rem 1.1rem; padding: 0; font-size: 0.8rem; }
.lp-stages li { margin-bottom: 0.45rem; }
.lp-manage-btn { font-size: 0.72rem; padding: 0.3rem 0.75rem; border-radius: 6px; border: 1px solid rgba(168,241,247,0.3); color: #A8F1F7; background: transparent; cursor: pointer; white-space: nowrap; }
.lp-manage-btn:hover { background: rgba(168,241,247,0.08); }
.lp-pools { border-top: 1px solid rgba(255,255,255,0.07); padding: 0.7rem 1rem 0.9rem; }
.lp-pools-h { font-size: 0.66rem; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(255,255,255,0.38); margin-bottom: 0.5rem; }
.lp-pool { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.4rem 0; font-size: 0.8rem; color: #fafafa; }
.lp-pool-x { background: none; border: 1px solid rgba(255,255,255,0.15); color: rgba(255,255,255,0.5); border-radius: 6px; padding: 0.2rem 0.5rem; font-size: 0.75rem; cursor: pointer; }
`;

export const lpPageScript = () => `(${lpPageClient.toString()})();`;

/** Runs in the page. */
function lpPageClient() {
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const post = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
  const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");

  let shade = null;
  const close = () => { if (shade) { shade.remove(); shade = null; } };
  const draw = html => {
    if (!shade) { shade = document.createElement("div"); shade.className = "modal-overlay open"; document.body.appendChild(shade); }
    shade.innerHTML = '<div class="modal modal-flow vd-box">' + html + "</div>";
    shade.querySelectorAll("[data-lp-close]").forEach(b => b.addEventListener("click", close));
    return shade.firstChild;
  };
  const closeBtn = label => '<button type="button" class="modal-cancel" data-lp-close>' + (label || "Cancel") + "</button>";
  const pick = (name, values, current, suffix) => values.map(v => '<button type="button" class="lp-opt' + (v === current ? " on" : "") + '" data-set="' + name + '" data-value="' + v + '">' + v + suffix + "</button>").join("");
  const limit = o => '<div class="lp-row"><span>Price limit</span>' + pick("slippagePct", [0.5, 1, 2], o.slippagePct, "%") + '<span class="lp-sub">the chain refuses it if the price moves further</span></div>';

  const header = p => p.token_id == null
    ? "<dl><dt>Pool</dt><dd>" + esc(p.pair) + " " + esc(p.fee_pct) + "% · Uniswap " + esc(p.version) + " on " + esc(p.chain_name) + "</dd><dt>Price now</dt><dd>" + esc(p.price) + " " + esc(p.price_unit) + "</dd></dl>"
    : "<dl><dt>Position</dt><dd>" + esc(p.pair) + " #" + esc(p.token_id) + " · Uniswap " + esc(p.version) + " on " + esc(p.chain_name) + "</dd>"
    + "<dt>Range</dt><dd>" + esc(p.range) + (p.has_liquidity ? ' <span class="' + (p.in_range ? "vd-good" : "vd-bad") + '">' + (p.in_range ? "in range" : "out of range") + "</span>" : ' <span class="lp-sub">empty</span>') + "</dd>"
    + "<dt>Price now</dt><dd>" + esc(p.price) + " " + esc(p.price_unit) + "</dd></dl>";
  const stagesHtml = stages => '<ol class="lp-stages">' + stages.map(s => "<li><strong>" + esc(s.title) + "</strong>" + (s.detail ? "<br>" + esc(s.detail) : "")
    + (s.link ? '<br><a href="' + esc(s.link) + '" target="_blank" rel="noopener noreferrer" style="color:#A8F1F7">' + short(s.hash) + " ↗</a>" : "") + "</li>").join("") + "</ol>";

  // The range: a width round the price, or two prices of the owner's own. `now` is token1 per token0.
  const rangeDefaults = { custom: 0, priceLower: "", priceUpper: "", inverted: null, fill: 0 };
  const quoteRank = s => (/^(USDC|USDG|USDT|DAI)/i.test(s) ? 2 : /^W?ETH$/i.test(s) ? 1 : 0);
  const isInverted = (o, sym) => (o.inverted == null ? quoteRank(sym[0]) > quoteRank(sym[1]) : !!o.inverted);
  const rangeControls = (o, sym, now) => {
    const row = '<div class="lp-row"><span>Range</span>' + (o.custom ? "" : pick("widthPct", [2, 5, 10, 20, 50], o.widthPct, "%"))
      + '<button type="button" class="lp-opt" data-custom="0"' + (o.custom ? "" : ' style="display:none"') + ">Round the price</button>"
      + '<button type="button" class="lp-opt' + (o.custom ? " on" : "") + '" data-custom="1">My own prices</button>'
      + (o.custom ? "" : '<span class="lp-sub">either side of the price now</span>') + "</div>";
    if (!o.custom) return row;
    const inv = isInverted(o, sym), unit = inv ? sym[0] + " per " + sym[1] : sym[1] + " per " + sym[0], n = Number(String(now || "").replace(/,/g, ""));
    const price = (key, label) => '<div class="lp-row"><span>' + label + '</span><input type="text" inputmode="decimal" data-price="' + key + '" placeholder="0.0" value="' + esc(o[key]) + '"><span class="lp-sub">' + esc(unit) + "</span></div>";
    return row + price("priceLower", "Lowest") + price("priceUpper", "Highest")
      + '<div class="lp-row"><span></span><span class="lp-sub">' + (n > 0 ? "Price now: " + +(inv ? 1 / n : n).toPrecision(5) + " " + esc(unit) : "") + '</span><button type="button" class="lp-opt" data-flip="' + (inv ? 0 : 1) + '">Price in the other token</button></div>';
  };

  // What the owner chooses for each action. The rest of the dialog is drawn from the server's preview.
  const ACTIONS = {
    remove: { tab: "Remove", defaults: { percent: 100, slippagePct: 1 },
      controls: o => '<div class="lp-row"><span>How much</span>' + pick("percent", [25, 50, 75, 100], o.percent, "%") + "</div>" + limit(o) },
    add: { tab: "Add", defaults: { token: 0, amount: "max", slippagePct: 1 },
      controls: (o, pos) => { const sym = (pos && pos.symbols) || ["token 0", "token 1"]; return '<div class="lp-row"><span>Amount</span>'
        + '<input type="text" inputmode="decimal" data-input="amount" placeholder="0.0" value="' + (o.amount === "max" ? "" : esc(o.amount)) + '">'
        + [0, 1].map(i => '<button type="button" class="lp-opt' + (o.amount !== "max" && o.token === i ? " on" : "") + '" data-set="token" data-value="' + i + '">' + esc(sym[i]) + "</button>").join("")
        + '<button type="button" class="lp-opt' + (o.amount === "max" ? " on" : "") + '" data-max>All the wallet holds</button></div>'
        + '<p class="lp-sub" style="margin:-0.4rem 0 0.7rem">Enter one token; the other is worked out from the range.</p>' + limit(o); } },
    collect: { tab: "Collect fees", defaults: { toUsd: 0, slippagePct: 1 },
      controls: (o, pos, ref) => { const usd = ref.chain === "robinhood" ? "USDG" : "USDC";
        return '<div class="lp-row"><span>The fees</span><button type="button" class="lp-opt' + (o.toUsd ? "" : " on") + '" data-set="toUsd" data-value="0">Keep as they are</button>'
          + '<button type="button" class="lp-opt' + (o.toUsd ? " on" : "") + '" data-set="toUsd" data-value="1">Swap all fees to ' + usd + "</button></div>" + (o.toUsd ? limit(o) : ""); } },
    compound: { tab: "Put fees back in", defaults: { slippagePct: 1 }, controls: o => limit(o) },
    rerange: { tab: "Move range", defaults: Object.assign({ widthPct: 10, slippagePct: 1 }, rangeDefaults),
      controls: (o, pos) => rangeControls(o, (pos && pos.symbols) || ["token 0", "token 1"], pos && pos.price) + limit(o) },
  };

  // A pool with no position yet: the one thing to do is open one. `ref` is { chain, pool, wallet, wallets, symbols }.
  const OPEN = { tab: "Open a position", defaults: Object.assign({ widthPct: 10, amount0: "", amount1: "", swap: 0, slippagePct: 1 }, rangeDefaults),
    controls: (o, pos, ref) => { const sym = ref.symbols || ["token 0", "token 1"], ws = ref.wallets || [];
      const amount = i => '<div class="lp-row"><span>' + esc(sym[i]) + '</span><input type="text" inputmode="decimal" data-input="amount' + i + '" data-blank="1" placeholder="0.0" value="' + esc(o["amount" + i]) + '">'
        + '<button type="button" class="lp-opt' + (o["amount" + i] === "max" ? " on" : "") + '" data-maxfor="amount' + i + '">All held</button></div>';
      return (ws.length ? '<div class="lp-row"><span>Wallet</span>' + ws.map(w => '<button type="button" class="lp-opt' + (w.address === ref.wallet ? " on" : "") + '" data-pick="' + esc(w.address) + '">' + esc(w.name) + (w.vault ? " (vault)" : "") + "</button>").join("") + "</div>"
          : '<p class="vd-warn">No wallet the app can sign with on this chain. Add one in Settings → Wallets.</p>')
        + rangeControls(o, sym, (pos && pos.price) || ref.price)
        + amount(0) + amount(1)
        + (o.custom ? '<div class="lp-row"><span>When filled</span><button type="button" class="lp-opt' + (o.fill ? "" : " on") + '" data-set="fill" data-value="0">Leave it open</button><button type="button" class="lp-opt' + (o.fill ? " on" : "") + '" data-set="fill" data-value="1">Close when filled</button><span class="lp-sub">like a limit order that earns until it fills</span></div>' : "")
        + (ref.version === "v4" ? '<p class="lp-sub" style="margin:-0.3rem 0 0.7rem">' + (o.custom ? "A range wholly above or below the price takes one token only. " : "") + 'A range round the price needs both tokens. Swapping in a V4 pool is not built, so enter both; what does not fit stays in the wallet.</p>'
          : '<div class="lp-row"><span>If the mix is off</span><button type="button" class="lp-opt' + (o.swap ? " on" : "") + '" data-set="swap" data-value="1">Swap to fit</button><button type="button" class="lp-opt' + (o.swap ? "" : " on") + '" data-set="swap" data-value="0">Fit to range</button>'
            + '<span class="lp-sub">' + (o.custom ? "for a one-token range keep Fit to range: a swap would sell all you enter" : "a range needs both tokens in a set mix") + '</span></div>') + limit(o); } };

  // ── Pools the owner added (lp/pools.mjs): a row under the chain's positions, with "Open position" ──
  const poolRow = p => '<div class="lp-pool"><div>' + tokPair(p.chain, (p.symbols || []).map((n, i) => [n, (p.tokens || [])[i]])) + '<strong>' + esc(p.pair) + '</strong> <span class="lp-sub">' + esc(p.fee_pct) + "% pool · " + esc(p.version) + (p.hooks ? " · hook " + short(p.hooks) : "") + " · "
    + (p.explorer ? '<a href="' + esc(p.explorer) + '" target="_blank" rel="noopener noreferrer" style="color:inherit">' + short(p.address) + " ↗</a>" : short(p.address))
    + (p.price ? " · " + esc(p.price) + " " + esc(p.price_unit) : " · price not read") + "</span></div>"
    + '<div><button type="button" class="lp-manage-btn" data-open-pool="' + esc(p.id) + '">Open position</button> <button type="button" class="lp-pool-x" data-drop-pool="' + esc(p.id) + '" title="Take this pool off the list. Positions are not touched.">×</button></div></div>';
  window.lpLoadPools = async function (openChain) {
    const d = await fetch("/api/lp/pools").then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
    if (!d.ok) return;
    const byChain = {};
    d.pools.forEach(p => { (byChain[p.chain] = byChain[p.chain] || []).push(p); });
    document.querySelectorAll(".lp-pools").forEach(n => n.remove());
    Object.keys(byChain).forEach(chain => {
      const acc = document.getElementById("ychain-" + chain), bodyEl = acc && acc.querySelector(".yl-body");
      if (!bodyEl) return;
      const box = document.createElement("div");
      box.className = "lp-pools";
      box.innerHTML = '<div class="lp-pools-h">Pools you added</div>' + byChain[chain].map(poolRow).join("");
      bodyEl.appendChild(box);
      if (openChain === chain) { acc.open = true; box.scrollIntoView({ block: "center", behavior: "smooth" }); }
      box.querySelectorAll("[data-open-pool]").forEach(b => b.addEventListener("click", () => {
        const p = d.pools.find(x => x.id === b.dataset.openPool);
        window.lpManage({ chain: p.chain, pool: p.address, version: p.version, wallet: (p.wallets[0] || {}).address || "", wallets: p.wallets, symbols: p.symbols, price: p.price }, "open");
      }));
      box.querySelectorAll("[data-drop-pool]").forEach(b => b.addEventListener("click", async () => {
        const p = d.pools.find(x => x.id === b.dataset.dropPool);
        if (!confirm("Take " + p.pair + " off the list? Any position you hold in it stays as it is.")) return;
        await post("/api/lp/pools/remove", { id: p.id });
        window.lpLoadPools();
      }));
    });
  };
  // Positions being watched: a line under their chain on the Yield page.
  window.lpLoadLimits = async function () {
    const d = await post("/api/lp/limit/list", {});
    if (!d.ok) return;
    document.querySelectorAll(".lp-limits").forEach(n => n.remove());
    const byChain = {};
    d.limits.forEach(l => { (byChain[l.chain] = byChain[l.chain] || []).push(l); });
    Object.keys(byChain).forEach(chain => {
      const bodyEl = document.querySelector("#ychain-" + chain + " .yl-body");
      if (!bodyEl) return;
      const box = document.createElement("div");
      box.className = "lp-pools lp-limits";
      box.innerHTML = '<div class="lp-pools-h">Closing when filled</div>' + byChain[chain].map(l => '<div class="lp-pool"><span>Position #' + esc(l.token_id) + ' <span class="lp-sub">Uniswap ' + esc(l.version) + (l.pending ? " · closing now" : "") + '</span></span><button type="button" class="lp-manage-btn" data-tid="' + esc(l.token_id) + '" data-ver="' + esc(l.version) + '">Manage</button></div>').join("");
      bodyEl.appendChild(box);
      box.querySelectorAll("[data-tid]").forEach(b => b.addEventListener("click", () => window.lpManage({ chain: chain, version: b.dataset.ver, tokenId: b.dataset.tid })));
    });
  };
  setTimeout(() => window.lpLoadLimits(), 0);

  // Add a pool: a tab per chain with pools to choose from (lp/suggested.mjs), and a field for any other pool.
  window.lpAddPool = async function (startChain) {
    let chains = null, tab = startChain || "base", busy = false, changed = null, message = "", bad = false, typed = "";
    const stats = {};                                   // chain → figures by pool address, or "failed"; read when its tab is first shown
    const money = n => (n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(0) + "K" : n.toFixed(0));
    const figures = (chain, p) => {
      const all = stats[chain];
      if (all === undefined) return '<span class="lp-sub">…</span>';
      const f = all !== "failed" && all[p.address.toLowerCase()];
      if (!f) return "";
      const pc = v => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)), venue = (chains.find(x => x.key === chain) || {}).venue;
      const apr = f.apr_low != null && f.apr_high != null ? '<strong style="color:#4ade80">' + pc(f.apr_low) + "–" + pc(f.apr_high) + "%</strong> APR"
        : f.apr_pct == null ? (p.hook ? "APR not known" : "") : '<strong style="color:#4ade80">' + pc(f.apr_pct) + "%</strong> APR";
      const tip = (venue === "osmosis" ? "Swap-fee APR as Osmosis shows it for a concentrated pool: a range. A position over the whole range earns about the low figure, a narrow one round the price about the high one."
        : venue === "raydium" ? "Fee APR as Raydium shows it: the last 24 hours of fees × 365 ÷ value locked."
        : "APR the way Uniswap shows it: the last 24 hours of fees × 365 ÷ value locked.")
        + (f.apr_pct == null && p.hook ? " Not worked out for this pool: its hook sets the fee swap by swap, so there is no fee to multiply by." : "")
        + (f.fee_is_now ? " This pool's hook sets the fee; worked out at the fee it charges now (" + (f.fee / 10000) + "%)." : "")
        + (venue === "osmosis" ? " A position out of range earns nothing." : " One day stretched over a year, averaged over every position. A position out of range earns nothing.")
        + (f.volume24_usd != null ? " Volume, 24 hours: $" + money(f.volume24_usd) + "." : "");
      return '<span class="lp-sub" title="' + esc(tip) + '" style="white-space:nowrap;cursor:help">' + apr + (f.tvl_usd != null ? (apr ? " · " : "") + "$" + money(f.tvl_usd) + " locked" : "") + "</span>";
    };
    const loadStats = async chain => {
      if (stats[chain] !== undefined) return;
      const d = await fetch("/api/lp/pools/stats?chain=" + encodeURIComponent(chain)).then(r => r.json()).catch(() => ({ ok: false }));
      stats[chain] = d.ok ? d.stats : "failed";
      if (shade && tab === chain && !busy) { const el = document.activeElement, at = el && el.id === "lpPoolAddr" ? el.selectionStart : null; show(); if (at != null) { const i = shade.querySelector("#lpPoolAddr"); i.focus(); try { i.setSelectionRange(at, at); } catch (e) {} } }
    };
    const finish = () => { close(); if (changed) window.lpLoadPools(changed); };
    const show = () => {
      const c = chains && (chains.find(x => x.key === tab) || chains[0]);
      const rows = !chains ? '<p class="vd-status">Reading the list…</p>'
        : c.pools.length ? c.pools.map((p, i) => '<div class="lp-pool"><div><strong>' + esc(p.pair) + '</strong> <span class="lp-sub">' + esc(p.fee_text) + " · " + esc(p.version) + (p.hook ? " · hook " + short(p.hook) : "") + " · " + (c.venue === "osmosis" ? "pool " + esc(p.address) : short(p.address)) + '</span></div><div style="display:flex;align-items:center;gap:0.7rem">' + figures(c.key, p)
            + (c.venue === "raydium" ? '<button type="button" class="lp-manage-btn" data-ray="' + i + '">Open position</button>'
              : c.venue === "osmosis" ? '<a class="lp-sub" href="' + esc(p.link) + '" target="_blank" rel="noopener noreferrer" style="color:inherit;white-space:nowrap">Osmosis ↗</a><button type="button" class="lp-manage-btn" data-osmo="' + i + '">Open position</button>'
              : p.added ? '<span class="lp-sub vd-good">On your list</span>' : '<button type="button" class="lp-manage-btn" data-add="' + i + '"' + (busy ? " disabled" : "") + ">Add</button>") + "</div></div>").join("")
        : '<p class="lp-sub">No pools are offered on ' + esc(c.name) + " yet. Paste one below.</p>";
      const box = draw("<h3>Add a pool</h3>"
        + (chains ? '<div class="lp-tabs">' + chains.map(x => '<button type="button" class="lp-tab' + (x.key === c.key ? " on" : "") + '" data-chain="' + esc(x.key) + '">' + esc(x.name) + "</button>").join("") + "</div>" : "")
        + rows
        + (!chains || c.venue === "uniswap" ? "" : c.venue === "raydium"
          ? '<p style="margin:1rem 0 0.35rem">Another Raydium concentrated pool</p><div class="lp-row"><input type="text" id="lpRayAddr" placeholder="Pool ID, from the pool\'s page on raydium.io" style="flex:1;min-width:0" autocomplete="off" spellcheck="false"><button type="button" class="lp-manage-btn" id="lpRayGo">Open position</button></div>'
            + '<p class="lp-sub">Choosing a pool here opens the Raydium dialog on it: pick the wallet, the range and the amounts there. Nothing is signed until you confirm in that dialog. Being offered here is not advice. APR is the last 24 hours of fees stretched over a year, as Raydium shows it.</p>'
          : '<p style="margin:1rem 0 0.35rem">Another Osmosis concentrated pool</p><div class="lp-row"><input type="text" id="lpOsmoAddr" inputmode="numeric" placeholder="Pool number, from the pool\'s page on app.osmosis.zone" style="flex:1;min-width:0" autocomplete="off"><button type="button" class="lp-manage-btn" id="lpOsmoGo">Open position</button></div>'
            + '<p class="lp-sub">Choosing a pool here opens the Osmosis dialog on it: pick the wallet, the range and the amount there. Nothing is signed until you confirm in that dialog. Being offered here is not advice. APR is Osmosis\' own swap-fee range: the low figure for a position over the whole range, the high one for a narrow one round the price.</p>')
        + (chains && c.venue === "uniswap" ? '<p style="margin:1rem 0 0.35rem">Another pool on ' + esc(c.name) + '</p><div class="lp-row"><input type="text" id="lpPoolAddr" placeholder="' + (c.v4 ? "V3 pool address, or V4 pool ID (0x and 64 characters)" : "V3 pool address") + '" style="flex:1;min-width:0" autocomplete="off" spellcheck="false"><button type="button" class="lp-manage-btn" id="lpPoolGo"' + (busy ? " disabled" : "") + ">Add</button></div>" : "")
        + '<p class="' + (bad ? "vd-bad" : "vd-good") + '" id="lpPoolMsg" style="min-height:1.2em;margin:0.5rem 0 0">' + esc(message) + "</p>"
        + (chains && c.venue !== "uniswap" ? "" : '<p class="lp-sub">Every pool is checked against Uniswap\'s own contracts on its chain before it is listed. Adding one only lists it: nothing is signed. Being offered here is not advice; look at the pool before you put money in it. APR is the last 24 hours of fees stretched over a year, as Uniswap shows it (hover a figure for more).</p>')
        + '<div class="modal-actions"><button type="button" class="modal-cancel" id="lpPoolDone">' + (changed ? "Done" : "Close") + "</button></div>");
      box.querySelector("#lpPoolDone").addEventListener("click", finish);
      box.querySelectorAll("[data-chain]").forEach(b => b.addEventListener("click", () => { if (busy) return; tab = b.dataset.chain; message = ""; typed = ""; show(); }));
      box.querySelectorAll("[data-add]").forEach(b => b.addEventListener("click", () => add(c.pools[Number(b.dataset.add)].address, c.key)));
      // A Raydium pool is not listed: it goes straight to the Raydium dialog (raydium-page.mjs), which reads the pool itself
      const ray = id => { if (!id) return; if (typeof window.raydiumOpen !== "function") { message = "The Raydium dialog is not on this page."; bad = true; return show(); } finish(); window.raydiumOpen(id); };
      box.querySelectorAll("[data-ray]").forEach(b => b.addEventListener("click", () => ray(c.pools[Number(b.dataset.ray)].address)));
      const osmo = id => { if (!id) return; if (typeof window.osmosisOpen !== "function") { message = "The Osmosis dialog is not on this page."; bad = true; return show(); } finish(); window.osmosisOpen(id); };
      box.querySelectorAll("[data-osmo]").forEach(b => b.addEventListener("click", () => osmo(c.pools[Number(b.dataset.osmo)].address)));
      const osmoIn = box.querySelector("#lpOsmoAddr");
      if (osmoIn) { box.querySelector("#lpOsmoGo").addEventListener("click", () => osmo(osmoIn.value.trim())); osmoIn.addEventListener("keydown", e => { if (e.key === "Enter") osmo(osmoIn.value.trim()); }); }
      const rayIn = box.querySelector("#lpRayAddr");
      if (rayIn) { box.querySelector("#lpRayGo").addEventListener("click", () => ray(rayIn.value.trim())); rayIn.addEventListener("keydown", e => { if (e.key === "Enter") ray(rayIn.value.trim()); }); }
      if (c) loadStats(c.key);
      const input = box.querySelector("#lpPoolAddr"), go = box.querySelector("#lpPoolGo");
      if (input) {
        input.value = typed;
        input.addEventListener("input", () => { typed = input.value; });
        input.addEventListener("keydown", e => { if (e.key === "Enter") add(input.value.trim(), c.key); });
        go.addEventListener("click", () => add(input.value.trim(), c.key));
      }
    };
    const load = async () => {
      const d = await fetch("/api/lp/pools").then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
      if (!shade) return;
      if (!d.ok) { chains = []; message = d.error || "The list could not be read"; bad = true; return draw("<h3>Add a pool</h3><p class=\"vd-bad\">" + esc(message) + '</p><div class="modal-actions">' + closeBtn("Close") + "</div>"); }
      chains = d.suggested;
      if (!chains.some(x => x.key === tab)) tab = chains[0].key;
      show();
    };
    async function add(address, chain) {
      if (busy) return;
      if (!address) { message = "Paste a pool first."; bad = true; return show(); }
      busy = true; message = "Looking it up on " + chains.find(x => x.key === chain).name + "…"; bad = false; show();
      const d = await post("/api/lp/pools/add", { address, chain });
      busy = false;
      if (!shade) return;
      if (!d.ok) { message = d.error || "Could not add it"; bad = true; return show(); }
      changed = d.pool.chain; typed = ""; message = d.pool.pair + " (" + d.pool.fee_pct + "%) is on your list."; bad = false;
      await load();
    }
    show();
    load();
  };
  setTimeout(() => window.lpLoadPools(), 0);

  window.lpManage = function (ref, startWith, preset) {
    const forPool = !!ref.pool, ACTS = forPool ? { open: OPEN } : ACTIONS;
    let action = ACTS[startWith] ? startWith : Object.keys(ACTS)[0], opts = Object.assign({}, ACTS[action].defaults, preset || {}), seq = 0, pos = null, changed = false;
    const target = forPool ? { chain: ref.chain, pool: ref.pool, wallet: ref.wallet } : { chain: ref.chain, version: ref.version, tokenId: ref.tokenId };
    const body = (a, o, extra) => Object.assign({ action: a, options: o }, forPool ? { chain: ref.chain, pool: ref.pool, wallet: ref.wallet } : target, extra || {});
    // What the owner chose, as the server takes it. (A follow-up step's options come from the server and go back untouched.)
    const symbols = () => (pos && pos.symbols) || ref.symbols || ["token 0", "token 1"];
    const rangeOf = o => (o.custom ? { custom: true, closeWhenFilled: forPool && !!o.fill, priceLower: o.priceLower, priceUpper: o.priceUpper, inverted: isInverted(o, symbols()) } : {});
    const shape = o => (forPool ? { ...rangeOf(o), widthPct: o.widthPct, slippagePct: o.slippagePct, swap: ref.version === "v4" ? false : !!o.swap, amounts: { amount0: o.amount0, amount1: o.amount1 } } : Object.assign({}, o, rangeOf(o)));
    const tabs = () => (forPool ? "" : '<div class="lp-tabs">' + Object.keys(ACTIONS).map(k => '<button type="button" class="lp-tab' + (k === action ? " on" : "") + '" data-tab="' + k + '">' + ACTIONS[k].tab + "</button>").join("") + "</div>");
    const end = html => { draw(html + '<div class="modal-actions">' + closeBtn("Done") + "</div>"); if (changed) shade.querySelector("[data-lp-close]").addEventListener("click", () => location.reload()); };
    const previewHtml = v => "<dl>" + v.lines.map(l => "<dt>" + esc(l[0]) + "</dt><dd>" + esc(l[1]) + "</dd>").join("")
      + (v.network_fee ? "<dt>Network fee</dt><dd>" + esc(v.network_fee) + "</dd>" : "")
      + "<dt>Signed by</dt><dd>" + esc(v.signer.name || "") + (v.signer.kind === "key" ? " (key held by this app)" : v.signer.kind === "vault" ? " (vault, with " + esc((v.signer.share && v.signer.share.other) || "its other device") + ")" : "") + "</dd></dl>"
      + (v.transactions > 1 || v.more ? '<p class="lp-sub">' + (v.signer.kind === "vault" ? "Several transactions, each approved on the other device: " : "Several transactions, one after the other: ") + v.steps.map(esc).join(", then ") + (v.more ? ", then the next step" : "") + ".</p>" : "")
      + (v.note ? '<p class="lp-sub">' + esc(v.note) + "</p>" : "")
      + (v.warnings || []).map(w => '<p class="lp-note">' + esc(w) + "</p>").join("");

    const title = forPool ? "Open a position" : "Manage position";
    async function load() {
      const mine = ++seq, A = ACTS[action];
      draw("<h3>" + title + "</h3>" + tabs() + A.controls(opts, pos, ref) + '<p class="vd-status">Reading the chain…</p><div class="modal-actions">' + closeBtn() + "</div>");
      wire();
      const d = await post("/api/lp/preview", body(action, shape(opts)));
      if (mine !== seq || !shade) return;
      if (!d.ok) { draw("<h3>" + title + "</h3>" + tabs() + A.controls(opts, pos, ref) + '<p class="vd-bad">' + esc(d.error || "Could not read the position") + '</p><div class="modal-actions">' + closeBtn("Close") + "</div>"); wire(); return; }
      const v = d.preview, s = v.signer;
      pos = v.position;
      const box = draw("<h3>" + title + "</h3>" + tabs() + header(pos) + A.controls(opts, pos, ref) + previewHtml(v)
        + (s.kind ? "" : '<p class="vd-warn">' + esc(s.reason) + "</p>")
        + (forPool ? "" : '<div id="lpLimit" style="border-top:1px solid rgba(255,255,255,0.08);margin-top:0.8rem;padding-top:0.7rem"></div>')
        + '<div class="modal-actions">' + closeBtn() + (s.kind ? '<button type="button" class="modal-confirm-green" id="lpGo">' + esc(s.kind === "vault" ? "Continue with the vault" : v.button) + "</button>" : "") + "</div>");
      wire();
      // The amount worked out for the empty box: shown in it, but not kept, so it follows the other box
      for (const k in v.fill || {}) { const i = box.querySelector("[data-input=" + k + "]"); if (i && !i.value) { i.value = v.fill[k]; i.style.color = "#A8F1F7"; i.title = "Worked out to fit the range"; } }
      limitBox(mine);
      const go = box.querySelector("#lpGo");
      if (go) go.addEventListener("click", () => (s.kind === "vault" ? viaVault(v, action, Object.assign({}, shape(opts), { seen_tick: pos.tick }), []) : viaKey(v, go)));
    }
    // "Close when filled" for a position that exists (lp/autoclose.mjs).
    async function limitBox(mine, message) {
      if (forPool) return;
      const d = await post("/api/lp/limit/status", target);
      const el = shade && shade.querySelector("#lpLimit");
      if (mine !== seq || !el || !d.ok) return;
      const l = d.limit;
      if (!l.armed && !l.has_liquidity) { el.innerHTML = ""; return; }
      el.innerHTML = "<strong>Close when filled</strong> "
        + (l.armed ? '<span class="vd-good">on</span><div class="lp-row" style="margin-top:0.4rem"><span class="lp-sub">' + esc(l.text) + (l.pending ? " · closing now" : "") + '</span><button type="button" class="lp-opt" data-limit-off>Switch off</button></div>'
          : '<span class="lp-sub">off</span><div class="lp-row" style="margin-top:0.4rem">' + l.choices.map(c => '<button type="button" class="lp-opt" data-limit-on="' + c.direction + '">Switch on: ' + esc(c.text.split(": ").pop()) + "</button>").join("") + "</div>")
        + (l.note ? '<p class="lp-note">' + esc(l.note) + "</p>" : "")
        + '<p class="lp-sub">Closed once the price has passed all the way through the range, while this app is running. Part way through, it stays open and earns.</p>'
        + (message ? '<p class="vd-bad">' + esc(message) + "</p>" : "");
      const set = async (path, extra) => { const r = await post(path, Object.assign({}, target, extra)); limitBox(mine, r.ok ? "" : r.error); window.lpLoadLimits(); };
      el.querySelectorAll("[data-limit-on]").forEach(b => b.addEventListener("click", () => set("/api/lp/limit/arm", { direction: b.dataset.limitOn, confirm: "CONFIRM" })));
      el.querySelectorAll("[data-limit-off]").forEach(b => b.addEventListener("click", () => set("/api/lp/limit/disarm", {})));
    }

    function wire() {
      shade.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => { action = b.dataset.tab; opts = Object.assign({}, ACTS[action].defaults); load(); }));
      shade.querySelectorAll("[data-set]").forEach(b => b.addEventListener("click", () => {
        opts[b.dataset.set] = Number(b.dataset.value);
        if (b.dataset.set === "token" && opts.amount === "max") { const i = shade.querySelector("[data-input=amount]"); opts.amount = (i && i.value.trim()) || ""; }
        load();
      }));
      shade.querySelectorAll("[data-custom]").forEach(b => b.addEventListener("click", () => {
        opts.custom = Number(b.dataset.custom);
        if (forPool) opts.swap = 0;
        load();
      }));
      // A price typed in one unit means something else in the other, so changing the unit empties both.
      shade.querySelectorAll("[data-flip]").forEach(b => b.addEventListener("click", () => { opts.inverted = Number(b.dataset.flip); opts.priceLower = opts.priceUpper = ""; load(); }));
      // Kept as typed; read again from the chain only once both are in, so the second field keeps the cursor.
      shade.querySelectorAll("[data-price]").forEach(i => {
        i.addEventListener("input", () => { opts[i.dataset.price] = i.value.trim(); });
        const go = () => { if (opts.priceLower && opts.priceUpper) load(); };
        i.addEventListener("change", go);
        i.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
      });
      shade.querySelectorAll("[data-max]").forEach(b => b.addEventListener("click", () => { opts.amount = "max"; load(); }));
      shade.querySelectorAll("[data-maxfor]").forEach(b => b.addEventListener("click", () => { opts[b.dataset.maxfor] = opts[b.dataset.maxfor] === "max" ? "" : "max"; load(); }));
      shade.querySelectorAll("[data-pick]").forEach(b => b.addEventListener("click", () => { ref.wallet = b.dataset.pick; load(); }));
      shade.querySelectorAll("[data-input]").forEach(i => {
        const take = () => { const val = i.value.trim(); if ((val || i.dataset.blank) && val !== opts[i.dataset.input]) { opts[i.dataset.input] = val; load(); } };
        i.addEventListener("change", take);
        i.addEventListener("keydown", e => { if (e.key === "Enter") take(); });
      });
    }

    async function viaKey(v, go) {
      go.disabled = true; go.textContent = "Sending…";
      shade.querySelectorAll("[data-lp-close],.lp-opt,.lp-tab,input").forEach(b => { b.disabled = true; });
      const d = await post("/api/lp/run", body(action, Object.assign({}, shape(opts), { seen_tick: v.position.tick }), { confirm: "CONFIRM" }));
      if (!shade) return;
      if (!d.ok) return end('<h3>It did not happen</h3><p class="vd-bad">' + esc(d.error || "Unknown error") + "</p><p>Nothing was sent.</p>");
      const r = d.result;
      changed = r.stages.length > 0;
      end(r.done ? '<h3 class="vd-good">Done</h3>' + stagesHtml(r.stages) + "<p>It is in the trade history.</p>"
        : '<h3 class="vd-warn">It stopped part way</h3>' + (r.stages.length ? "<p>Done so far:</p>" + stagesHtml(r.stages) : "")
          + '<p class="vd-bad">' + esc(r.error || r.note || "") + "</p>" + (r.error && r.stages.length ? "<p>What came out of the position is in the wallet. Open the position again to carry on from here.</p>" : ""));
    }

    // One transaction at a time. `done` lists what has already landed in this run.
    function viaVault(v, a, o, done) {
      let next = null;
      close();
      window.vaultSign({
        title: (done.length ? "Step " + (done.length + 1) + ": " : "") + v.first.label,
        intro: (done.length ? "<p>Done so far:</p>" + stagesHtml(done) : header(v.position)) + "<p>" + esc(v.summary) + ".</p>" + previewHtml(v),
        expect: "It should show a <strong>contract call on " + esc(v.position.chain_name) + " to " + short(v.first.to) + "</strong>, sending <strong>" + esc(v.first.value_eth) + " ETH</strong>. If it shows another address or another amount, do not approve.",
        share: v.signer.share,
        keepOpen: v.transactions > 1 || !!v.more,
        doneLabel: () => (next ? "Next step" : "Done"),
        start: (password, remember) => post("/api/lp/start", body(a, o, { password, remember: !!remember })),
        result: j => {
          const r = j.result;
          next = r.next || null;
          if (r.stage) { done = done.concat([r.stage]); changed = true; }
          if (r.done) return '<h3 class="vd-good">Done</h3>' + stagesHtml(done) + "<p>It is in the trade history.</p>";
          if (next) return '<h3 class="vd-good">Step ' + done.length + " is on chain</h3>" + stagesHtml(done) + "<p><strong>Not finished yet.</strong> There is more to sign: press Next step.</p>";
          return '<h3 class="vd-warn">' + (r.failed ? "It failed on chain" : "Signed, not yet seen on chain") + "</h3>" + (done.length ? "<p>Done so far:</p>" + stagesHtml(done) : "") + "<p>" + esc(r.note) + "</p>";
        },
        onDone: async () => {
          if (!next) { if (changed) location.reload(); return; }
          draw('<h3>Next step</h3><p class="vd-status">Reading the chain…</p>');
          const d = await post("/api/lp/preview", body(next.action, next.options));
          if (!d.ok) return end('<h3 class="vd-warn">The next step cannot go ahead</h3><p>Done so far:</p>' + stagesHtml(done) + '<p class="vd-bad">' + esc(d.error) + "</p><p>What came out of the position is in the wallet.</p>");
          viaVault(d.preview, next.action, next.options, done);
        },
      });
    }
    load();
  };
}
