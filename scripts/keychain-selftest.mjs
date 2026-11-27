/**
 * scripts/keychain-selftest.mjs — check that this Mac's Keychain stores and
 * returns secrets exactly, using throwaway values under a separate service name.
 * It never reads or writes the app's real secrets, and removes what it wrote.
 *
 *   node scripts/keychain-selftest.mjs
 */
import { spawnSync } from "child_process";

process.env.TRADER_KEYCHAIN_SERVICE = "AgentSignal Trader selftest";
delete process.env.TRADER_SECRET_STORE;
const s = await import("../secrets.mjs");

if (s.secretStoreKind() !== "keychain") {
  console.log(`No Keychain on this computer (store: ${s.secretStoreKind()}). Nothing to test.`);
  process.exit(0);
}

const samples = {
  "selftest:hex": "0x" + "ab".repeat(32),
  "selftest:awkward": "p@ss \"word\" with \\ back\\slash and $dollar `tick` 'single' ünï 密码",
  "selftest:long": "x".repeat(3000),
};
let ok = true;
for (const [name, value] of Object.entries(samples)) {
  let line = `${name}: `;
  try {
    s.setSecret(name, value);
    // Read it back in a separate process, the way the next app start would.
    const fresh = spawnSync(process.execPath, ["--input-type=module", "-e",
      `const s = await import(${JSON.stringify(new URL("../secrets.mjs", import.meta.url).href)}); process.stdout.write(JSON.stringify(s.getSecret(${JSON.stringify(name)})));`],
      { encoding: "utf8", env: process.env });
    const same = fresh.status === 0 && JSON.parse(fresh.stdout) === value;
    line += same ? "stored and read back identical" : "DIFFERENT when read back";
    ok = ok && same;
  } catch (e) {
    line += `FAILED: ${e.message}`;
    ok = false;
  } finally {
    try { s.deleteSecret(name); } catch {}
  }
  const gone = spawnSync("/usr/bin/security", ["find-generic-password", "-s", process.env.TRADER_KEYCHAIN_SERVICE, "-a", name]).status === 44;
  console.log(line + (gone ? "; removed" : "; NOT REMOVED"));
  ok = ok && gone;
}
console.log(ok ? "Keychain self-test passed." : "Keychain self-test FAILED.");
process.exit(ok ? 0 : 1);
