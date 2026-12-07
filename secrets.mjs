/**
 * secrets.mjs — the one place wallet keys and passwords are read and written.
 *
 * Secrets live in the macOS Keychain, not in `.env` or the database, so a copy
 * of this app's files (a backup, Time Machine, a synced folder) holds no key.
 * See security-plan.md.
 *
 *   getSecret(name)          → string | null
 *   setSecret(name, value)
 *   deleteSecret(name)
 *   hasSecret(name)
 *
 * Names in use: `wallet:<wallet id>` (a wallet's private key) and
 * `vultisig-pass` (the vault password).
 *
 * How it stores them: generic-password items written with the system `security`
 * tool, under one service name. That works the same from the desktop app, from
 * `npm run app:dev` and from the command line, with no native module to build.
 *
 * What this does and does not protect: it closes leaks through files. It does
 * not stop a program running as this user from asking the Keychain too.
 *
 * Reads are cached in memory for the life of the process: the Keychain is asked
 * once per secret, and a secret that is not there is asked for again next time.
 */

import { spawnSync } from "child_process";

const SECURITY = "/usr/bin/security";
const SERVICE = process.env.TRADER_KEYCHAIN_SERVICE || "AgentSignal Trader";

/** A secret must survive being written as one quoted argument. */
function assertStorable(name, value) {
  if (typeof name !== "string" || !/^[A-Za-z0-9:_.-]{1,120}$/.test(name)) throw new Error("Invalid secret name");
  if (typeof value !== "string" || !value.length) throw new Error("A secret must be a non-empty string");
  if (/[\r\n\0]/.test(value)) throw new Error("A secret cannot contain a line break");
  if (value.length > 4000) throw new Error("Secret is too long");
}

// ── The Keychain, through /usr/bin/security ─────────────────────────────────

const quote = v => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

// Values are stored base64-encoded behind a version tag. The `security` tool
// prints any password containing a non-ASCII character as hex, and its command
// parser has its own ideas about quotes and backslashes; plain base64 text
// passes through both unchanged, whatever the secret contains.
const TAG = "v1:";
const encode = value => TAG + Buffer.from(value, "utf8").toString("base64");
const decode = stored => (stored.startsWith(TAG) ? Buffer.from(stored.slice(TAG.length), "base64").toString("utf8") : stored);

const keychainStore = {
  kind: "keychain",
  get(name) {
    const r = spawnSync(SECURITY, ["find-generic-password", "-s", SERVICE, "-a", name, "-w"], { encoding: "utf8" });
    if (r.status === 0) return decode(r.stdout.replace(/\n$/, ""));
    if (r.status === 44) return null;                         // 44 = not found
    throw new Error(`Keychain read failed (${r.status}): ${(r.stderr || "").trim().split("\n").pop()}`);
  },
  set(name, value) {
    // Written through the tool's interactive mode on stdin, so the secret never
    // appears in a process's argument list (which any user can list with `ps`).
    const cmd = `add-generic-password -U -s ${quote(SERVICE)} -a ${quote(name)} -w ${quote(encode(value))}\n`;
    const r = spawnSync(SECURITY, ["-i"], { input: cmd, encoding: "utf8" });
    if (r.status !== 0 || /error|failed/i.test(r.stderr || "")) {
      throw new Error(`Keychain write failed: ${(r.stderr || "").trim().split("\n").pop() || `exit ${r.status}`}`);
    }
  },
  delete(name) {
    const r = spawnSync(SECURITY, ["delete-generic-password", "-s", SERVICE, "-a", name], { encoding: "utf8" });
    if (r.status !== 0 && r.status !== 44) throw new Error(`Keychain delete failed (${r.status})`);
  },
};

// ── In memory, for the tests ─────────────────────────────────────────────────

function memoryStore() {
  const map = new Map();
  return {
    kind: "memory",
    get: name => (map.has(name) ? map.get(name) : null),
    set: (name, value) => { map.set(name, value); },
    delete: name => { map.delete(name); },
    _map: map,
  };
}

/** No secure store on this machine. Reads find nothing; writes refuse. */
const noStore = {
  kind: "none",
  get: () => null,
  set: () => { throw new Error("This computer has no Keychain, so the key cannot be stored securely here."); },
  delete: () => {},
};

function pickStore() {
  if (process.env.TRADER_SECRET_STORE === "memory") return memoryStore();
  if (process.platform === "darwin") return keychainStore;
  return noStore;
}

let store = pickStore();
const cache = new Map();

/** Which store is in use: "keychain", "memory" or "none". */
export const secretStoreKind = () => store.kind;

export function getSecret(name) {
  if (cache.has(name)) return cache.get(name);
  const value = store.get(name);
  if (value != null) cache.set(name, value);                   // a miss is not cached: it may be written later
  return value ?? null;
}

/** Ask the store itself, past the in-memory copy. Used to check a key really is there before its file copy is removed. */
export function readSecretFresh(name) {
  return store.get(name) ?? null;
}

export function hasSecret(name) {
  return getSecret(name) != null;
}

export function setSecret(name, value) {
  assertStorable(name, value);
  store.set(name, value);
  // Read it back: a write that silently stored something else must not be trusted with a key.
  cache.delete(name);
  const check = store.get(name);
  if (check !== value) {
    try { store.delete(name); } catch {}
    throw new Error("The Keychain did not return what was stored. Nothing was saved.");
  }
  cache.set(name, value);
}

export function deleteSecret(name) {
  store.delete(name);
  cache.delete(name);
}

/** Names for the secrets this app keeps. */
export const walletSecret = walletId => `wallet:${walletId}`;
export const cosmosSecret = walletId => `cosmos:${walletId}`;
export const bitcoinSecret = walletId => `bitcoin:${walletId}`;
export const solanaSecret = walletId => `solana:${walletId}`;
/** A Fast Vault's password, kept only when the owner allowed unattended signing with that vault (vaults.mjs). */
export const vaultSecret = vaultId => `vault-pass:${vaultId}`;
export const VAULT_PASSWORD = "vultisig-pass";

/** Tests only: start again with an empty in-memory store. */
export function _resetSecretsForTests() {
  if (process.env.TRADER_SECRET_STORE !== "memory") throw new Error("_resetSecretsForTests is for the memory store only");
  store = memoryStore();
  cache.clear();
  return store;
}
