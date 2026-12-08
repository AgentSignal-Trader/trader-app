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
 *
 * Since 2026-12-07 the owner can put wallet keys behind Touch ID (see
 * "Fingerprint protection" below): then a program running as this user gets
 * nothing usable from the Keychain without the owner's finger.
 */

import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { fileURLToPath } from "url";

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

// ── Fingerprint (Touch ID) protection for wallet keys ────────────────────────
//
// Off until the owner turns it on in Settings → Wallets. When on, a wallet key
// is stored sealed: encrypted to a key that lives in this Mac's Secure Enclave
// and answers only to a fingerprint (native/enclave). The Keychain then holds
// nothing a program can use without the owner's finger.
//
//   wallet:<id>                       opened with ONE touch for all of them, then
//                                     kept in this process's memory until it quits
//                                     (an Automated wallet must sign with nobody there)
//   cosmos:/bitcoin:/solana:<id>      always Manual: a touch when one is used,
//                                     remembered for BRIEF_MS so the steps of one
//                                     action do not each ask
//   vault-pass:<id>                   a Fast Vault's password kept for unattended
//                                     signing (vaults.mjs): opened with the wallet
//                                     keys, by the same touch
//   vault-touch:<id>                  a Fast Vault's password kept so the owner
//                                     touches instead of typing it: a touch per
//                                     use, like a Cosmos key. Never stored plainly.
//
// A cancelled or unanswered prompt for the wallet keys locks them: nothing asks
// again by itself (a scheduler must not put a prompt up every few minutes).
// unlockKeys() is the owner's way back. While locked getSecret throws
// SecretLockedError for a sealed wallet key.
//
// What it does not do: once a key is opened it is in this process's memory.
// The older single vault's password (vultisig-pass) and exchange keys are not sealed.
const SEALED = "enclave:v1:";
const ENCLAVE_KEY = "enclave-key";
const BRIEF_MS = 2 * 60_000;
const PROMPT_TIMEOUT_MS = 120_000;
const isSessionName = n => /^(wallet|vault-pass):/.test(n);
const isPerUseName = n => /^(cosmos|bitcoin|solana|vault-touch):/.test(n);
/** A secret that only ever exists sealed: it is refused while protection is off and deleted, not unsealed, when it is turned off. */
const isTouchOnlyName = n => /^vault-touch:/.test(n);
/** True for the secrets fingerprint protection covers: wallet keys of every kind and Fast Vault passwords. */
export const isWalletKeyName = n => isSessionName(n) || isPerUseName(n);

export class SecretLockedError extends Error {
  constructor(message, code = "keys_locked") { super(message); this.name = "SecretLockedError"; this.code = code; }
}

const HELPER = process.env.TRADER_ENCLAVE_HELPER || fileURLToPath(new URL("./native/enclave/agentsignal-keys", import.meta.url));

function helper(command, input, timeout = 15_000) {
  const r = spawnSync(HELPER, [command], { input: input ? JSON.stringify(input) : "", encoding: "utf8", timeout });
  if (r.error?.code === "ETIMEDOUT") return { ok: false, code: "cancelled", error: "No fingerprint was given in time" };
  if (r.error) return { ok: false, code: "helper", error: `The fingerprint helper could not be run: ${r.error.message}` };
  try { return JSON.parse(r.stdout); } catch { return { ok: false, code: "helper", error: `The fingerprint helper gave no answer (exit ${r.status})` }; }
}

/** The Secure Enclave, through the helper program. Tests put a stand-in here. */
let enclave = {
  available() { return process.platform === "darwin" && existsSync(HELPER) && helper("available").available === true; },
  create() { const r = helper("create"); if (!r.ok) throw new Error(r.error); return { key: r.key, public: r.public }; },
  seal(pub, secret) { const r = helper("seal", { public: pub, secret }); if (!r.ok) throw new Error(r.error); return r.sealed; },
  /** { name: sealed } → { name: secret }, one prompt. Throws SecretLockedError("…", "touch_cancelled") when the owner does not touch. */
  open(key, items, reason) {
    const r = helper("open", { key, items, reason }, PROMPT_TIMEOUT_MS);
    if (r.ok) return r.secrets;
    if (r.code === "cancelled" || r.code === "no_ui") throw new SecretLockedError("Touch ID was not given, so the key stays locked.", "touch_cancelled");
    throw new Error(`The Secure Enclave could not open the key: ${r.error}`);
  },
};

// Tests never reach the real Secure Enclave: a test that wants one puts a stand-in here.
if (process.env.TRADER_SECRET_STORE === "memory") {
  const none = () => { throw new Error("No Secure Enclave in tests: use _setEnclaveForTests"); };
  enclave = { available: () => false, create: none, seal: none, open: none };
}

let enclaveKey;                      // undefined = not looked up yet; null = protection is off
function enclaveKeyNow() {
  if (enclaveKey !== undefined) return enclaveKey;
  const raw = store.get(ENCLAVE_KEY);
  try { enclaveKey = raw ? JSON.parse(raw) : null; } catch { throw new Error("The fingerprint key record in the Keychain cannot be read."); }
  return enclaveKey;
}

let locked = false;
const brief = new Map();             // per-use keys: name → { value, until }
const sealedOf = stored => (typeof stored === "string" && stored.startsWith(SEALED) ? stored.slice(SEALED.length) : null);
const reasonFor = name => isTouchOnlyName(name) ? "sign with your Vultisig Fast Vault"
  : isPerUseName(name) ? `use the key of a ${{ cosmos: "Cosmos", bitcoin: "Bitcoin", solana: "Solana" }[name.split(":")[0]]} wallet`
  : "unlock the wallet keys for AgentSignal Trader";

function openSealed(items, reason) {
  const k = enclaveKeyNow();
  if (!k) throw new Error("A key is stored for fingerprint use, but this Mac's fingerprint key record is gone. Add the key again from your backup.");
  const out = enclave.open(k.key, items, reason);
  for (const name of Object.keys(items)) if (typeof out?.[name] !== "string" || !out[name]) throw new Error("The Secure Enclave did not return the key.");
  return out;
}

/** Which store is in use: "keychain", "memory" or "none". */
export const secretStoreKind = () => store.kind;

export function getSecret(name) {
  if (cache.has(name)) return cache.get(name);
  const b = brief.get(name);
  if (b) { if (b.until > Date.now()) return b.value; brief.delete(name); }
  const stored = store.get(name);
  if (stored == null) return null;                             // a miss is not cached: it may be written later
  const sealed = sealedOf(stored);
  if (sealed == null) { cache.set(name, stored); return stored; }
  if (isPerUseName(name)) {
    const value = openSealed({ [name]: sealed }, reasonFor(name))[name];
    brief.set(name, { value, until: Date.now() + BRIEF_MS });
    return value;
  }
  if (locked) throw new SecretLockedError("Wallet keys are locked. Unlock them with your fingerprint in Settings → Wallets.");
  try {
    const value = openSealed({ [name]: sealed }, reasonFor(name))[name];
    cache.set(name, value);
    return value;
  } catch (e) {
    if (e instanceof SecretLockedError) locked = true;
    throw e;
  }
}

/**
 * Open every sealed wallet key among `names` with one prompt, so a list of
 * wallets costs one touch and not one each. Names already open, not sealed or
 * not there cost nothing. Throws SecretLockedError while locked or when the
 * prompt is not answered.
 */
export function primeSecrets(names) {
  const items = {};
  for (const name of names) {
    if (!isSessionName(name) || cache.has(name)) continue;
    const stored = store.get(name);
    if (stored == null) continue;
    const sealed = sealedOf(stored);
    if (sealed == null) cache.set(name, stored); else items[name] = sealed;
  }
  if (!Object.keys(items).length) return 0;
  if (locked) throw new SecretLockedError("Wallet keys are locked. Unlock them with your fingerprint in Settings → Wallets.");
  try {
    const out = openSealed(items, reasonFor("wallet:"));
    for (const [name, value] of Object.entries(out)) cache.set(name, value);
    return Object.keys(items).length;
  } catch (e) {
    if (e instanceof SecretLockedError) locked = true;
    throw e;
  }
}

/** The owner asked: forget that a prompt went unanswered and ask again. */
export function unlockKeys(names) {
  locked = false;
  return primeSecrets(names);
}

/** Ask the store itself, past the in-memory copy. Used to check a key really is there before its file copy is removed. A sealed key asks for the fingerprint. */
export function readSecretFresh(name) {
  const stored = store.get(name) ?? null;
  const sealed = sealedOf(stored);
  return sealed == null ? stored : openSealed({ [name]: sealed }, reasonFor(name))[name];
}

/** Is something stored under this name? Never asks for a fingerprint. */
export function hasSecret(name) {
  if (cache.has(name) || brief.has(name)) return true;
  const stored = store.get(name);
  if (stored == null) return false;
  if (sealedOf(stored) == null) cache.set(name, stored);
  return true;
}

function remember(name, value, sealed) {
  cache.delete(name); brief.delete(name);
  if (sealed && isPerUseName(name)) brief.set(name, { value, until: Date.now() + BRIEF_MS });
  else cache.set(name, value);
}

export function setSecret(name, value) {
  assertStorable(name, value);
  if (value.startsWith(SEALED)) throw new Error("That value cannot be stored");
  const k = isWalletKeyName(name) ? enclaveKeyNow() : null;
  if (isTouchOnlyName(name) && !k) throw new Error("Turn on fingerprint protection first (Settings → Wallets).");
  // With fingerprint protection on, a wallet key is sealed before it is stored.
  // Sealing uses the public half only, so adding a key asks for no touch.
  const stored = k ? SEALED + enclave.seal(k.public, value) : value;
  store.set(name, stored);
  // Read it back: a write that silently stored something else must not be trusted with a key.
  cache.delete(name); brief.delete(name);
  const check = store.get(name);
  if (check !== stored) {
    try { store.delete(name); } catch {}
    throw new Error("The Keychain did not return what was stored. Nothing was saved.");
  }
  remember(name, value, !!k);
}

export function deleteSecret(name) {
  store.delete(name);
  cache.delete(name); brief.delete(name);
}

/** For Settings: can this Mac do it, is it on, are the wallet keys locked right now. */
export function fingerprintState() {
  let on = false, error = null;
  try { on = !!enclaveKeyNow(); } catch (e) { error = e.message; }
  let supported = false;
  try { supported = store.kind !== "none" && enclave.available(); } catch {}
  return { supported, on, locked: on && locked, error };
}

/** How each of these names is stored now: "sealed", "plain" or "missing". Reads only, no prompt. */
export function storageOf(names) {
  return Object.fromEntries(names.map(name => {
    const stored = store.get(name);
    return [name, stored == null ? "missing" : sealedOf(stored) != null ? "sealed" : "plain"];
  }));
}

/**
 * Turn fingerprint protection on for these names (every wallet key the app
 * holds). Order of work, so a failure at any point loses nothing:
 *   1. make the Secure Enclave key (or use the one already there)
 *   2. seal each key that is still stored plainly, in memory
 *   3. ONE touch: open every sealed copy and compare it with the original
 *   4. only then store the fingerprint key record and replace each plain item
 * A cancelled touch changes nothing. A failed write puts back what it replaced.
 */
export function sealSecrets(names) {
  if (store.kind === "none") throw new Error("This computer has no Keychain.");
  if (!enclave.available()) throw new Error("Touch ID with a Secure Enclave is not available on this Mac.");
  const existing = enclaveKeyNow();
  const k = existing ?? enclave.create();
  const plain = {};
  for (const name of names) {
    if (!isWalletKeyName(name)) throw new Error(`"${name}" is not a wallet key`);
    const stored = store.get(name);
    if (stored != null && sealedOf(stored) == null) plain[name] = stored;
  }
  const sealed = Object.fromEntries(Object.entries(plain).map(([name, value]) => [name, enclave.seal(k.public, value)]));
  // The proof. With nothing to seal, a fixed sentence still proves the new key answers to this finger.
  const proof = Object.keys(sealed).length ? sealed : { "wallet:proof": enclave.seal(k.public, "fingerprint check") };
  const expect = Object.keys(sealed).length ? plain : { "wallet:proof": "fingerprint check" };
  const opened = enclave.open(k.key, proof, "turn on fingerprint protection for your wallet keys");
  for (const name of Object.keys(proof)) {
    if (opened?.[name] !== expect[name]) throw new Error("A sealed key did not open to the same key. Nothing was changed.");
  }
  if (!existing) {
    store.set(ENCLAVE_KEY, JSON.stringify(k));
    if (store.get(ENCLAVE_KEY) !== JSON.stringify(k)) { try { store.delete(ENCLAVE_KEY); } catch {} throw new Error("The Keychain did not keep the fingerprint key record. Nothing was changed."); }
    enclaveKey = k;
  }
  const done = [];
  try {
    for (const [name, value] of Object.entries(sealed)) {
      store.set(name, SEALED + value);
      done.push(name);
      if (store.get(name) !== SEALED + value) throw new Error(`The Keychain did not keep the sealed copy of ${name}.`);
    }
  } catch (e) {
    for (const name of done) { try { store.set(name, plain[name]); } catch {} }
    if (!existing) { try { store.delete(ENCLAVE_KEY); } catch {} enclaveKey = null; }
    throw new Error(`${e.message} The keys were put back as they were.`);
  }
  for (const [name, value] of Object.entries(plain)) remember(name, value, true);
  locked = false;
  return { sealed: Object.keys(sealed).length, created: !existing };
}

/**
 * Turn it off: ONE touch opens every sealed key among these names, each is
 * stored plainly again and read back, and the fingerprint key record is removed
 * only when none of them is left sealed.
 */
export function unsealSecrets(names) {
  const k = enclaveKeyNow();
  if (!k) return { unsealed: 0 };
  const items = {};
  for (const name of names) {
    const sealed = isTouchOnlyName(name) ? null : sealedOf(store.get(name));
    if (sealed != null) items[name] = sealed;
  }
  const opened = Object.keys(items).length ? openSealed(items, "turn off fingerprint protection for your wallet keys") : {};
  // A password kept only for Touch ID is not handed back to the plain Keychain: it is deleted.
  for (const name of names) if (isTouchOnlyName(name)) { try { store.delete(name); } catch {} cache.delete(name); brief.delete(name); }
  for (const [name, value] of Object.entries(opened)) {
    store.set(name, value);
    if (store.get(name) !== value) { store.set(name, SEALED + items[name]); throw new Error(`The Keychain did not keep ${name}. It was left sealed, and protection stays on.`); }
    remember(name, value, false);
  }
  store.delete(ENCLAVE_KEY);
  enclaveKey = null; locked = false; brief.clear();
  return { unsealed: Object.keys(opened).length };
}

/** Names for the secrets this app keeps. */
export const walletSecret = walletId => `wallet:${walletId}`;
export const cosmosSecret = walletId => `cosmos:${walletId}`;
export const bitcoinSecret = walletId => `bitcoin:${walletId}`;
export const solanaSecret = walletId => `solana:${walletId}`;
/** A Fast Vault's password, kept only when the owner allowed unattended signing with that vault (vaults.mjs). */
export const vaultSecret = vaultId => `vault-pass:${vaultId}`;
/** A Fast Vault's password kept behind Touch ID so the owner touches instead of typing it. Does not allow unattended signing. */
export const vaultTouchSecret = vaultId => `vault-touch:${vaultId}`;
export const VAULT_PASSWORD = "vultisig-pass";

/** Tests only: start again with an empty in-memory store. */
export function _resetSecretsForTests() {
  if (process.env.TRADER_SECRET_STORE !== "memory") throw new Error("_resetSecretsForTests is for the memory store only");
  store = memoryStore();
  cache.clear(); brief.clear();
  enclaveKey = undefined; locked = false;
  return store;
}

/** Tests only: a stand-in for the Secure Enclave ({ available, create, seal, open }). */
export function _setEnclaveForTests(fake) {
  if (process.env.TRADER_SECRET_STORE !== "memory") throw new Error("_setEnclaveForTests is for the memory store only");
  enclave = fake;
  enclaveKey = undefined; locked = false; brief.clear();
}
