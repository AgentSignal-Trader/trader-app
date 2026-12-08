#!/usr/bin/env node
/**
 * scripts/release-mac.mjs — the .dmg to give to other people.
 *
 *   npm run app:dmg              signed (Developer ID), notarised and stapled; one for Apple Silicon, one for Intel
 *   npm run app:dmg -- --unsigned   packaging test only: macOS will block it on another Mac
 *
 * Needs, once: a "Developer ID Application" certificate in the Keychain, and notary credentials
 * saved with `xcrun notarytool store-credentials agentsignal-notary` (or NOTARY_PROFILE=<name>).
 * Output goes to dist/release/. The app in dist/mac-arm64 that the owner runs is not touched.
 */
import { execFileSync } from "child_process";
import { readFileSync, writeFileSync, readdirSync, rmSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(ROOT, "dist", "release");
// Both chips by default; -- --arch=arm64 or --arch=x64 builds one.
const only = process.argv.find(a => a.startsWith("--arch="))?.slice(7);
const ARCHES = only ? [only] : ["arm64", "x64"];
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
  // Building one chip keeps the other's image
  if (!only) rmSync(OUT, { recursive: true, force: true });
  else for (const f of existsSync(OUT) ? readdirSync(OUT) : []) if (f.includes(`-${only}.`)) rmSync(resolve(OUT, f), { force: true });
  for (const arch of ARCHES) build(arch);
} finally {
  // Put the stage back, so the next app:dev or app:build uses this folder's data again
  run("node", ["scripts/stage-app.mjs"]);
}

function build(arch) {
  const STAGE = resolve(ROOT, arch === "x64" ? ".app-stage-x64" : ".app-stage");
  // --release: no folder of this machine is written into the app
  run("node", ["scripts/stage-app.mjs", "--release", `--arch=${arch}`]);
  const config = JSON.parse(readFileSync(resolve(STAGE, "electron-builder.json"), "utf8"));
  config.directories = { output: "../dist/release" };
  config.artifactName = "AgentSignal-Trader-${version}-${arch}.${ext}";
  config.mac = { ...config.mac, target: "dmg", ...(unsigned
    ? { identity: null, notarize: false }
    : { identity: undefined, hardenedRuntime: true, notarize: true, entitlements: resolve(ROOT, "scripts/entitlements.mac.plist"), entitlementsInherit: resolve(ROOT, "scripts/entitlements.mac.plist") }) };
  config.files.push("!electron-builder.release.json");
  writeFileSync(resolve(STAGE, "electron-builder.release.json"), JSON.stringify(config, null, 2));

  run("node_modules/.bin/electron-builder", ["--projectDir", STAGE, "--config", "electron-builder.release.json", "--mac", "dmg", `--${arch}`],
    { env: { ...process.env, ...(unsigned ? { CSC_IDENTITY_AUTO_DISCOVERY: "false" } : { APPLE_KEYCHAIN_PROFILE: profile }) } });

  const dmg = readdirSync(OUT).find(f => f.endsWith(`-${arch}.dmg`));
  if (!dmg) stop(`No ${arch} .dmg was produced.`);
  const path = resolve(OUT, dmg);
  if (!unsigned) {
    // electron-builder notarises the app; the disk image around it is done here
    run("xcrun", ["notarytool", "submit", path, "--keychain-profile", profile, "--wait"]);
    run("xcrun", ["stapler", "staple", path]);
    run("spctl", ["--assess", "--type", "execute", "--verbose", resolve(OUT, arch === "x64" ? "mac" : "mac-arm64", "AgentSignal Trader.app")]);
    run("xcrun", ["stapler", "validate", path]);
  }
  console.log(`[release] ${unsigned ? "UNSIGNED test image" : "ready"}: ${path}`);
}
