/**
 * The Portfolio's "All" tab: where the money is (one ring, split by venue or by
 * asset) and what the whole was worth over time.
 *
 * The ring is drawn here, on the server. The value chart is drawn in the page
 * so the period can be changed and a point read off under the pointer; its
 * script is a real function turned to text (`.toString()`), never a string
 * typed inside a template, so a stray apostrophe cannot break the page.
 */

// Eight colours told apart on the dark card, also with red-green colour
// blindness (checked against the card surface #151517). A ninth venue never
// gets a made-up colour: the smallest are folded into "Other".
// Shades of the brand turquoise, light and dark by turns so neighbours differ; names and figures are in the legend
export const VENUE_COLOURS = ["#a8f1f7", "#1f9fb0", "#d9fbfd", "#38c0cf", "#17808f", "#6fdbe6", "#4d8f99", "#9cc9cf"];
const OTHER_COLOUR = "#6f6f76";
const MAX_PARTS = VENUE_COLOURS.length;

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const usd = v => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const share = f => (f >= 0.1 ? (f * 100).toFixed(0) : f >= 0.001 ? (f * 100).toFixed(1) : "<0.1") + "%";

/**
 * `venues`: [{ name, usd }] in a steady order (exchanges, then wallets in the
 * owner's order). Returns the parts of the ring, largest first, each with its
 * colour and share. A venue keeps its colour whatever its size on the day.
 */
export function venueParts(venues) {
  let list = venues
    .map(v => ({ name: String(v.name), usd: Number(v.usd) }))
    .filter(v => Number.isFinite(v.usd) && v.usd >= 0.01);
  const total = list.reduce((s, v) => s + v.usd, 0);
  let other = null;
  if (list.length > MAX_PARTS) {
    const keep = new Set([...list].sort((a, b) => b.usd - a.usd).slice(0, MAX_PARTS - 1));
    const rest = list.filter(v => !keep.has(v));
    other = { name: `Other (${rest.length})`, usd: rest.reduce((s, v) => s + v.usd, 0), colour: OTHER_COLOUR, holds: rest.map(v => v.name) };
    list = list.filter(v => keep.has(v));
  }
  const parts = list.map((v, i) => ({ ...v, colour: VENUE_COLOURS[i] })).sort((a, b) => b.usd - a.usd);
  if (other) parts.push(other);
  for (const p of parts) p.share = total > 0 ? p.usd / total : 0;
  return { parts, total };
}

// One asset however it is held: wrapped ether is ether, wrapped bitcoin is bitcoin, and
// "staked", "rewards" and exchange suffixes (ETH.B, ETH2) do not make another asset.
const SAME_ASSET = { WETH: "ETH", ETH2: "ETH", XETH: "ETH", WBTC: "BTC", CBBTC: "BTC", XBT: "BTC", XXBT: "BTC", ZUSD: "USD" };

export function assetName(symbol) {
  const plain = String(symbol ?? "").trim().replace(/ (rewards|unbonding)$/i, "").replace(/\.[BSMFP]$/i, "");
  const upper = plain.toUpperCase();
  return SAME_ASSET[upper] ?? (upper || "?");
}

/**
 * `rows`: [{ symbol, usd, venue }] → [{ name, usd, holds }] largest first, one per asset.
 * `holds` names the venues it sits at.
 */
export function assetTotals(rows) {
  const by = new Map();
  for (const r of rows) {
    const usdValue = Number(r.usd);
    if (!Number.isFinite(usdValue) || usdValue <= 0) continue;
    const name = assetName(r.symbol);
    const a = by.get(name) ?? { name, usd: 0, holds: new Set() };
    a.usd += usdValue;
    if (r.venue) a.holds.add(r.venue);
    by.set(name, a);
  }
  return [...by.values()].map(a => ({ ...a, holds: [...a.holds] })).sort((a, b) => b.usd - a.usd);
}

/**
 * What a wallet's portfolio holds, asset by asset, adding up to what its venue counts. A pool
 * position or a staked balance is split into its parts; anything the parts do not cover stays
 * under the holding's own name.
 */
export function walletAssetRows(portfolio, venue) {
  const rows = [];
  for (const chain of portfolio?.chains ?? []) {
    for (const h of chain.holdings ?? []) {
      if (!(h.usdValue > 0)) continue;
      let rest = h.usdValue;
      for (const p of h.parts ?? []) {
        if (!(p.usdValue > 0)) continue;
        rows.push({ symbol: p.symbol, usd: p.usdValue, venue });
        rest -= p.usdValue;
      }
      if (rest >= 0.01) rows.push({ symbol: h.symbol, usd: rest, venue });
    }
  }
  return rows;
}

// One part of the ring, from angle a0 to a1 (radians, 0 = twelve o'clock, clockwise)
function arc(cx, cy, rOut, rIn, a0, a1) {
  const pt = (r, a) => `${(cx + r * Math.sin(a)).toFixed(2)} ${(cy - r * Math.cos(a)).toFixed(2)}`;
  const big = a1 - a0 > Math.PI ? 1 : 0;
  return `M${pt(rOut, a0)} A${rOut} ${rOut} 0 ${big} 1 ${pt(rOut, a1)} L${pt(rIn, a1)} A${rIn} ${rIn} 0 ${big} 0 ${pt(rIn, a0)} Z`;
}

/** One ring and its list. `list`: [{ name, usd, holds? }]. → HTML, or "" with nothing to show. */
function ring(list, label) {
  const { parts, total } = venueParts(list);
  if (!parts.length) return "";
  // venueParts keeps only names and values; what a part is made of is looked up again for its row.
  const holds = new Map(list.map(v => [String(v.name), v.holds]));

  const cx = 100, cy = 100, rOut = 92, rIn = 64;
  const gap = parts.length > 1 ? 2 / ((rOut + rIn) / 2) : 0;       // 2px of card between parts
  let at = 0;
  const paths = parts.map((p, i) => {
    const sweep = p.share * Math.PI * 2;
    const a0 = at + gap / 2, a1 = at + sweep - gap / 2;
    at += sweep;
    const d = parts.length === 1
      ? arc(cx, cy, rOut, rIn, 0, Math.PI * 2 - 0.0001)
      : arc(cx, cy, rOut, rIn, a0, Math.max(a1, a0 + 0.004));     // a sliver stays visible
    return `<path class="po-part" data-i="${i}" d="${d}" fill="${p.colour}"><title>${esc(p.name)}: ${usd(p.usd)} (${share(p.share)})</title></path>`;
  }).join("");

  const rows = parts.map((p, i) => {
    const tip = p.holds ?? holds.get(p.name);
    return `<tr class="po-leg" data-i="${i}"${tip?.length ? ` title="${esc(tip.join(", "))}"` : ""}>
      <td><span class="po-sw" style="background:${p.colour}"></span>${esc(p.name)}</td>
      <td class="r">${usd(p.usd)}</td>
      <td class="r po-dim">${share(p.share)}</td>
    </tr>`;
  }).join("");

  return `<div class="po-ring">
      <svg viewBox="0 0 200 200" role="img" aria-label="${esc(label)}">
        ${paths}
        <text x="100" y="94" text-anchor="middle" class="po-mid-l">Total</text>
        <text x="100" y="114" text-anchor="middle" class="po-mid-v">${esc("$" + Math.round(total).toLocaleString("en-US"))}</text>
      </svg>
      <table class="po-legend"><tbody>${rows}</tbody></table>
    </div>`;
}

/** The ring card. With `assets` it has two tabs, By venue and By asset. */
export function renderVenueRing(venues, { failed = [], assets = null } = {}) {
  const warn = failed.length
    ? `<p class="po-warn">Could not be read just now, so missing here: ${esc(failed.join(", "))}.</p>` : "";
  const byVenue = ring(venues, "Share of the total held at each venue");
  if (!byVenue) return `<div class="card po-card"><h2>By venue</h2><p class="po-empty">Nothing to show yet. Balances appear here once an exchange or a wallet has been read.</p>${warn}</div>`;
  const byAsset = assets ? ring(assets, "Share of the total held in each asset") : "";
  const head = byAsset
    ? `<div class="po-tabs" role="tablist">
      <button type="button" role="tab" class="on" aria-selected="true" data-tab="venue">By venue</button>
      <button type="button" role="tab" aria-selected="false" data-tab="asset">By asset</button>
    </div>` : `<h2>By venue</h2>`;

  return `<div class="card po-card" id="poRing">
    ${head}
    <div data-pane="venue">${byVenue}</div>
    ${byAsset ? `<div data-pane="asset" hidden>${byAsset}</div>` : ""}
    ${warn}
  </div>
  <script>(${ringScript.toString()})();</script>`;
}

// The tabs, and pointing at a part of a ring or a row of its list picks out the other.
function ringScript() {
  const box = document.getElementById("poRing");
  if (!box) return;
  const panes = box.querySelectorAll("[data-pane]");
  panes.forEach(pane => {
    const all = pane.querySelectorAll("[data-i]");
    const pick = i => all.forEach(el => el.classList.toggle("po-off", i !== null && el.dataset.i !== i));
    all.forEach(el => {
      el.addEventListener("mouseenter", () => pick(el.dataset.i));
      el.addEventListener("mouseleave", () => pick(null));
    });
  });
  const tabs = box.querySelectorAll("[data-tab]");
  const show = name => {
    tabs.forEach(t => { const on = t.dataset.tab === name; t.classList.toggle("on", on); t.setAttribute("aria-selected", String(on)); });
    panes.forEach(p => { p.hidden = p.dataset.pane !== name; });
  };
  tabs.forEach(t => t.addEventListener("click", () => { show(t.dataset.tab); try { localStorage.setItem("poRingTab", t.dataset.tab); } catch (e) {} }));
  try { if (tabs.length && localStorage.getItem("poRingTab") === "asset") show("asset"); } catch (e) {}
}

/**
 * `points`: [{ t: ms, v: usd }] oldest first. Drawn in the page.
 */
const EXCHANGES = { cb: "Coinbase", kr: "Kraken", cdc: "Crypto.com", schwab: "Schwab" };
const NOT_WALLETS = new Set(["Hyperliquid", ...Object.values(EXCHANGES)]);

/**
 * One tab's value over time, out of the portfolio's saved points: [{ t, v }]. `tab`: an exchange key,
 * "wal" (every venue that is not an exchange) or "uni" (the pools). An exchange's line starts at the
 * first point that has it; after that, a point without it held nothing.
 */
export function tabSeries(history, tab) {
  if (tab === "uni") return history.filter(p => p.pools != null).map(p => ({ t: p.t, v: p.pools }));
  const mine = name => (tab === "wal" ? !NOT_WALLETS.has(name) : name === EXCHANGES[tab]);
  const all = history.map(p => ({ t: p.t, has: p.venues.some(v => mine(v.name)), v: p.venues.filter(v => mine(v.name)).reduce((s, v) => s + v.usd, 0) }));
  const first = all.findIndex(p => p.has);
  return first < 0 ? [] : all.slice(first).map(({ t, v }) => ({ t, v }));
}

/** The chart card for each of those tabs: { cb: html, … }. */
export function tabCharts(history) {
  const titles = { cb: "Coinbase value", kr: "Kraken value", cdc: "Crypto.com value", schwab: "Schwab value", wal: "Wallets value", uni: "Liquidity pools value" };
  return Object.fromEntries(Object.entries(titles).map(([tab, title]) => [tab, `<div style="margin-bottom:1.5rem">${renderValueHistory(tabSeries(history, tab), {
    id: `tab-${tab}`, title, label: `${title} over time`,
    note: tab === "wal" ? "All listed wallets together. Adding or removing a wallet shows as a jump." : "One point is saved each hour while the app is open, and only when every venue could be read.",
  })}</div>`]));
}

export function renderValueHistory(points, { skipped = "", id = "po", title = "Portfolio value", note = "One point is saved each hour while the app is open, and only when every venue could be read.", label = "Total portfolio value over time" } = {}) {
  const data = JSON.stringify(points.map(p => [p.t, Math.round(p.v * 100) / 100])).replace(/</g, "\\u003c");
  return `<div class="card po-card" id="${esc(id)}Hist">
    <div class="po-head">
      <h2>${esc(title)}</h2>
      <div class="po-ranges" data-po="ranges"></div>
    </div>
    <div class="po-now"><span class="po-now-v" data-po="now"></span><span class="po-delta" data-po="delta"></span></div>
    <div class="po-plot" data-po="plot"></div>
    <p class="po-foot">${esc(note)}${skipped ? ` <span class="po-warn-in">${esc(skipped)}</span>` : ""}</p>
  </div>
  <script>(${historyScript.toString()})(${data}, ${JSON.stringify(id + "Hist")}, ${JSON.stringify(label)});</script>`;
}

function historyScript(raw, cardId, label) {
  const card = document.getElementById(cardId);
  if (!card) return;
  const part = name => card.querySelector("[data-po=" + name + "]");
  const plot = part("plot"), ranges = part("ranges"), nowEl = part("now"), deltaEl = part("delta");
  const all = raw.map(p => ({ t: p[0], v: p[1] }));
  const money = (v, d) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const day = t => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const stamp = t => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const NS = "http://www.w3.org/2000/svg";
  const el = (name, attrs, text) => {
    const n = document.createElementNS(NS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    return n;
  };

  if (all.length < 2) {
    nowEl.textContent = all.length ? money(all[0].v, 2) : "";
    plot.innerHTML = "";
    const p = document.createElement("p");
    p.className = "po-empty";
    p.textContent = all.length
      ? "History starts today. The line appears once a second point has been saved, about an hour from the first."
      : "No history yet. The first point is saved the next time every venue is read.";
    plot.appendChild(p);
    return;
  }

  const DAY = 86400000;
  const span = all[all.length - 1].t - all[0].t;
  const choices = [["1W", 7], ["1M", 30], ["3M", 90], ["1Y", 365], ["All", 0]].filter(c => c[1] === 0 || span > c[1] * DAY * 0.5);
  let chosen = 0;      // everything saved, until a shorter period is picked

  function draw() {
    const last = all[all.length - 1];
    let pts = chosen ? all.filter(p => p.t >= last.t - chosen * DAY) : all;
    if (pts.length < 2) pts = all.slice(-2);
    const first = pts[0];
    const change = last.v - first.v, pct = first.v > 0 ? change / first.v * 100 : 0;
    nowEl.textContent = money(last.v, 2);
    deltaEl.textContent = (change >= 0 ? "▲ +" : "▼ −") + money(Math.abs(change), 2) + " (" + (change >= 0 ? "+" : "−") + Math.abs(pct).toFixed(1) + "%) since " + day(first.t);
    deltaEl.className = "po-delta " + (change >= 0 ? "po-up" : "po-down");

    // Drawn at the card's own width, so the text is the same size in a narrow card and a wide one
    const W = Math.max(plot.clientWidth || 640, 300), H = 230, L = 8, R = 62, T = 12, B = 26, cw = W - L - R, ch = H - T - B;
    let lo = Math.min.apply(null, pts.map(p => p.v)), hi = Math.max.apply(null, pts.map(p => p.v));
    const pad = (hi - lo) * 0.12 || Math.max(hi * 0.01, 1);
    lo -= pad; hi += pad;
    const t0 = first.t, t1 = last.t;
    const x = t => L + (t - t0) / (t1 - t0 || 1) * cw;
    const y = v => T + ch - (v - lo) / (hi - lo) * ch;

    const svg = el("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": label });
    const digits = hi - lo < 20 ? 2 : 0;
    for (let i = 0; i <= 2; i++) {
      const v = lo + (hi - lo) * (i / 2), yy = y(v);
      svg.appendChild(el("line", { x1: L, x2: L + cw, y1: yy, y2: yy, class: "po-gl" }));
      svg.appendChild(el("text", { x: L + cw + 8, y: yy + 4, class: "po-tick" }, money(v, digits)));
    }
    const sameDay = t1 - t0 < DAY * 1.5;
    const xl = t => sameDay ? new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : day(t);
    svg.appendChild(el("text", { x: L, y: H - 6, class: "po-tick" }, xl(t0)));
    svg.appendChild(el("text", { x: L + cw, y: H - 6, class: "po-tick", "text-anchor": "end" }, xl(t1)));

    // Nothing was saved for more than three days: the line stops and starts again,
    // so a stretch with no readings is not drawn as if the value had been followed.
    const runs = [[pts[0]]];
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].t - pts[i - 1].t > 3 * DAY) runs.push([]);
      runs[runs.length - 1].push(pts[i]);
    }
    for (const run of runs) {
      const line = run.map((p, i) => (i ? "L" : "M") + x(p.t).toFixed(1) + " " + y(p.v).toFixed(1)).join(" ");
      if (run.length > 1) {
        svg.appendChild(el("path", { d: line + " L" + x(run[run.length - 1].t).toFixed(1) + " " + (T + ch) + " L" + x(run[0].t).toFixed(1) + " " + (T + ch) + " Z", class: "po-area" }));
        svg.appendChild(el("path", { d: line, class: "po-line" }));
      } else if (run[0] !== last) {
        svg.appendChild(el("circle", { cx: x(run[0].t), cy: y(run[0].v), r: 2.5, class: "po-lone" }));
      }
    }
    svg.appendChild(el("circle", { cx: x(last.t), cy: y(last.v), r: 4, class: "po-dot" }));

    const cross = el("line", { y1: T, y2: T + ch, class: "po-cross", visibility: "hidden" });
    const mark = el("circle", { r: 4.5, class: "po-dot", visibility: "hidden" });
    svg.appendChild(cross); svg.appendChild(mark);

    const tip = document.createElement("div");
    tip.className = "po-tip";
    tip.hidden = true;
    plot.innerHTML = "";
    plot.appendChild(svg);
    plot.appendChild(tip);

    const hide = () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); mark.setAttribute("visibility", "hidden"); };
    svg.addEventListener("mouseleave", hide);
    svg.addEventListener("mousemove", ev => {
      const box = svg.getBoundingClientRect();
      const px = (ev.clientX - box.left) / box.width * W;
      const want = t0 + (px - L) / cw * (t1 - t0);
      let near = pts[0];
      for (const p of pts) if (Math.abs(p.t - want) < Math.abs(near.t - want)) near = p;
      const nx = x(near.t), ny = y(near.v);
      cross.setAttribute("x1", nx); cross.setAttribute("x2", nx); cross.setAttribute("visibility", "visible");
      mark.setAttribute("cx", nx); mark.setAttribute("cy", ny); mark.setAttribute("visibility", "visible");
      tip.textContent = "";
      const a = document.createElement("div"); a.className = "po-tip-v"; a.textContent = money(near.v, 2);
      const b = document.createElement("div"); b.className = "po-tip-t"; b.textContent = stamp(near.t);
      tip.appendChild(a); tip.appendChild(b);
      tip.hidden = false;
      const left = nx / W * box.width;
      tip.style.left = Math.min(Math.max(left, 60), box.width - 60) + "px";
      tip.style.top = Math.max(ny / H * box.height - 54, 0) + "px";
    });
  }

  if (choices.length > 1) {
    for (const c of choices) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = c[0];
      b.addEventListener("click", () => { chosen = c[1]; mark(); draw(); });
      b.dataset.d = c[1];
      ranges.appendChild(b);
    }
  }
  // Redrawn when the card changes width, which includes the moment its tab is first shown
  if (window.ResizeObserver) {
    let was = plot.clientWidth;
    new ResizeObserver(() => { const w = plot.clientWidth; if (w && Math.abs(w - was) > 4) { was = w; draw(); } }).observe(plot);
  }
  function mark() { ranges.querySelectorAll("button").forEach(b => b.classList.toggle("on", Number(b.dataset.d) === chosen)); }
  mark();
  draw();
}

export function renderOverview({ venues, assets = null, failed = [], points }) {
  const skipped = failed.length ? `Not saved this time: ${failed.join(", ")} could not be read.` : "";
  return `<style>${OVERVIEW_CSS}</style>
  <div class="po-grid2">
    ${renderVenueRing(venues, { failed, assets })}
    ${renderValueHistory(points, { skipped })}
  </div>`;
}

export const OVERVIEW_CSS = `
.po-grid2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 1.25rem; align-items: stretch; margin-bottom: 1.5rem; }
@media (max-width: 980px) { .po-grid2 { grid-template-columns: minmax(0, 1fr); } }
.po-card { margin-bottom: 0; display: flex; flex-direction: column; }
.po-card h2 { margin-bottom: 1rem; }
.po-tabs { display: flex; gap: 0.25rem; margin-bottom: 1rem; }
.po-tabs button { font-size: 0.75rem; font-weight: 600; padding: 0.3rem 0.75rem; border-radius: 7px; border: none; cursor: pointer; background: transparent; color: rgba(255,255,255,0.5); }
.po-tabs button:hover { color: #fff; }
.po-tabs button.on { background: rgba(255,255,255,0.1); color: #fff; }
.po-ring { display: flex; align-items: center; gap: 1.5rem; flex-wrap: wrap; }
.po-ring svg { width: 170px; height: 170px; flex: 0 0 auto; }
.po-part { transition: opacity 0.12s; cursor: default; }
.po-part.po-off { opacity: 0.25; }
.po-mid-l { font-size: 10px; fill: #9c9ca3; text-transform: uppercase; letter-spacing: 0.08em; }
.po-mid-v { font-size: 20px; font-weight: 600; fill: #fafafa; letter-spacing: -0.02em; }
.po-legend { flex: 1 1 15rem; min-width: 0; border-collapse: collapse; font-size: 0.8rem; }
.po-legend td { padding: 0.32rem 0.4rem; border: none; color: #e4e4e7; white-space: nowrap; }
.po-legend td:first-child { white-space: normal; overflow-wrap: anywhere; }
.po-legend td.r { text-align: right; font-variant-numeric: tabular-nums; }
.po-legend td.po-dim { color: #9c9ca3; width: 3.2rem; }
.po-leg { transition: opacity 0.12s; }
.po-leg.po-off { opacity: 0.35; }
.po-sw { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 0.55rem; vertical-align: -1px; }
.po-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; }
.po-ranges { display: flex; gap: 0.15rem; }
.po-ranges button { font-size: 0.7rem; font-weight: 600; padding: 0.2rem 0.55rem; border-radius: 6px; border: none; cursor: pointer; background: transparent; color: rgba(255,255,255,0.5); }
.po-ranges button:hover { color: #fff; }
.po-ranges button.on { background: rgba(255,255,255,0.1); color: #fff; }
.po-now { display: flex; align-items: baseline; gap: 0.75rem; flex-wrap: wrap; margin-bottom: 0.6rem; }
.po-now-v { font-size: 1.5rem; font-weight: 600; color: #fafafa; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }
.po-delta { font-size: 0.78rem; font-weight: 600; }
.po-delta.po-up { color: #53c556; }
.po-delta.po-down { color: #f87171; }
.po-plot { position: relative; flex: 1 1 auto; min-height: 9rem; }
.po-plot svg { display: block; width: 100%; height: auto; max-height: 230px; }
.po-gl { stroke: rgba(255,255,255,0.07); stroke-width: 1; }
.po-tick { font-size: 11px; fill: #9c9ca3; font-variant-numeric: tabular-nums; }
.po-line { fill: none; stroke: #38c0cf; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
.po-area { fill: rgba(51,140,237,0.09); }
.po-lone { fill: #38c0cf; }
.po-dot { fill: #38c0cf; stroke: #151517; stroke-width: 2; }
.po-cross { stroke: rgba(255,255,255,0.25); stroke-width: 1; }
.po-tip { position: absolute; transform: translateX(-50%); pointer-events: none; background: #1f1f23; border: 1px solid rgba(255,255,255,0.14); border-radius: 8px; padding: 0.35rem 0.6rem; white-space: nowrap; box-shadow: 0 8px 24px rgba(0,0,0,0.5); }
.po-tip[hidden] { display: none; }
.po-tip-v { font-size: 0.82rem; font-weight: 600; color: #fafafa; font-variant-numeric: tabular-nums; }
.po-tip-t { font-size: 0.68rem; color: #9c9ca3; }
.po-empty { font-size: 0.8rem; color: rgba(255,255,255,0.5); line-height: 1.5; }
.po-foot { font-size: 0.68rem; color: rgba(255,255,255,0.35); margin-top: 0.75rem; line-height: 1.4; }
.po-warn { font-size: 0.74rem; color: #d9fbfd; margin-top: 0.85rem; line-height: 1.4; }
.po-warn-in { color: #d9fbfd; }
`;
