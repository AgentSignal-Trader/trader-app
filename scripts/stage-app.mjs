#!/usr/bin/env node
/**
 * scripts/stage-app.mjs — prepare `.app-stage/`, the folder Electron runs and packages.
 *
 * Why a separate folder: the app needs a build of better-sqlite3 that loads
 * under Electron. The repo's own copy (v11) is compiled for plain Node only and
 * does not build against current Electron. The app therefore gets its own
 * node_modules with better-sqlite3 v13 (see `appDependencyOverrides` in
 * package.json), which ships Node-API binaries that load in both — no compile.
 *
 * Do NOT run electron-rebuild against this folder: it walks up into the repo's
 * node_modules and wipes the binary that `node trader.mjs` and PM2 depend on.
 *
 * Steps: copy source → write package.json → npm install (only when deps changed).
 */

import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { execFileSync } from "child_process";
import { createHash } from "crypto";

const ROOT  = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// --arch=x64 stages the Intel app in its own folder, with Intel builds of the dependencies.
const arch  = process.argv.includes("--arch=x64") ? "x64" : "arm64";
const STAGE = resolve(ROOT, arch === "x64" ? ".app-stage-x64" : ".app-stage");

const SOURCE_FILES = [
  "analyst.mjs", "fees.mjs", "dashboard.mjs", "db.mjs", "execution.mjs", "hyperliquid.mjs", "markets.mjs", "paths.mjs",
  "review.mjs", "review-page.mjs", "review-apply.mjs", "journal.mjs", "secrets.mjs", "schwab-signin.mjs", "schwab-expiry.mjs", "agent-wallet.mjs", "manual-orders.mjs", "exchange-orders.mjs", "dashboard-access.mjs", "key-migration.mjs", "wallet-book.mjs", "wallets-page.mjs", "vaults.mjs", "vaults-page.mjs", "vault-actions.mjs", "vault-dialog.mjs", "cash-plan.mjs", "lp-page.mjs", "swap-page.mjs", "staking-page.mjs", "portfolio-overview.mjs", "market-signals.mjs", "hl-account.mjs", "cosmos-page.mjs", "trade-history.mjs", "trade-import.mjs", "history-import-page.mjs", "fifo.mjs", "money-summary.mjs", "holdings-pnl.mjs", "onboarding.mjs", "loading-page.mjs", "schwab-orders.mjs", "schwab-page.mjs", "range-gauge.mjs", "pools-page.mjs", "token-icons.mjs", "bitcoin-page.mjs", "solana-page.mjs", "raydium-page.mjs", "osmosis-page.mjs", "import-settings.mjs",
  "runlock.mjs", "scheduler.mjs", "accumulate.mjs", "uniswap-api.mjs", "vultisig-account.mjs", "vultisig-vault.mjs",
  "ecosystem.config.cjs",
];
const SOURCE_DIRS = ["exchanges", "evm", "cosmos", "thorchain", "bitcoin", "solana", "raydium", "lp", "swap", "public", "electron"];

const rootPkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
const electronVersion = JSON.parse(
  readFileSync(resolve(ROOT, "node_modules", "electron", "package.json"), "utf8"),
).version;

mkdirSync(STAGE, { recursive: true });
for (const f of SOURCE_FILES) cpSync(resolve(ROOT, f), resolve(STAGE, f));
for (const d of SOURCE_DIRS) cpSync(resolve(ROOT, d), resolve(STAGE, d), { recursive: true });

// The Touch ID helper (secrets.mjs looks for it beside itself, in native/enclave)
const { buildEnclave } = await import("./build-enclave.mjs");
if (buildEnclave({ quiet: true })) cpSync(resolve(ROOT, "native"), resolve(STAGE, "native"), { recursive: true });

// The app defaults to this repo folder for .env and data/. A release build
// (--release) names no folder, so this machine's path is not shipped.
const release = process.argv.includes("--release");
writeFileSync(resolve(STAGE, "electron", "build-info.json"), JSON.stringify(release ? {} : { defaultHome: ROOT }, null, 2));

// Pin each dependency to the exact version the repo has installed, so the app
// trades with the same library versions as `node trader.mjs`.
const pinnedDeps = Object.fromEntries(Object.keys(rootPkg.dependencies).map(name => [
  name,
  JSON.parse(readFileSync(resolve(ROOT, "node_modules", name, "package.json"), "utf8")).version,
]));

const stagePkg = {
  name: "agentsignal-trader-app",
  productName: "AgentSignal Trader",
  version: rootPkg.version,
  description: rootPkg.description,
  private: true,
  type: "module",
  main: "electron/main.mjs",
  author: "ToknWrks",
  // The stage is installed with npm. Saying so stops electron-builder from
  // following the repo's pnpm setting and bundling the repo's node_modules.
  packageManager: `npm@${execFileSync("npm", ["-v"]).toString().trim()}`,
  dependencies: { ...pinnedDeps, ...(rootPkg.appDependencyOverrides ?? {}) },
};
writeFileSync(resolve(STAGE, "package.json"), JSON.stringify(stagePkg, null, 2));

// electron-builder runs with .app-stage as its project (see `app:build`), so it
// packages exactly this folder and its node_modules. Unsigned, this Mac only.
writeFileSync(resolve(STAGE, "electron-builder.json"), JSON.stringify({
  appId: "app.agentsignal.trader",
  productName: "AgentSignal Trader",
  electronVersion,
  directories: { output: "../dist" },
  asar: false,          // plain files: the Vultisig SDK loads WASM from disk
  npmRebuild: false,    // never rebuild native modules (see header)
  files: ["**/*", "!.deps-stamp", "!electron-builder.json"],
  mac: { target: "dir", identity: null, icon: "public/icon.png", category: "public.app-category.finance" },
}, null, 2));

// Install only when dependencies changed
const stamp     = createHash("sha256").update(JSON.stringify(stagePkg.dependencies) + electronVersion).digest("hex");
const stampPath = resolve(STAGE, ".deps-stamp");
const upToDate  = existsSync(stampPath) && readFileSync(stampPath, "utf8") === stamp && existsSync(resolve(STAGE, "node_modules"));

if (upToDate) {
  console.log("[stage] dependencies unchanged — skipping install");
} else {
  console.log("[stage] installing production dependencies…");
  // Install scripts are skipped for Intel: they try the binary with this Mac's own Node (koffi then fails).
  // Every dependency that has one ships a ready binary or falls back to JavaScript (checked 2026-12-08).
  const forIntel = arch === "x64" ? ["--os=darwin", "--cpu=x64", "--ignore-scripts"] : [];
  execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", ...forIntel], { cwd: STAGE, stdio: "inherit" });
  writeFileSync(stampPath, stamp);
}

// Some packages ship binaries for both Mac chips. The other chip's is never loaded, and macOS warns about an
// app that carries Intel-only code ("will not open in macOS 28"), so it is taken out.
const otherChip = new RegExp(`^darwin-${arch === "x64" ? "arm64" : "x64"}(\\.node)?$`);
const prune = dir => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, e.name);
    if (dir.endsWith("prebuilds") && otherChip.test(e.name)) { rmSync(path, { recursive: true, force: true }); console.log(`[stage] removed ${path.slice(STAGE.length + 1)}`); }
    else if (e.isDirectory()) prune(path);
  }
};
prune(resolve(STAGE, "node_modules"));

console.log(`[stage] ready: ${STAGE} (Electron ${electronVersion})`);
