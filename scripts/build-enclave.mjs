// Builds native/enclave/agentsignal-keys, the small program that seals wallet
// keys with this Mac's Secure Enclave and Touch ID (see secrets.mjs).
// Needs Apple's command line tools (swiftc). Does nothing on other systems.
// Rebuilds only when main.swift is newer than the program.
import { execFileSync } from "child_process";
import { existsSync, statSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "native", "enclave");
const SRC = resolve(DIR, "main.swift");
const OUT = resolve(DIR, "agentsignal-keys");

export function buildEnclave({ quiet = false } = {}) {
  if (process.platform !== "darwin") { if (!quiet) console.log("[enclave] not a Mac: skipped"); return null; }
  if (existsSync(OUT) && statSync(OUT).mtimeMs >= statSync(SRC).mtimeMs) { if (!quiet) console.log("[enclave] up to date"); return OUT; }
  try {
    execFileSync("swiftc", ["-O", SRC, "-o", OUT], { stdio: "inherit" });
  } catch (e) {
    console.warn(`[enclave] could not build the fingerprint helper (${e.message}). Touch ID protection will not be offered.`);
    return null;
  }
  console.log(`[enclave] built ${OUT}`);
  return OUT;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) buildEnclave();
