/**
 * schwab-expiry.mjs — warn before Schwab's seven-day sign-in runs out.
 *
 * One warning a day before, one when it has run out, each raised once for a
 * sign-in: a warning the owner dismissed stays dismissed. Reads only.
 */

import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { DATA_DIR } from "./paths.mjs";

const SOON = "schwab_signin_expiring", EXPIRED = "schwab_signin_expired";

/** `status` is SchwabClient.tokenStatus(); `db` has raiseAlert and resolveAlert. */
export function checkSchwabSignIn(status, db, { dataDir = DATA_DIR } = {}) {
  const path = resolve(dataDir, "schwab-warned.json");
  // No tokens, or tokens from before the sign-in date was kept: nothing is known.
  if (!status?.signedInAt) return null;
  const left = status.msLeft;
  const code = left <= 0 ? EXPIRED : left <= 86_400_000 ? SOON : null;
  if (code !== SOON) db.resolveAlert("", SOON);
  if (code !== EXPIRED) db.resolveAlert("", EXPIRED);
  if (!code) return null;

  const mark = `${status.signedInAt}:${code}`;
  try { if (JSON.parse(readFileSync(path, "utf8")).mark === mark) return null; } catch { /* none yet */ }
  const until = new Date(Date.now() + left).toLocaleString("en-US", { weekday: "long", hour: "numeric", minute: "2-digit" });
  db.raiseAlert({
    strategy_id: "", code,
    level: code === EXPIRED ? "critical" : "warning",
    message: code === EXPIRED
      ? "The Schwab sign-in has run out. Nothing can be read or traded at Schwab until you sign in again (Settings → Schwab)."
      : `The Schwab sign-in runs out ${until}. Sign in again in Settings → Schwab.`,
  });
  writeFileSync(path, JSON.stringify({ mark }));
  return code;
}
