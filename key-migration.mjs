/**
 * key-migration.mjs — get wallet keys and the vault password out of files.
 *
 * Before: every wallet key sat in `data/trader.db` (table `wallets`, column
 * `key`), a copy of the trading key sat in `.env` (AGENT_PRIVATE_KEY), and the
 * Vultisig vault password sat in `.env` (VULTISIG_PASS). Anything that could
 * read those files, including a backup of them, had the keys.
 *
 * After: they are in the macOS Keychain (secrets.mjs). The database holds a
 * marker, and `.env` holds neither line.
 *
 * The move is run by the owner from Settings, never automatically, and it never
 * removes a key from a file until the Keychain copy has been read back from the
 * Keychain and shown to give the same address. If anything does not match,
 * nothing is removed and what this run wrote to the Keychain is taken out again.
 * Safe to run twice.
 *
 * Until it is run, the app reads what is still in files, so nothing stops
 * working between an update and pressing the button. New keys never go into a
 * file on a Mac (db.mjs `storeKey`, `saveVaultPassword` below).
 *
 * What this protects against: copies of the files. It does not stop a program
 * running as this user from asking the Keychain.
 */

import { readFileSync, writeFileSync, renameSync, readdirSync, statSync, chmodSync } from "fs";
import { resolve } from "path";
import { privateKeyToAccount } from "viem/accounts";
import { ENV_PATH, DATA_DIR, HOME } from "./paths.mjs";
import {
  getSecret, setSecret, deleteSecret, readSecretFresh, walletSecret, VAULT_PASSWORD, secretStoreKind,
  fingerprintState, storageOf, sealSecrets, unsealSecrets, unlockKeys,
} from "./secrets.mjs";
import {
  KEY_IN_KEYCHAIN, keysGoToKeychain, listWalletRowsRaw, listWallets, markWalletKeyInKeychain,
  insertWallet, getTradingWallet, setTradingWallet, compactDatabase, walletKeySecretNames, resolveAlert,
} from "./db.mjs";

/** Lines of `.env` that hold a secret this module moves. */
export const SECRET_ENV_NAMES = ["AGENT_PRIVATE_KEY", "VULTISIG_PASS"];

// ── The .env file ────────────────────────────────────────────────────────────

const readEnvFile = () => { try { return readFileSync(ENV_PATH, "utf8"); } catch { return ""; } };

export function envFileValue(name) {
  const m = readEnvFile().match(new RegExp(`^${name}=(.*)$`, "m"));
  const v = m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  return v || null;
}

/** Take whole lines out of `.env`, and out of this process's environment. Returns the names that were there. */
export function removeEnvLines(names) {
  const src = readEnvFile();
  const gone = [];
  const kept = src.split("\n").filter(line => {
    const hit = names.find(n => line.startsWith(n + "="));
    if (hit) gone.push(hit);
    return !hit;
  });
  if (gone.length) {
    const tmp = ENV_PATH + ".tmp";
    writeFileSync(tmp, kept.join("\n"), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, ENV_PATH);                       // replace in one step: never a half-written file
    try { chmodSync(ENV_PATH, 0o600); } catch {}
  }
  for (const n of names) delete process.env[n];
  return [...new Set(gone)];
}

// ── The vault password ───────────────────────────────────────────────────────

/** The Vultisig vault password: from the Keychain, or from `.env` if it has not been moved yet. */
export function vaultPassword() {
  return getSecret(VAULT_PASSWORD) ?? envFileValue("VULTISIG_PASS") ?? null;
}

/** Store a vault password. On a Mac it goes to the Keychain and never into `.env`. Returns where it went. */
export function saveVaultPassword(password) {
  if (!keysGoToKeychain()) return "env";            // no Keychain here: the caller writes `.env`, as before
  const there = getSecret(VAULT_PASSWORD);
  if (there !== password) {
    if (there) deleteSecret(VAULT_PASSWORD);
    setSecret(VAULT_PASSWORD, password);
  }
  removeEnvLines(["VULTISIG_PASS"]);
  return "keychain";
}

// ── What is where ────────────────────────────────────────────────────────────

const addressOf = key => { try { return privateKeyToAccount(key).address.toLowerCase(); } catch { return null; } };

/** Nothing secret in the answer: names, addresses and where each key is held. */
export function migrationStatus() {
  const rows = listWalletRowsRaw();
  const hydrated = new Map(listWallets().map(w => [w.id, w]));
  const wallets = rows.map(r => {
    const w = hydrated.get(r.id);
    const inFile = r.key !== KEY_IN_KEYCHAIN;
    return {
      id: r.id, name: r.name, address: w?.key ? addressOf(w.key) : null,
      trading_only_for: r.hl_account ?? null,
      where: inFile ? "file" : w?.key_locked ? "locked" : w?.key_missing ? "missing" : "keychain",
    };
  });
  const envKey = envFileValue("AGENT_PRIVATE_KEY");
  const envAddr = envKey ? addressOf(envKey) : null;
  const envCopyOf = envKey ? wallets.find(w => w.address && w.address === envAddr)?.name ?? null : null;
  const envPass = envFileValue("VULTISIG_PASS");
  const inFiles = wallets.filter(w => w.where === "file").length;
  return {
    store: secretStoreKind(),
    can_move: keysGoToKeychain(),
    wallets,
    env_key: !!envKey,
    env_key_address: envAddr,
    env_key_copy_of: envCopyOf,            // null with env_key true: a key that is in no wallet row
    env_password: !!envPass,
    password_in_keychain: getSecret(VAULT_PASSWORD) != null,
    in_files: inFiles + (envKey ? 1 : 0) + (envPass ? 1 : 0),
    missing: wallets.filter(w => w.where === "missing").map(w => w.name),
    clean: inFiles === 0 && !envKey && !envPass,
  };
}

/**
 * Look for the given secrets in this app's own files. Returns the file names
 * that still contain one. Reads the app folder and its data folder, one level.
 */
export function filesHolding(secrets) {
  const needles = [...new Set(secrets.filter(Boolean).flatMap(s => [s, s.replace(/^0x/i, "")]))].filter(n => n.length >= 8);
  if (!needles.length) return [];
  const found = [];
  for (const dir of new Set([HOME, DATA_DIR])) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const path = resolve(dir, name);
      try {
        const st = statSync(path);
        if (!st.isFile() || st.size > 300 * 1024 * 1024) continue;
        const text = readFileSync(path).toString("latin1");
        if (needles.some(n => text.includes(n))) found.push(path);
      } catch {}
    }
  }
  return found;
}

// ── The move ─────────────────────────────────────────────────────────────────

/**
 * Move every file-held secret into the Keychain.
 *   1. Copy each one in, read it back from the Keychain itself, and check it
 *      gives the same address (or is the same password). Nothing removed yet.
 *   2. Only if every check passed: mark the database rows, take the lines out
 *      of `.env`, and rewrite the database file so the old values do not linger.
 *   3. Read everything again through the normal path and look through the app's
 *      files for any of the old values.
 */
export function moveKeysToKeychain() {
  if (!keysGoToKeychain()) throw new Error("This computer has no Keychain, so keys cannot be moved out of files here.");

  const rows = listWalletRowsRaw().filter(r => r.key !== KEY_IN_KEYCHAIN);
  const envKey = envFileValue("AGENT_PRIVATE_KEY");
  const envPass = envFileValue("VULTISIG_PASS");
  const oldSecrets = [...rows.map(r => r.key), envKey, envPass].filter(Boolean);
  const written = [];                      // Keychain names this run created, for undoing
  const expected = new Map();              // wallet id → address its key must give
  const undo = () => { for (const n of written) { try { deleteSecret(n); } catch {} } };

  // ── 1. Copy and check ──
  let adopt = null;                        // a key in `.env` that is in no wallet row
  try {
    for (const r of rows) {
      const addr = addressOf(r.key);
      if (!addr) throw new Error(`The stored key for wallet "${r.name}" is not a valid key.`);
      const name = walletSecret(r.id);
      const there = readSecretFresh(name);
      if (there && there !== r.key) throw new Error(`The Keychain already holds a different key under the name used for wallet "${r.name}".`);
      if (!there) { setSecret(name, r.key); written.push(name); }
      const back = readSecretFresh(name);
      if (!back || addressOf(back) !== addr) throw new Error(`The Keychain copy of wallet "${r.name}" does not give the same address.`);
      expected.set(r.id, addr);
    }

    if (envKey) {
      const addr = addressOf(envKey);
      if (!addr) throw new Error("AGENT_PRIVATE_KEY in .env is not a valid key. Fix or remove that line by hand, then try again.");
      const known = listWallets().some(w => w.key && addressOf(w.key) === addr);
      if (!known) adopt = { key: envKey, addr };
    }

    if (envPass) {
      const there = readSecretFresh(VAULT_PASSWORD);
      if (there && there !== envPass) throw new Error("The Keychain already holds a different vault password.");
      if (!there) { setSecret(VAULT_PASSWORD, envPass); written.push(VAULT_PASSWORD); }
      if (readSecretFresh(VAULT_PASSWORD) !== envPass) throw new Error("The Keychain copy of the vault password does not match.");
    }
  } catch (e) {
    undo();
    throw new Error(`${e.message} Nothing was removed from your files.`);
  }

  // ── 2. Remove from files ──
  // A key that only `.env` had is kept as a wallet (it goes straight to the Keychain), never dropped.
  let adopted = null;
  if (adopt) {
    const id = "wallet-env-" + adopt.addr.slice(2, 10);
    insertWallet({ id, name: "From .env file", key: adopt.key });
    expected.set(id, adopt.addr);
    // It was the signer of last resort: keep it signing if nothing else is chosen.
    if (!getTradingWallet() && process.env.VAULT_ACTIVE !== "true") setTradingWallet(id);
    adopted = { id, address: adopt.addr };
  }
  for (const r of rows) markWalletKeyInKeychain(r.id);
  const removedLines = removeEnvLines(SECRET_ENV_NAMES);
  compactDatabase();

  // ── 3. Check the result ──
  const after = listWallets();
  const wrong = [...expected].filter(([id, addr]) => addressOf(after.find(w => w.id === id)?.key ?? "") !== addr).map(([id]) => id);
  if (wrong.length) throw new Error(`After the move, ${wrong.length} wallet(s) did not read back correctly from the Keychain: ${wrong.join(", ")}. The Keychain copies were checked before anything was removed, so the keys are there; restart the app and look at Settings.`);
  const leftover = filesHolding(oldSecrets);

  return {
    moved: rows.map(r => ({ name: r.name, address: expected.get(r.id) })),
    adopted,
    password_moved: !!envPass,
    env_lines_removed: removedLines,
    leftover_files: leftover,
    status: migrationStatus(),
  };
}

// ── Fingerprint (Touch ID) protection ────────────────────────────────────────
//
// The owner's switch for what secrets.mjs describes under "Fingerprint
// protection". Like the move above it is run only from a button in Settings →
// Wallets, never automatically and never by an assistant on the owner's keys.
//
// If the fingerprints enrolled on this Mac change (one added or removed), the
// Secure Enclave key stops answering and every sealed key is unreadable for
// good. The owner's own backup of each wallet is then the only way back; the
// dialog says so before anything is sealed.

/** For Settings: can it be used here, is it on, and how each wallet key is stored. Reads only; never asks for a touch. */
export function fingerprintStatus() {
  const st = fingerprintState();
  const how = Object.values(storageOf(walletKeySecretNames()));
  return {
    ...st,
    keys: how.filter(h => h !== "missing").length,
    sealed: how.filter(h => h === "sealed").length,
    plain: how.filter(h => h === "plain").length,
    missing: how.filter(h => h === "missing").length,
    in_files: listWalletRowsRaw().filter(r => r.key !== KEY_IN_KEYCHAIN).length,
  };
}

/** Seal every wallet key behind the owner's fingerprint. One touch proves each sealed copy before a plain one is replaced. */
export function turnOnFingerprint() {
  if (listWalletRowsRaw().some(r => r.key !== KEY_IN_KEYCHAIN)) {
    throw new Error("Some wallet keys are still in this app's files. Move them to the Keychain first, then turn this on.");
  }
  const out = sealSecrets(walletKeySecretNames());
  resolveAlert("", "keys_locked");
  return { ...out, status: fingerprintStatus() };
}

/** Back to plain Keychain items. One touch. */
export function turnOffFingerprint() {
  const out = unsealSecrets(walletKeySecretNames());
  resolveAlert("", "keys_locked");
  return { ...out, status: fingerprintStatus() };
}

/** The owner asks to unlock after a prompt went unanswered. One touch. */
export function unlockWalletKeys() {
  const opened = unlockKeys(walletKeySecretNames());
  resolveAlert("", "keys_locked");
  return { opened, status: fingerprintStatus() };
}
