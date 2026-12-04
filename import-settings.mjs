/**
 * import-settings.mjs — how the imported exchange history is shown and counted, and the owner's
 * corrections to it. Nothing here touches an exchange.
 */
import { getImportSettingRows, setImportSetting, listExchangeFills, listFillCorrections, saveFillCorrection } from "./db.mjs";
import { fifo, openLots, byVenueYear } from "./fifo.mjs";
import { IMPORT_VENUES } from "./trade-import.mjs";

export const DEFAULTS = { show: true, venues: IMPORT_VENUES, from: "2026-01-01", method: "fifo" };

export function importSettings() {
  const saved = Object.fromEntries(getImportSettingRows().map(r => [r.key, JSON.parse(r.value)]));
  return { ...DEFAULTS, ...saved };
}

export function saveImportSettings(input = {}) {
  const next = { ...importSettings() };
  if ("show" in input) next.show = !!input.show;
  if ("venues" in input) next.venues = IMPORT_VENUES.filter(v => input.venues?.includes(v));
  if ("from" in input) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.from) || Number.isNaN(Date.parse(input.from))) throw new Error("Enter a start date.");
    next.from = input.from;
  }
  if ("method" in input) {
    if (!["fifo", "average"].includes(input.method)) throw new Error("Unknown cost method.");
    next.method = input.method;
  }
  for (const key of Object.keys(DEFAULTS)) setImportSetting(key, JSON.stringify(next[key]));
  return next;
}

/** One correction. Empty fields remove that part of it; all empty removes it. */
export function correctFill({ venue, id, excluded, usd, unit_cost }) {
  if (!listExchangeFills().some(f => f.venue === venue && f.id === id)) throw new Error("That entry is not in the imported history.");
  const number = (v, what) => {
    if (v == null || String(v).trim() === "") return null;
    const n = Number(String(v).replace(/[$,\s]/g, ""));
    if (!Number.isFinite(n) || n < 0) throw new Error(`${what} must be a number, zero or more.`);
    return n;
  };
  saveFillCorrection({ venue, id, excluded: !!excluded, usd: number(usd, "Value"), unit_cost: number(unit_cost, "Cost per unit") });
}

function correctedFills() {
  const fixes = new Map(listFillCorrections().map(c => [`${c.venue}\n${c.id}`, c]));
  return listExchangeFills().map(f => {
    const c = fixes.get(`${f.venue}\n${f.id}`);
    return c ? { ...f, excluded: !!c.excluded, usd: c.usd ?? f.usd, unit_cost: c.unit_cost, set_usd: c.usd, corrected: true } : f;
  });
}

/** Lots still held according to the imported history, and the date of its newest entry. */
export function importedLots(settings = importSettings()) {
  const fills = correctedFills().filter(f => !f.excluded);
  return { lots: openLots(fills, { method: settings.method }), to: fills.length ? new Date(Math.max(...fills.map(f => f.ms))).toISOString().slice(0, 10) : null };
}

/** Every imported fill, with corrections applied and P&L worked out, oldest first. */
export function importedResults(settings = importSettings()) {
  const fills = correctedFills();
  return [...fifo(fills.filter(f => !f.excluded), { method: settings.method }), ...fills.filter(f => f.excluded).map(f => ({ ...f, pnl: null, matched_qty: 0, unknown_qty: 0 }))]
    .sort((a, b) => a.ms - b.ms);
}

/** What the History page shows: from the start date on. */
export function importedHistory() {
  const settings = importSettings(), results = importedResults(settings);
  const from = Date.parse(settings.from);
  const shown = results.filter(r => r.ms >= from);
  return { settings, results: shown, years: byVenueYear(shown.filter(r => !r.excluded)), venuesWithData: [...new Set(results.map(r => r.venue))] };
}
