/**
 * electron/home.mjs — which folder holds the trader's .env and data/.
 *
 * Kept apart from main.mjs so it can be tested without Electron.
 */

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { resolve } from "path";

const hasEnv = dir => !!dir && existsSync(resolve(dir, ".env"));

/**
 * Returns { home } to use, or { missing } when a folder chosen earlier no longer
 * holds a .env. In that case the caller asks: starting an empty trader in its
 * place would look like every strategy had vanished.
 *
 * A new install has nothing chosen and gets its own folder under `userData`.
 */
export function findHome({ envHome, savedHome, buildHome, userData }) {
  const chosen = envHome || savedHome;
  if (chosen) return hasEnv(chosen) ? { home: chosen } : { missing: chosen };
  if (hasEnv(buildHome)) return { home: buildHome };

  const home = resolve(userData, "trader");
  if (!hasEnv(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(resolve(home, ".env"), "", { mode: 0o600, flag: "wx" });
  }
  return { home };
}
