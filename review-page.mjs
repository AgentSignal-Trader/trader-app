/**
 * review-page.mjs — the Review page's HTML (dashboard.mjs wraps it in the shell).
 * Pure: everything it shows is passed in.
 */

const esc = v => String(v ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

const LEVEL = {
  problem: { color: "#f87171", label: "Problem" },
  caution: { color: "#fbbf24", label: "Check" },
  note:    { color: "rgba(255,255,255,0.55)", label: "Note" },
  good:    { color: "#4ade80", label: "OK" },
};
const ENDED = {
  rule: "closed by the app (rule or signal)",
  trail: "take-profit trail",
  manual: "closed from the app",
  exchange: "closed on the exchange (stop order or by hand)",
  liquidated: "liquidated",
  open: "still open",
};
const TRIGGER = { manual: "run by you", weekly: "weekly review", stopouts: "after repeated losing closes" };

const muted = "color:rgba(255,255,255,0.45)";
const signed = (n, unit = "%") => (n == null ? "—" : `${n > 0 ? "+" : ""}${n}${unit}`);
const money = n => (n == null ? "—" : `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`);
const tone = n => (n == null ? "" : n > 0 ? "color:#4ade80" : n < 0 ? "color:#f87171" : muted);

function findingsHtml(findings) {
  if (!findings?.length) return `<div style="${muted};font-size:0.85rem">Nothing stood out.</div>`;
  const order = { problem: 0, caution: 1, note: 2, good: 3 };
  return findings.slice().sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9)).map(f => {
    const l = LEVEL[f.level] ?? LEVEL.note;
    const details = f.details?.length
      ? `<ul style="margin:0.4rem 0 0 1.1rem;padding:0;font-size:0.82rem;color:rgba(255,255,255,0.7);line-height:1.5">${f.details.map(d => `<li>${esc(d)}</li>`).join("")}</ul>`
      : "";
    return `<div style="display:flex;gap:0.8rem;align-items:flex-start;padding:0.65rem 0.9rem;border:1px solid ${f.level === "note" ? "rgba(255,255,255,0.1)" : l.color + "55"};background:${f.level === "note" ? "rgba(255,255,255,0.02)" : l.color + "12"};border-radius:8px;margin-bottom:0.4rem">
      <span style="color:${l.color};font-size:0.68rem;font-weight:600;text-transform:uppercase;letter-spacing:0.08em;min-width:4.2rem;padding-top:0.15rem">${l.label}</span>
      <span style="flex:1;font-size:0.86rem;line-height:1.5;color:rgba(255,255,255,0.88)">${esc(f.message)}${details}</span>
    </div>`;
  }).join("");
}

function positionsHtml(positions) {
  if (!positions?.length) return "";
  const rows = positions.map(p => `<tr>
      <td>${esc(p.opened)}</td>
      <td>${esc(p.closed ?? "—")}</td>
      <td>${esc(p.side)} ${esc(p.size)}</td>
      <td>${p.entry_price != null ? "$" + esc(p.entry_price) : "—"}</td>
      <td>${p.exit_price != null ? "$" + esc(p.exit_price) : "—"}</td>
      <td style="${tone(p.move_pct)}">${signed(p.move_pct)}</td>
      <td style="${tone(p.ended === "open" ? null : p.pnl)}">${p.ended === "open" ? "—" : money(p.pnl)}</td>
      <td>${p.replay?.best_gain_pct != null ? signed(p.replay.best_gain_pct) : "—"}</td>
      <td style="${muted}">${esc(ENDED[p.ended] ?? p.ended)}</td>
    </tr>`).join("");
  return `<div class="card">
    <p class="section-label">Positions, from the exchange's own records (times in UTC)</p>
    <div style="overflow-x:auto"><table>
      <thead><tr><th>Opened</th><th>Closed</th><th>Size</th><th>Entry</th><th>Exit</th><th>Move</th><th>Result</th><th>Best while open</th><th>How it ended</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </div>`;
}

function rulesHtml(facts) {
  if (!facts.rules) return "";
  const cond = c => `<li>${esc(c.text)} — ${c.true_pct == null ? "not measured" : `true ${c.true_pct}% of the time`}${c.lowest != null ? ` <span style="${muted}">(lowest ${esc(c.lowest)}, highest ${esc(c.highest)})</span>` : ""}</li>`;
  const block = (title, text, r, when) => `
    <div style="margin-bottom:0.9rem">
      <div style="font-size:0.85rem"><b>${title}:</b> ${esc(text)}</div>
      ${r ? `<div style="font-size:0.8rem;${muted};margin-top:0.2rem">True on ${r.true_pct ?? 0}% of ${r.candles} ${esc(facts.rule_interval ?? "")} candles ${when}.</div>
             <ul style="margin:0.3rem 0 0 1.1rem;padding:0;font-size:0.8rem;line-height:1.5;color:rgba(255,255,255,0.7)">${r.conditions.map(cond).join("")}</ul>` : ""}
    </div>`;
  return `<div class="card">
    <p class="section-label">The rules, replayed over this period</p>
    ${block("Buy rule", facts.rules.buy, facts.entry_rule, "in the period")}
    ${block("Sell rule", facts.rules.sell, facts.exit_rule, "while a position was open")}
    ${facts.exit_rule_unchecked ? `<div style="font-size:0.8rem;${muted}">The sell rule uses ${esc(facts.exit_rule_unchecked)}, which this app cannot replay. See the longer check below.</div>` : ""}
  </div>`;
}

function uptimeHtml(up) {
  if (!up) return "";
  const gaps = up.gaps?.length
    ? `<ul style="margin:0.4rem 0 0 1.1rem;padding:0;font-size:0.8rem;line-height:1.5;color:rgba(255,255,255,0.7)">${up.gaps.map(g => `<li>${esc(g.from)} to ${esc(g.to)} UTC — ${esc(g.hours)} hours</li>`).join("")}</ul>`
    : "";
  return `<div class="card">
    <p class="section-label">Was the app running?</p>
    <div style="font-size:0.85rem">${up.runs
      ? `It ran <b>${esc(up.ran_pct)}%</b> of its scheduled checks (${esc(up.runs)} of about ${esc(up.expected_runs)}) since ${esc(up.first_run)} UTC.${up.gaps?.length ? " Longest gaps:" : " No gap worth noting."}`
      : "There is no record of this strategy running in this period."}</div>
    ${gaps}
  </div>`;
}

function variationsHtml(site, builderUrl) {
  const v = site?.variations;
  if (!v) return "";
  const head = v.periods.map(p => `<th title="${esc(p.from)} to ${esc(p.to)}">${esc(String(p.from).slice(0, 7))}</th>`).join("");
  const row = (x, current) => `<tr${current ? ' style="background:rgba(255,255,255,0.03)"' : ""}>
      <td style="min-width:14rem">${current ? "<b>Current rules</b>" : x.changes.map(esc).join("<br>")}${x.small_sample ? `<br><span style="${muted}">small sample</span>` : ""}</td>
      <td>${esc(x.trades)}</td><td>${esc(x.win_rate)}%</td>
      <td style="${tone(x.total_trades_pct)}">${signed(x.total_trades_pct)}</td>
      <td style="${muted}">−${esc(x.max_drawdown_pct)}%</td>
      ${(x.period_returns_pct ?? []).map(r => `<td style="${tone(r)}">${signed(r)}</td>`).join("")}
      <td>${x.beat_current_in == null ? "" : `${esc(x.beat_current_in)} of 3`}</td>
    </tr>`;
  return `<div class="card">
    <p class="section-label">The same rules on past prices, ${esc(site.from)} to ${esc(site.to)} (simulated)</p>
    ${site.simulated_with ? `<div style="font-size:0.78rem;${muted};margin-bottom:0.7rem">Simulated with this app's settings: ${esc(site.simulated_with.leverage ?? 1)}x leverage, ${site.simulated_with.stop_loss_pct != null ? esc(site.simulated_with.stop_loss_pct) + "% stop-loss" : "no stop-loss"}${site.simulated_with.take_profit_pct != null ? `, +${esc(site.simulated_with.take_profit_pct)}% take-profit then ${esc(site.simulated_with.trail_pct ?? "—")}% trail` : ""}.</div>` : ""}
    <div style="overflow-x:auto"><table>
      <thead><tr><th>Change</th><th>Trades</th><th>Won</th><th title="Every trade's result added up, as % of one trade's margin. Not compounded.">All trades</th><th>Worst fall</th>${head}<th title="Periods (of 3) in which this did better than the current rules">Better in</th></tr></thead>
      <tbody>${row(v.current, true)}${v.rows.map(x => row(x, false)).join("")}</tbody>
    </table></div>
    <ul style="margin:0.8rem 0 0 1.1rem;padding:0;font-size:0.74rem;line-height:1.5;${muted}">${(v.caveats ?? []).map(c => `<li>${esc(c)}</li>`).join("")}</ul>
    <div style="margin-top:0.8rem;font-size:0.82rem">To try one, <a href="${esc(builderUrl)}" target="_blank" rel="noreferrer" style="color:#A8F1F7">open this strategy in the builder on agentsignal.app ↗</a>, press <b>Test variations</b>, then <b>Load into builder</b>. Nothing changes until you save there.</div>
  </div>`;
}

/**
 * @param {object} o
 * @param {object} o.strategy        strategies row
 * @param {object|null} o.review     saved review (facts, findings, summary, …) or null
 * @param {object[]} o.history       earlier reviews, newest first
 * @param {boolean} o.reviewerOn     strategy reviewer skill switched on
 * @param {boolean} o.claudeFound    Claude Code installed
 * @param {string} o.builderUrl      where this strategy's rules are edited
 */
export function renderReviewBody({ strategy, review, history = [], reviewerOn = false, claudeFound = false, builderUrl }) {
  const id = esc(strategy.id);
  const runBtn = `<button class="btn btn-cyan" id="runReviewBtn" onclick="runReview('${id}')">${review ? "Review again" : "Run review"}</button>`;
  const header = `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:1rem;flex-wrap:wrap;margin-bottom:1.25rem">
      <div>
        <p class="section-label" style="margin-bottom:0.3rem">Strategy review</p>
        <h1 style="font-size:1.4rem;font-weight:600;letter-spacing:-0.02em">${esc(strategy.name)} <span style="${muted};font-size:0.9rem;font-weight:400">${esc(strategy.symbol)}</span></h1>
      </div>
      <div style="display:flex;gap:0.5rem;align-items:center">
        <a class="btn" href="${esc(builderUrl)}" target="_blank" rel="noreferrer" style="border:1px solid rgba(255,255,255,0.2);color:rgba(255,255,255,0.75);text-decoration:none">Edit rules on agentsignal.app ↗</a>
        ${runBtn}
      </div>
    </div>
    <div id="reviewError" style="display:none;font-size:0.82rem;color:#f87171;margin-bottom:1rem"></div>`;

  const script = `<script>
    async function runReview(id) {
      const btn = document.getElementById('runReviewBtn');
      btn.disabled = true; btn.textContent = 'Reviewing… (up to a minute)';
      try {
        const r = await fetch('/api/review', { method: 'POST', body: JSON.stringify({ id }) });
        const d = await r.json();
        if (d.ok) { location.href = '/review?id=' + encodeURIComponent(id); return; }
        showReviewError(d.error);
      } catch (e) { showReviewError(e.message); }
      btn.disabled = false; btn.textContent = 'Run review';
    }
    async function summarise(btn, reviewId) {
      btn.disabled = true; btn.textContent = 'Asking Claude… (up to two minutes)';
      try {
        const r = await fetch('/api/review/summarise', { method: 'POST', body: JSON.stringify({ review_id: reviewId }) });
        const d = await r.json();
        if (d.ok) { location.reload(); return; }
        showReviewError(d.error);
      } catch (e) { showReviewError(e.message); }
      btn.disabled = false; btn.textContent = 'Summarise with Claude';
    }
    function showReviewError(msg) {
      const el = document.getElementById('reviewError');
      el.textContent = msg || 'Something went wrong'; el.style.display = 'block';
    }
  </script>`;

  if (!review) {
    return `<div class="container">${header}
      <div class="card" style="font-size:0.88rem;line-height:1.6;color:rgba(255,255,255,0.75)">
        A review looks at what actually happened to this strategy: the trades on the exchange, whether the sell rule ever had a chance to fire, how much the app was running, and settings that disagree with each other.
        It then tests variations of the rules on past prices. It only reads. It never places or closes a trade and never changes a rule or setting.
      </div></div>${script}`;
  }

  const f = review.facts;
  const summary = review.summary
    ? `<div class="card" style="border-left:2px solid #A8F1F7;border-radius:0 12px 12px 0">
         <p class="section-label">Summary, written by your Claude Code from the figures below</p>
         <div style="font-size:0.88rem;line-height:1.6;color:rgba(255,255,255,0.88);white-space:pre-wrap">${esc(review.summary)}</div>
       </div>`
    : reviewerOn
      ? `<div style="margin-bottom:1.25rem"><button class="btn btn-cyan" onclick="summarise(this, ${Number(review.id)})">Summarise with Claude</button>
           <span style="font-size:0.76rem;${muted};margin-left:0.6rem">Your Claude Code reads the figures below and writes a short summary. It cannot trade or change anything.</span></div>`
      : `<div style="font-size:0.78rem;${muted};margin-bottom:1.25rem">${claudeFound
          ? `Want this in a few plain sentences? Turn on <a href="/settings" style="color:#A8F1F7">Strategy reviewer</a> under Settings → Claude Code.`
          : `A plain-language summary is available if Claude Code is installed on this Mac (Settings → Claude Code).`}</div>`;

  const earlier = history.filter(h => h.id !== review.id);
  const historyHtml = earlier.length
    ? `<div class="card"><p class="section-label">Earlier reviews</p>
        <ul style="margin:0 0 0 1.1rem;padding:0;font-size:0.82rem;line-height:1.7">${earlier.map(h => {
          const n = h.findings.filter(x => x.level === "problem").length;
          return `<li><a href="/review?id=${id}&review=${Number(h.id)}" style="color:#A8F1F7">${esc(h.created_at)} UTC</a> <span style="${muted}">— ${esc(TRIGGER[h.trigger] ?? h.trigger)}, ${n} problem${n === 1 ? "" : "s"}</span></li>`;
        }).join("")}</ul></div>`
    : "";

  return `<div class="container">${header}
    <div style="font-size:0.78rem;${muted};margin-bottom:1rem">Reviewed ${esc(review.created_at)} UTC · the last ${esc(review.window_days)} days · ${esc(TRIGGER[review.trigger] ?? review.trigger)}</div>
    ${summary}
    <div style="margin-bottom:1.5rem">${findingsHtml(review.findings)}</div>
    ${positionsHtml(f.positions)}
    ${rulesHtml(f)}
    ${uptimeHtml(f.uptime)}
    ${variationsHtml(f.site, builderUrl)}
    ${historyHtml}
  </div>${script}`;
}
