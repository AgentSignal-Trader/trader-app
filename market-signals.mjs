/**
 * Today's COMPASS, RADAR and Crypto RADAR for the Signals page.
 *
 * Read from the site's read-only endpoints:
 *   /api/oracle/compass?date=   /api/oracle/radar?date=   /api/crypto-radar
 * COMPASS and RADAR are published once a day, so early in the UTC day today's
 * is not out yet: the most recent of the last few days is shown, with its date.
 *
 * Since 2026-12-02 the site's newest report is not free: it needs an account on
 * a plan. The app's API key (AGENT_API_KEY) is sent with these requests, and
 * with a plan the newest reading comes back as before. Without one the site
 * refuses the newest date (403, naming the newest free date) and asks payment
 * for Crypto RADAR (402). That is shown as "one behind" or "needs a plan", not
 * as an error.
 */

const KEEP_MS = 10 * 60_000;
const LOOK_BACK_DAYS = 4;
let cache = { at: 0, base: "", keyed: false, data: null };

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);

async function getJson(fetcher, url, headers) {
  const r = await fetcher(url, { signal: AbortSignal.timeout(8000), ...(headers ? { headers } : {}) });
  if (r.status === 404) return null;
  // The newest reading needs a plan: 403 from the dated routes (the body names the newest
  // free date), 402 from Crypto RADAR.
  if (r.status === 403 || r.status === 402) {
    const body = await r.json().catch(() => ({}));
    return { locked: true, newestFreeDate: typeof body?.newestFreeDate === "string" ? body.newestFreeDate : null };
  }
  if (!r.ok) throw new Error(`the site answered ${r.status}`);
  return r.json();
}

// The most recent day that has a report, today first. When the newest needs a plan, the
// newest free one is returned and marked `behind`.
async function latestDaily(fetcher, base, path, now, headers) {
  for (let back = 0; back < LOOK_BACK_DAYS; back++) {
    const got = await getJson(fetcher, `${base}/api/oracle/${path}?date=${dayOf(now - back * 86_400_000)}`, headers);
    if (got?.locked) {
      if (!got.newestFreeDate) continue;
      const free = await getJson(fetcher, `${base}/api/oracle/${path}?date=${got.newestFreeDate}`, headers);
      return free && !free.locked ? { ...free, behind: true } : { locked: true };
    }
    if (got) return got;
  }
  return null;
}

/** { compass, radar, crypto }: each is the report, null (none published), or { error }. */
export async function fetchMarketSignals({ base, fetcher = fetch, now = Date.now(), fresh = false, apiKey = "" } = {}) {
  const keyed = !!apiKey;
  if (!fresh && cache.data && cache.base === base && cache.keyed === keyed && now - cache.at < KEEP_MS) return cache.data;
  // The key goes only to the site it belongs to (`base`), never anywhere else.
  const headers = keyed ? { Authorization: `Bearer ${apiKey}` } : undefined;
  const safe = p => p.catch(e => ({ error: String(e.message ?? e).slice(0, 120) }));
  const [compass, radar, crypto] = await Promise.all([
    safe(latestDaily(fetcher, base, "compass", now, headers)),
    safe(latestDaily(fetcher, base, "radar", now, headers)),
    safe(getJson(fetcher, `${base}/api/crypto-radar`, headers)),
  ]);
  const data = { compass, radar, crypto, today: dayOf(now) };
  // A failed read is not kept: the next visit tries again
  if (![compass, radar, crypto].some(x => x?.error)) cache = { at: now, base, keyed, data };
  return data;
}

const signed = n => (n > 0 ? "+" : n < 0 ? "−" : "") + Math.abs(n);
// Emoji the site puts in front of its labels (a coloured dot before "Strong Risk Off") are dropped: the tone is shown by the card
const plain = s => String(s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
const firstSentence = s => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); const m = t.match(/^.*?[.!?](\s|$)/); return (m ? m[0] : t).trim(); };

function when(date, today) {
  if (!date) return "";
  const d = String(date).slice(0, 10);
  if (d === today) return "Today";
  const days = Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000);
  const nice = new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return days === 1 ? `Yesterday, ${nice}` : nice;
}

/** Where the score sits between the two ends of its scale. */
function scale(score, min, max) {
  const at = Math.min(Math.max((score - min) / (max - min), 0), 1) * 100;
  const zero = min < 0 && max > 0 ? `<span class="ms-zero" style="left:${(-min / (max - min) * 100).toFixed(1)}%"></span>` : "";
  return `<div class="ms-scale" aria-hidden="true">${zero}<span class="ms-pin" style="left:${at.toFixed(1)}%"></span></div>
    <div class="ms-ends"><span>${signed(min)}</span><span>${signed(max)}</span></div>`;
}

function card({ name, what, link, report, today, body }) {
  const head = `<div class="ms-head"><span class="ms-name">${name}</span><a href="${esc(link)}" target="_blank" rel="noopener" title="Open on agentsignal.app">↗</a></div>`;
  if (report?.error) return `<div class="card ms-card">${head}<p class="ms-what">${what}</p><p class="ms-miss">Could not be read: ${esc(report.error)}.</p></div>`;
  if (!report) return `<div class="card ms-card">${head}<p class="ms-what">${what}</p><p class="ms-miss">No report in the last ${LOOK_BACK_DAYS} days.</p></div>`;
  // The newest reading is not free on the site, and there was no earlier one to show.
  if (report.locked) return `<div class="card ms-card">${head}<p class="ms-what">${what}</p><p class="ms-miss">Today's reading needs an AgentSignal plan. Add the API key of an account on a plan in Settings, or open it on the site.</p></div>`;
  const date = String(report.date ?? "").slice(0, 10);
  const old = date && date !== today;
  return `<div class="card ms-card">${head}<p class="ms-what">${what}</p>${body(report)}
    <p class="ms-date${old ? " old" : ""}">${esc(when(date, today))}${report.behind ? " · the newest needs a plan" : old ? " · today's is not out yet" : ""}</p></div>`;
}

const tone = n => n > 0 ? "up" : n < 0 ? "down" : "flat";

export function renderSignalCards(data, { base }) {
  const { today } = data;
  const compass = card({
    name: "COMPASS", what: "Macro risk appetite", link: `${base}/reports`, report: data.compass, today,
    body: r => `<div class="ms-score ${tone(r.compass)}">${signed(r.compass)}</div>
      <div class="ms-label">${esc(plain(r.label))}</div>${scale(r.compass, -7, 7)}`,
  });
  const radar = card({
    name: "RADAR", what: "Fed and CPI calendar risk", link: `${base}/radar`, report: data.radar, today,
    body: r => `<div class="ms-score ${tone(r.radar)}">${signed(r.radar)}</div>
      <div class="ms-label">${esc(plain(r.label))}</div>${scale(r.radar, -6, 0)}
      <div class="ms-facts">${[
        r.nextFedDays != null ? `Fed meeting in ${r.nextFedDays} day${r.nextFedDays === 1 ? "" : "s"}` : "",
        r.nextCpiDays != null ? `CPI in ${r.nextCpiDays} day${r.nextCpiDays === 1 ? "" : "s"}` : "",
        r.fedBlackout ? "Fed blackout" : "",
      ].filter(Boolean).map(esc).join(" · ")}</div>`,
  });
  const crypto = card({
    name: "Crypto RADAR", what: "Crypto risk and momentum", link: `${base}/crypto-radar`, report: data.crypto, today,
    body: r => {
      const fg = r.market_context?.fear_greed;
      return `<div class="ms-score ${tone(r.score)}">${signed(r.score)}</div>
      <div class="ms-label">${fg ? `Fear &amp; Greed ${esc(fg.value)}, ${esc(fg.label)}` : ""}</div>${scale(r.score, -5, 5)}
      <div class="ms-facts" title="${esc(String(r.summary ?? "").replace(/\s+/g, " "))}">${esc(firstSentence(r.summary))}</div>`;
    },
  });
  return `<style>${SIGNALS_CSS}</style><div class="ms-row">${compass}${radar}${crypto}</div>`;
}

export const SIGNALS_CSS = `
.ms-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; margin-bottom: 2rem; }
@media (max-width: 860px) { .ms-row { grid-template-columns: minmax(0, 1fr); } }
.ms-card { margin-bottom: 0; padding: 1.25rem 1.35rem; display: flex; flex-direction: column; }
.ms-head { display: flex; align-items: center; justify-content: space-between; }
.ms-name { font-size: 0.72rem; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: #fafafa; }
.ms-head a { color: rgba(255,255,255,0.4); text-decoration: none; font-size: 0.85rem; }
.ms-head a:hover { color: #A8F1F7; }
.ms-what { font-size: 0.72rem; color: rgba(255,255,255,0.45); margin: 0.15rem 0 0.9rem; }
.ms-score { font-size: 2.4rem; font-weight: 700; letter-spacing: -0.04em; line-height: 1; font-variant-numeric: tabular-nums; }
.ms-score.up { color: #4ade80; } .ms-score.down { color: #f87171; } .ms-score.flat { color: #e4e4e7; }
.ms-label { font-size: 0.85rem; font-weight: 600; color: #e4e4e7; margin-top: 0.4rem; min-height: 1.2em; }
.ms-scale { position: relative; height: 4px; border-radius: 2px; background: rgba(255,255,255,0.12); margin-top: 0.9rem; }
.ms-zero { position: absolute; top: -3px; width: 1px; height: 10px; background: rgba(255,255,255,0.35); }
.ms-pin { position: absolute; top: -4px; width: 12px; height: 12px; margin-left: -6px; border-radius: 50%; background: #fafafa; border: 2px solid #151517; }
.ms-ends { display: flex; justify-content: space-between; font-size: 0.65rem; color: rgba(255,255,255,0.35); margin-top: 0.35rem; font-variant-numeric: tabular-nums; }
.ms-facts { font-size: 0.76rem; color: rgba(255,255,255,0.6); line-height: 1.45; margin-top: 0.7rem; }
.ms-date { font-size: 0.68rem; color: rgba(255,255,255,0.35); margin-top: auto; padding-top: 0.8rem; }
.ms-date.old { color: #d9fbfd; }
.ms-miss { font-size: 0.8rem; color: #d9fbfd; line-height: 1.45; }
`;
