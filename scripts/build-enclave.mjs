// Builds native/enclave/agentsignal-keys, the small program that seals wallet
// keys with this Mac's Secure Enclave and Touch ID (see secrets.mjs).
// Needs Apple's command line tools (swiftc). Does nothing on other systems.
// Rebuilds only when main.swift is newer than the program.
import { execFileSync } from "child_process";
import { existsSync, statSync, rmSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "native", "enclave");
const SRC = resolve(DIR, "main.swift");
const OUT = resolve(DIR, "agentsignal-keys");
const MIN_MACOS = "13.0";   // the app's own minimum (LSMinimumSystemVersion)

export function buildEnclave({ quiet = false } = {}) {
  if (process.platform !== "darwin") { if (!quiet) console.log("[enclave] not a Mac: skipped"); return null; }
  const newest = Math.max(statSync(SRC).mtimeMs, statSync(fileURLToPath(import.meta.url)).mtimeMs);
  if (existsSync(OUT) && statSync(OUT).mtimeMs >= newest) { if (!quiet) console.log("[enclave] up to date"); return OUT; }
  const parts = ["arm64", "x86_64"].map(arch => ({ arch, path: `${OUT}.${arch}` }));
  try {
    // One program for both chips. Without -target it only runs on the macOS it was built on or newer.
    for (const p of parts) execFileSync("swiftc", ["-O", "-target", `${p.arch}-apple-macos${MIN_MACOS}`, SRC, "-o", p.path], { stdio: "inherit" });
    execFileSync("lipo", ["-create", ...parts.map(p => p.path), "-output", OUT], { stdio: "inherit" });
  } catch (e) {
    console.warn(`[enclave] could not build the fingerprint helper (${e.message}). Touch ID protection will not be offered.`);
    return null;
  } finally {
    for (const p of parts) rmSync(p.path, { force: true });
  }
  console.log(`[enclave] built ${OUT}`);
  return OUT;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) buildEnclave();
