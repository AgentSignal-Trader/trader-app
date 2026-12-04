/**
 * range-gauge.mjs — where the price sits in a liquidity position's range, drawn as a heat bar:
 * bright in the middle, cooling to the edges; red when out. Used by the Yield table (its script
 * is the same function turned to text) and the Dashboard's Pools tab.
 */

/** `pos`: { tickLower, tickUpper, currentTick, inRange } → HTML, or "" when the ticks are not known. */
export function rangeGauge(pos) {
  const lo = Number(pos.tickLower), hi = Number(pos.tickUpper), now = pos.currentTick == null ? NaN : Number(pos.currentTick);
  if (!isFinite(now) || !(hi > lo) || pos.inRange == null) return "";
  const at = (now - lo) / (hi - lo), x = Math.max(0, Math.min(1, at)) * 100;      // min is left, max is right
  let words, tone = "";
  if (!pos.inRange) {
    const away = (Math.pow(1.0001, Math.max(0, now < lo ? lo - now : now - hi)) - 1) * 100;
    words = (at < 0.5 ? "Below" : "Above") + " range " + (away < 0.1 ? "" : "by " + away.toFixed(1) + "%");
    tone = " out";
  } else words = at < 0.15 ? "Near min" : at > 0.85 ? "Near max" : "In range";
  const tip = pos.inRange ? Math.round(at * 100) + "% of the way from min to max" : "Out of range: earning no fees";
  return '<div class="rg' + tone + '" title="' + tip + '" role="img" aria-label="' + words + ". " + tip + '"><div class="rg-bar"><i style="left:' + x.toFixed(1) + '%"></i></div><span>' + words + "</span></div>";
}

export const RANGE_GAUGE_CSS = `
.rg { display: inline-flex; flex-direction: column; gap: 0.3rem; width: 7.5rem; vertical-align: middle; }
.rg-bar { position: relative; height: 6px; border-radius: 999px; background: linear-gradient(90deg, #12434b, #1f9fb0 25%, #d9fbfd 50%, #1f9fb0 75%, #12434b); }
.rg-bar i { position: absolute; top: -3px; width: 4px; height: 12px; margin-left: -2px; border-radius: 2px; background: #fff; box-shadow: 0 0 0 2px #0a0a0a; }
.rg span { font-size: 0.66rem; color: rgba(255,255,255,0.55); white-space: nowrap; }
.rg.out .rg-bar { background: rgba(248,113,113,0.25); }
.rg.out .rg-bar i { background: #f87171; }
.rg.out span { color: #f87171; }
`;
