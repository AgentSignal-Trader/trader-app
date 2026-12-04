#!/usr/bin/env node
/**
 * scripts/release-mac.mjs — the .dmg to give to other people.
 *
 *   npm run app:dmg              signed (Developer ID), notarised and stapled
 *   npm run app:dmg -- --unsigned   packaging test only: macOS will block it on another Mac
 *
 * Needs, once: a "Developer ID Application" certificate in the Keychain, and notary credentials
 * saved with `xcrun notarytool store-credentials agentsignal-notary` (or NOTARY_PROFILE=<name>).
 * Output goes to dist/release/. The app in dist/mac-arm64 that the owner runs is not touched.
 */
import { execFileSync } from "child_process";
import { readFileSync, writeFileSync, readdirSync, rmSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STAGE = resolve(ROOT, ".app-stage"), OUT = resolve(ROOT, "dist", "release");
const unsigned = process.argv.includes("--unsigned");
const profile = process.env.NOTARY_PROFILE || "agentsignal-notary";
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...options });
const stop = message => { console.error(`[release] ${message}`); process.exit(1); };

if (!unsigned) {
  const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"]).toString();
  if (!identities.includes("Developer ID Application")) stop('No "Developer ID Application" certificate in the Keychain.');
  try { execFileSync("xcrun", ["notarytool", "history", "--keychain-profile", profile], { stdio: "ignore" }); }
  catch { stop(`No working notary credentials named "${profile}". Run: xcrun notarytool store-credentials ${profile}`); }
}

try {
  // --release: no folder of this machine is written into the app
  run("node", ["scripts/stage-app.mjs", "--release"]);
  const config = JSON.parse(readFileSync(resolve(STAGE, "electron-builder.json"), "utf8"));
  config.directories = { output: "../dist/release" };
  config.artifactName = "AgentSignal-Trader-${version}-${arch}.${ext}";
  config.mac = { ...config.mac, target: "dmg", ...(unsigned
    ? { identity: null, notarize: false }
    : { identity: undefined, hardenedRuntime: true, notarize: true, entitlements: resolve(ROOT, "scripts/entitlements.mac.plist"), entitlementsInherit: resolve(ROOT, "scripts/entitlements.mac.plist") }) };
  writeFileSync(resolve(STAGE, "electron-builder.release.json"), JSON.stringify(config, null, 2));
  config.files.push("!electron-builder.release.json");
  writeFileSync(resolve(STAGE, "electron-builder.release.json"), JSON.stringify(config, null, 2));

  rmSync(OUT, { recursive: true, force: true });
  run("node_modules/.bin/electron-builder", ["--projectDir", ".app-stage", "--config", "electron-builder.release.json", "--mac", "dmg", "--arm64"],
    { env: { ...process.env, ...(unsigned ? { CSC_IDENTITY_AUTO_DISCOVERY: "false" } : { APPLE_KEYCHAIN_PROFILE: profile }) } });

  const dmg = readdirSync(OUT).find(f => f.endsWith(".dmg"));
  if (!dmg) stop("No .dmg was produced.");
  const path = resolve(OUT, dmg);
  if (!unsigned) {
    // electron-builder notarises the app; the disk image around it is done here
    run("xcrun", ["notarytool", "submit", path, "--keychain-profile", profile, "--wait"]);
    run("xcrun", ["stapler", "staple", path]);
    run("spctl", ["--assess", "--type", "execute", "--verbose", resolve(OUT, "mac-arm64", "AgentSignal Trader.app")]);
    run("xcrun", ["stapler", "validate", path]);
  }
  console.log(`[release] ${unsigned ? "UNSIGNED test image" : "ready"}: ${path}`);
} finally {
  // Put the stage back, so the next app:dev or app:build uses this folder's data again
  run("node", ["scripts/stage-app.mjs"]);
}
