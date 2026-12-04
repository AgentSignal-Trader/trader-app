#!/usr/bin/env node
/**
 * schwab-auth.mjs — Schwab sign-in from the command line.
 *
 * The app does this with a button (Settings → Schwab). Both use schwab-signin.mjs.
 */

import { exec } from "child_process";
import { loadEnv } from "./paths.mjs";

loadEnv();
const { SchwabClient } = await import("./exchanges/schwab.mjs");
const { startSignIn, signInStatus } = await import("./schwab-signin.mjs");

const id = process.env.SCHWAB_API_KEY?.trim(), secret = process.env.SCHWAB_APP_SECRET?.trim();
if (!id || !secret) {
  console.error("[schwab-auth] SCHWAB_API_KEY and SCHWAB_APP_SECRET must be set in .env");
  process.exit(1);
}

try {
  const { url } = await startSignIn(new SchwabClient(id, secret));
  console.log(`[schwab-auth] Opening Schwab in your browser. If it does not open:\n  ${url}`);
  exec(`open "${url}"`);
  const timer = setInterval(() => {
    const { state, error } = signInStatus();
    if (state === "waiting") return;
    clearInterval(timer);
    console.log(state === "done" ? "[schwab-auth] Connected. Sign in again within 7 days." : `[schwab-auth] Failed: ${error}`);
    process.exitCode = state === "done" ? 0 : 1;
  }, 500);
} catch (e) {
  console.error("[schwab-auth] Failed:", e.message);
  process.exit(1);
}
