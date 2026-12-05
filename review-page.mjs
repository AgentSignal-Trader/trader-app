/**
 * review-page.mjs — the Review page's HTML (dashboard.mjs wraps it in the shell).
 * Pure: everything it shows is passed in.
 */

const esc = v => String(v ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

const LEVEL = {
  problem: { color: "#f87171", label: "Problem" },
  caution: { color: "#d9fbfd", label: "Check" },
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

function journalHtml(j) {
  if (!j) return "";
  const cells = t => `<td>${esc(t.positions)}</td><td>${esc(t.wins)} (${esc(t.win_pct)}%)</td><td style="${tone(t.mean_move_pct)}">${signed(t.mean_move_pct)}</td><td style="${tone(t.net_usd)}">${money(t.net_usd)}</td>`;
  const head = `<thead><tr><th></th><th>Positions</th><th>Made money</th><th>Average move</th><th>Result after fees</th></tr></thead>`;
  const endings = j.by_ending.map(e => `<tr><td>${esc(ENDED[e.ended] ?? e.ended)}</td>${cells(e)}</tr>`).join("");
  const factors = j.factors.map(f => {
    if (f.too_few) return `<p style="font-size:0.8rem;${muted};margin-top:0.9rem">${esc(f.name)}: known for ${esc(f.positions)} position${f.positions === 1 ? "" : "s"}, too few to compare.</p>`;
    return `<p style="font-size:0.82rem;margin:1rem 0 0.35rem">${esc(f.name)}${f.small_sample ? ` <span style="${muted}">· fewer than 10 positions in a group: not evidence yet</span>` : ""}</p>
      <div style="overflow-x:auto"><table>${head}<tbody>
        <tr><td>${esc(f.lower.from)} to ${esc(f.lower.to)}</td>${cells(f.lower)}</tr>
        <tr><td>${esc(f.upper.from)} to ${esc(f.upper.to)}</td>${cells(f.upper)}</tr>
      </tbody></table></div>`;
  }).join("");
  return `<div class="card">
    <p class="section-label">Journal: every closed position this app has reviewed, ${esc(j.from)} to ${esc(j.to)}</p>
    <p style="font-size:0.8rem;${muted};margin-bottom:0.7rem">Kept beyond the review period. Moves are price moves with leverage taken out. Each comparison below puts the positions opened on the lower half of a reading next to the upper half; it shows what happened and is not advice to change a rule.${j.small_sample ? " With this few positions, differences are mostly chance." : ""}</p>
    <div style="overflow-x:auto"><table>${head}<tbody>
      <tr><td>All</td>${cells(j.all)}</tr>
      ${endings}
    </tbody></table></div>
    ${factors}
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

const VERDICT_COLOR = { failed_check: "#d9fbfd", one_held_up: "#A8F1F7", all_lost: "#f87171", nothing_better: "#4ade80", no_clear: "rgba(255,255,255,0.35)", no_variations: "rgba(255,255,255,0.35)" };

function variationsHtml(site, builderUrl, { reviewId = null, canApply = false, canWatch = false, waitNote = "" } = {}) {
  const v = site?.variations;
  if (!v) return "";
  const verdict = v.verdict ?? null;
  // Newer site versions send figures with leverage taken out; older reviews only have the leveraged ones.
  const neutral = v.current?.price_total_pct != null;
  const total = x => (neutral ? x.price_total_pct : x.total_trades_pct);
  const fall = x => (neutral ? x.price_drawdown_pct : x.max_drawdown_pct);
  const periodsOf = x => (neutral ? x.price_period_pct : x.period_returns_pct) ?? [];

  const hasPatch = x => x.patch && (Object.keys(x.patch.rules ?? {}).length || Object.keys(x.patch.risk ?? {}).length);
  const small = "font-size:0.72rem;padding:0.2rem 0.6rem;white-space:nowrap";
  const applyCell = (x, i) => (hasPatch(x) && (canApply || canWatch)
    ? `<td style="white-space:nowrap">${canWatch ? `<button class="btn" style="${small};border:1px solid rgba(255,255,255,0.25);color:rgba(255,255,255,0.8)" title="Follow this change on live prices without switching to it" onclick="watchRow(this, ${Number(reviewId)}, ${i})">Watch</button> ` : ""}${canApply ? `<button class="btn btn-cyan" style="${small}" onclick="openApply(${Number(reviewId)}, ${i})">Apply…</button>` : ""}</td>`
    : "<td></td>");
  // The last period is held back: it does not choose a row, it only checks the one chosen.
  const checked = !!verdict?.check_period;
  const head = v.periods.map((p, i) => `<th title="${esc(p.from)} to ${esc(p.to)}${checked && i === 2 ? " — held back: not used to choose, only to check" : ""}">${esc(String(p.from).slice(0, 7))}${checked && i === 2 ? `<br><span style="font-weight:400;${muted}">check</span>` : ""}</th>`).join("");
  const failed = verdict?.kind === "failed_check";

  // Each row keeps its own index: Apply refers to the row by its place in the saved review.
  const indexed = v.rows.map((x, i) => ({ x, i }));
  const best = verdict?.best_id ? indexed.find(r => r.x.id === verdict.best_id) ?? null : null;
  const ordered = best ? [best, ...indexed.filter(r => r !== best)] : indexed;

  const row = (x, { current = false, i = -1, isBest = false } = {}) => {
    const dim = !current && !isBest && x.weak;
    const notes = [
      x.small_sample ? "small sample" : null,
      dim ? "lost in 2 or more periods" : null,
      !current && neutral && x.leverage != null && x.leverage !== v.current.leverage ? `leverage ${esc(x.leverage)}x (was ${esc(v.current.leverage)}x)` : null,
    ].filter(Boolean);
    return `<tr style="${current ? "background:rgba(255,255,255,0.03);" : isBest ? "background:rgba(168,241,247,0.06);" : ""}${dim ? "opacity:0.5;" : ""}">
      <td style="min-width:14rem">${isBest ? (failed ? `<span style="color:#d9fbfd;font-weight:600">Chosen, then failed the check</span><br>` : `<span style="color:#A8F1F7;font-weight:600">Held up best</span><br>`) : ""}${current ? "<b>Current rules</b>" : x.changes.map(esc).join("<br>")}${notes.length ? `<br><span style="${muted}">${notes.join(" · ")}</span>` : ""}</td>
      <td>${esc(x.trades)}</td><td>${esc(x.win_rate)}%</td>
      <td style="${tone(total(x))}">${signed(total(x))}</td>
      <td style="${muted}">−${esc(fall(x))}%</td>
      ${periodsOf(x).map(r => `<td style="${tone(r)}">${signed(r)}</td>`).join("")}
      <td>${x.beat_current_in == null ? "" : `${esc(x.beat_current_in)} of 3`}</td>
      ${current ? "<td></td>" : applyCell(x, i)}
    </tr>`;
  };

  const verdictHtml = verdict
    ? `<div style="padding:0.8rem 1rem;border-left:3px solid ${VERDICT_COLOR[verdict.kind] ?? VERDICT_COLOR.no_clear};background:rgba(255,255,255,0.03);border-radius:0 8px 8px 0;margin-bottom:0.8rem;font-size:0.9rem;line-height:1.55;color:rgba(255,255,255,0.92)">
         ${esc(verdict.text)}
         ${best ? `<ul style="margin:0.5rem 0 0 1.1rem;padding:0;font-size:0.84rem;color:rgba(255,255,255,0.8)">${best.x.changes.map(c => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
         ${verdict.kind === "all_lost" ? `<div style="margin-top:0.6rem;font-size:0.82rem">To pause it, go to <a href="/strategies" style="color:#A8F1F7">Strategies</a> and press the stop button on this strategy. A position that is open stays open with its stop order on the exchange; the sell rule and take-profit are no longer checked while it is paused.</div>` : ""}
       </div>
       ${verdict.leverage_note ? `<div style="font-size:0.78rem;${muted};margin-bottom:0.7rem">${esc(verdict.leverage_note)}</div>` : ""}`
    : "";

  return `<div class="card">
    <p class="section-label">The same rules on past prices, ${esc(site.from)} to ${esc(site.to)} (simulated)</p>
    ${verdictHtml}
    ${site.simulated_with ? `<div style="font-size:0.78rem;${muted};margin-bottom:0.7rem">Simulated with this app's settings: ${esc(site.simulated_with.leverage ?? 1)}x leverage, ${site.simulated_with.stop_loss_pct != null ? esc(site.simulated_with.stop_loss_pct) + "% stop-loss" : "no stop-loss"}${site.simulated_with.take_profit_pct != null ? `, +${esc(site.simulated_with.take_profit_pct)}% take-profit then ${esc(site.simulated_with.trail_pct ?? "—")}% trail` : ""}.</div>` : ""}
    <div style="overflow-x:auto"><table>
      <thead><tr><th>Change</th><th>Trades</th><th>Won</th><th title="${neutral ? "Every trade's price move added up, leverage taken out. Not compounded." : "Every trade's result added up, as % of one trade's margin. Not compounded."}">All trades</th><th>Worst fall</th>${head}<th title="Periods (of 3) in which this did better than the current rules">Better in</th><th></th></tr></thead>
      <tbody>${row(v.current, { current: true })}${ordered.map(r => row(r.x, { i: r.i, isBest: r === best })).join("")}</tbody>
    </table></div>
    <ul style="margin:0.8rem 0 0 1.1rem;padding:0;font-size:0.74rem;line-height:1.5;${muted}">${(v.caveats ?? []).map(c => `<li>${esc(c)}</li>`).join("")}</ul>
    ${waitNote ? `<div style="margin-top:0.8rem;font-size:0.82rem;line-height:1.5;color:#d9fbfd">${esc(waitNote)}</div>` : ""}
    ${canWatch ? `<div style="margin-top:0.8rem;font-size:0.82rem;line-height:1.5"><b>Watch</b> changes nothing. From now on each review simulates that change next to your current rules on prices that did not exist when it was chosen, which is a fairer test than any backtest. After ${10} simulated trades or ${30} days the review says which did better.</div>` : ""}
    <div style="margin-top:0.8rem;font-size:0.82rem;line-height:1.5">${canApply
      ? `<b>Apply…</b> shows exactly what would change and asks you to confirm. It updates the strategy on agentsignal.app and the matching settings in this app, and it can be undone from this page. It never places or closes a trade by itself, but a changed sell rule is checked against an open position at the next run.`
      : `To change the rules by hand, <a href="${esc(builderUrl)}" target="_blank" rel="noreferrer" style="color:#A8F1F7">open this strategy in the builder on agentsignal.app ↗</a>.`}</div>
  </div>`;
}

/**
 * @param {object} o
 * @param {object} o.strategy        strategies row
 * @param {object|null} o.review     saved review (facts, findings, summary, …) or null
 * @param {object[]} o.history       earlier reviews, newest first
 * @param {boolean} o.reviewerOn     strategy reviewer skill switched on
 * @param {boolean} o.claudeFound    Claude Code installed
 * @param {boolean} o.siteSummary    an agentsignal.app API key is set, so the site can be asked (alpha plan)
 * @param {string} o.builderUrl      where this strategy's rules are edited
 * @param {boolean} o.isLatest       this is the newest review of the strategy
 */
export function renderReviewBody({ strategy, review, history = [], reviewerOn = false, claudeFound = false, siteSummary = false, builderUrl, isLatest = true, outdated = false, activeChange }) {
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
    const escT = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const shown = v => (v === null || v === undefined ? 'not set' : v);
    let pendingApply = null;
    async function openApply(reviewId, index) {
      pendingApply = null;
      document.getElementById('applyModal').style.display = 'flex';
      document.getElementById('applyConfirm').style.display = 'none';
      const body = document.getElementById('applyBody');
      body.textContent = 'Checking what this would change…';
      try {
        const r = await fetch('/api/review/apply-preview?review=' + reviewId + '&row=' + index);
        const d = await r.json();
        if (!d.ok) { body.innerHTML = '<span style="color:#f87171">' + escT(d.error) + '</span>'; return; }
        const p = d.preview;
        const colors = { problem: '#f87171', caution: '#d9fbfd', note: 'rgba(255,255,255,0.6)' };
        const list = (title, rows) => rows.length
          ? '<div style="margin-top:0.8rem"><b>' + title + '</b><ul style="margin:0.3rem 0 0 1.1rem;padding:0">' + rows.map(x =>
              '<li>' + escT(x.what) + ('to' in x ? ': ' + escT(shown(x.from)) + ' → ' + escT(shown(x.to)) : ' (replaced)') + '</li>').join('') + '</ul></div>'
          : '';
        body.innerHTML =
          '<div><b>' + escT(p.strategy) + '</b></div>' +
          '<ul style="margin:0.4rem 0 0 1.1rem;padding:0">' + p.changes.map(c => '<li>' + escT(c) + '</li>').join('') + '</ul>' +
          list('On agentsignal.app (' + escT(p.owner.label) + ')', p.site) +
          list('In this app', p.app) +
          '<div style="margin-top:0.9rem">' + p.effects.map(e => '<div style="margin-bottom:0.45rem;padding-left:0.7rem;border-left:2px solid ' + (colors[e.level] || colors.note) + '">' + escT(e.text) + '</div>').join('') + '</div>' +
          (p.blocked ? '<div style="margin-top:0.9rem;color:#f87171">' + escT(p.blocked) + '</div>' : '');
        if (p.can_apply) { pendingApply = { review_id: reviewId, index }; document.getElementById('applyConfirm').style.display = 'inline-flex'; }
      } catch (e) { body.innerHTML = '<span style="color:#f87171">' + escT(e.message) + '</span>'; }
    }
    async function watchRow(btn, reviewId, index) {
      btn.disabled = true; btn.textContent = 'Starting…';
      try {
        const r = await fetch('/api/review/watch', { method: 'POST', body: JSON.stringify({ review_id: reviewId, index }) });
        const d = await r.json();
        if (d.ok) { location.reload(); return; }
        showReviewError(d.error);
      } catch (e) { showReviewError(e.message); }
      btn.disabled = false; btn.textContent = 'Watch';
    }
    async function stopWatch(btn, reviewId) {
      btn.disabled = true;
      try {
        const r = await fetch('/api/review/stop-watching', { method: 'POST', body: JSON.stringify({ review_id: reviewId }) });
        const d = await r.json();
        if (d.ok) { location.reload(); return; }
        showReviewError(d.error);
      } catch (e) { showReviewError(e.message); }
      btn.disabled = false;
    }
    function closeApply() { document.getElementById('applyModal').style.display = 'none'; pendingApply = null; }
    async function confirmApply(btn) {
      if (!pendingApply) return;
      btn.disabled = true; btn.textContent = 'Applying…';
      try {
        const r = await fetch('/api/review/apply', { method: 'POST', body: JSON.stringify(pendingApply) });
        const d = await r.json();
        if (d.ok) { location.reload(); return; }
        document.getElementById('applyBody').insertAdjacentHTML('beforeend', '<div style="margin-top:0.9rem;color:#f87171">' + escT(d.error) + '</div>');
      } catch (e) { showReviewError(e.message); }
      btn.disabled = false; btn.textContent = 'Apply';
    }
    async function undoApply(btn, reviewId) {
      if (!confirm('Put the strategy back to how it was before this change?')) return;
      btn.disabled = true; btn.textContent = 'Undoing…';
      try {
        const r = await fetch('/api/review/undo', { method: 'POST', body: JSON.stringify({ review_id: reviewId }) });
        const d = await r.json();
        if (d.ok) { location.reload(); return; }
        showReviewError(d.error);
      } catch (e) { showReviewError(e.message); }
      btn.disabled = false; btn.textContent = 'Undo this change';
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
  const owner = f.owner ?? null;
  const ownerLine = owner
    ? `<div style="font-size:0.8rem;margin-bottom:1rem;color:rgba(255,255,255,0.7)">On agentsignal.app this strategy belongs to <b>${esc(owner.label)}</b>${owner.kind === "none" ? "" : owner.yours
        ? ` <span style="color:#4ade80">— the account this app is connected to</span>`
        : ` <span style="color:#d9fbfd">— not the account this app is connected to. Sign in to that account on agentsignal.app to edit its rules.</span>`}</div>`
    : "";
  const applied = review.applied ?? null;
  const active = applied && !applied.undone_at;
  const appliedHtml = applied
    ? `<div class="card" style="border-color:${active ? "rgba(168,241,247,0.4)" : "rgba(255,255,255,0.12)"}">
         <p class="section-label">${active ? "Applied from this review" : "Applied, then undone"}</p>
         <div style="font-size:0.86rem;line-height:1.5">${applied.changes.map(esc).join("<br>")}</div>
         <div style="font-size:0.76rem;${muted};margin-top:0.4rem">Applied ${esc(applied.at)} UTC${applied.undone_at ? ` · undone ${esc(applied.undone_at)} UTC` : ""}. ${active ? "The next review will show how trading went since." : ""}</div>
         ${active ? `<button class="btn" style="margin-top:0.7rem;border:1px solid rgba(255,255,255,0.25);color:rgba(255,255,255,0.8)" onclick="undoApply(this, ${Number(review.id)})">Undo this change</button>` : ""}
       </div>`
    : "";
  // The change in force, when it was applied from a different review than this one:
  // shown here too, with its Undo, so it does not have to be hunted for.
  // `activeChange` is the live record ({ review_id, at, changes } or null); when it
  // is not passed, what this review recorded is used.
  const inForce = activeChange !== undefined
    ? activeChange
    : (f.change ? { review_id: f.change.review_id, at: f.change.applied_at, changes: f.change.changes } : null);
  const inForceHtml = inForce && inForce.review_id !== review.id
    ? `<div class="card" style="border-color:rgba(168,241,247,0.4)">
         <p class="section-label">Change in force</p>
         <div style="font-size:0.86rem;line-height:1.5">${inForce.changes.map(esc).join("<br>")}</div>
         <div style="font-size:0.76rem;${muted};margin-top:0.4rem">Applied ${esc(inForce.at)} UTC from <a href="/review?id=${id}&review=${Number(inForce.review_id)}" style="color:#A8F1F7">an earlier review</a>.</div>
         <button class="btn" style="margin-top:0.7rem;border:1px solid rgba(255,255,255,0.25);color:rgba(255,255,255,0.8)" onclick="undoApply(this, ${Number(inForce.review_id)})">Undo this change</button>
       </div>`
    : "";
  const outdatedHtml = outdated
    ? `<div style="font-size:0.82rem;line-height:1.5;color:#d9fbfd;margin-bottom:1rem">This review was made by an earlier version of the app and is missing parts the current one shows. Press <b>${isLatest ? "Review again" : "Review again"}</b> for an up-to-date one.</div>`
    : "";
  // One change at a time: while an applied change is on trial nothing else is offered.
  // (If it has been undone since this review was made, the trial is over.)
  const onTrial = !!f.change?.contract?.open && (activeChange === undefined || !!activeChange);
  const canApply = !!owner?.yours && isLatest && !active && !onTrial;
  const canWatch = isLatest && !f.watch && !(review.watching && !review.watching.ended_at) && !onTrial;
  const waitNote = onTrial && isLatest
    ? `A change applied on ${f.change.applied_at} UTC is on trial (${f.change.contract.trades_so_far} of ${f.change.contract.trades} closed positions, ${f.change.contract.days_so_far} of ${f.change.contract.days} days). Nothing else is offered until it has been judged, or you undo it.`
    : "";
  // The change being watched, wherever it was started: shown with its own Apply and Stop.
  const w = review.watching && !review.watching.ended_at
    ? { review_id: review.id, since: review.watching.at, changes: review.watching.changes }
    : f.watch ? { review_id: f.watch.review_id, since: f.watch.since, changes: f.watch.changes } : null;
  const watchHtml = w
    ? `<div class="card" style="border-color:rgba(255,255,255,0.25)">
         <p class="section-label">Watching, not applied</p>
         <div style="font-size:0.86rem;line-height:1.5">${w.changes.map(esc).join("<br>")}</div>
         <div style="font-size:0.76rem;${muted};margin-top:0.4rem">Since ${esc(w.since)} UTC. Each review compares it with your current rules on prices since then.</div>
         <div style="margin-top:0.7rem;display:flex;gap:0.5rem">
           ${owner?.yours && !onTrial ? `<button class="btn btn-cyan" onclick="openApply(${Number(w.review_id)}, 'watch')">Apply it…</button>` : ""}
           <button class="btn" style="border:1px solid rgba(255,255,255,0.25);color:rgba(255,255,255,0.8)" onclick="stopWatch(this, ${Number(w.review_id)})">Stop watching</button>
         </div>
       </div>`
    : "";
  const summary = review.summary
    ? `<div class="card" style="border-left:2px solid #A8F1F7;border-radius:0 12px 12px 0">
         <p class="section-label">Summary, written by ${review.summary_by === "site" ? "Claude on agentsignal.app (alpha plan)" : "your Claude Code"} from the figures below</p>
         <div style="font-size:0.88rem;line-height:1.6;color:rgba(255,255,255,0.88);white-space:pre-wrap">${esc(review.summary)}</div>
       </div>`
    : reviewerOn
      ? `<div style="margin-bottom:1.25rem"><button class="btn btn-cyan" onclick="summarise(this, ${Number(review.id)})">Summarise with Claude</button>
           <span style="font-size:0.76rem;${muted};margin-left:0.6rem">Your Claude Code reads the figures below and writes a short summary. It cannot trade or change anything.</span></div>`
      : siteSummary
      ? `<div style="margin-bottom:1.25rem"><button class="btn btn-cyan" onclick="summarise(this, ${Number(review.id)})">Summarise with Claude</button>
           <span style="font-size:0.76rem;${muted};margin-left:0.6rem">On an alpha plan agentsignal.app writes it: the figures below are sent there. Free on any plan with your own Claude Code (<a href="/settings" style="color:#A8F1F7">Settings → Claude Code</a>).</span></div>`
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
    <div style="font-size:0.78rem;${muted};margin-bottom:0.5rem">Reviewed ${esc(review.created_at)} UTC · the last ${esc(review.window_days)} days · ${esc(TRIGGER[review.trigger] ?? review.trigger)}</div>
    ${ownerLine}
    ${outdatedHtml}
    ${appliedHtml}
    ${inForceHtml}
    ${watchHtml}
    ${summary}
    <div style="margin-bottom:1.5rem">${findingsHtml(review.findings)}</div>
    ${positionsHtml(f.positions)}
    ${journalHtml(f.journal)}
    ${rulesHtml(f)}
    ${uptimeHtml(f.uptime)}
    ${variationsHtml(f.site, builderUrl, { reviewId: review.id, canApply, canWatch, waitNote })}
    ${historyHtml}
  </div>
  <div id="applyModal" class="modal-overlay">
    <div class="modal modal-flow">
      <div class="modal-title">Apply this change?</div>
      <div id="applyBody">Checking…</div>
      <div class="modal-actions">
        <button class="modal-cancel" onclick="closeApply()">Cancel</button>
        <button class="modal-confirm-green" id="applyConfirm" style="display:none" onclick="confirmApply(this)">Apply</button>
      </div>
    </div>
  </div>${script}`;
}
