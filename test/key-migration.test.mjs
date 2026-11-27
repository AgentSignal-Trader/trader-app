import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve } from "path";
import Database from "better-sqlite3";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import "./helpers.mjs";

const db = await import("../db.mjs");
const secrets = await import("../secrets.mjs");
const paths = await import("../paths.mjs");
const {
  moveKeysToKeychain, migrationStatus, vaultPassword, saveVaultPassword, envFileValue, removeEnvLines, filesHolding,
} = await import("../key-migration.mjs");

const DB_FILE = resolve(paths.DATA_DIR, "trader.db");
const addr = key => privateKeyToAccount(key).address.toLowerCase();

/** A second connection to the same file, to write rows the way the app did before the Keychain. */
function legacyRow(id, name, key, trading = 0) {
  const raw = new Database(DB_FILE);
  raw.prepare("INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap) VALUES (?, ?, ?, ?, 1, 1)").run(id, name, key, trading);
  raw.close();
}
const rawKey = id => db.listWalletRowsRaw().find(r => r.id === id)?.key;
const inAnyFile = secret => [DB_FILE, DB_FILE + "-wal", paths.ENV_PATH].some(f => existsSync(f) && readFileSync(f).toString("latin1").includes(secret.replace(/^0x/, "")));

function fresh(env = "") {
  for (const w of db.listWalletRowsRaw()) db.deleteWallet(w.id);
  secrets._resetSecretsForTests();
  writeFileSync(paths.ENV_PATH, env);
  db.compactDatabase();
}

test("a new wallet's key goes to the Keychain; the database file holds only a marker", () => {
  fresh();
  const key = generatePrivateKey();
  db.insertWallet({ id: "w1", name: "One", key });
  db.setTradingWallet("w1");
  assert.equal(rawKey("w1"), db.KEY_IN_KEYCHAIN);
  assert.equal(db.getWallet("w1").key, key);                       // callers still read wallet.key
  assert.equal(db.getTradingWallet().key, key);
  assert.equal(db.listWallets()[0].key, key);
  assert.equal(secrets.getSecret(secrets.walletSecret("w1")), key);
  db.compactDatabase();
  assert.equal(inAnyFile(key), false);

  // The same id is never silently given a different key
  secrets.setSecret(secrets.walletSecret("w2"), generatePrivateKey());      // say, another install on this Mac
  assert.throws(() => db.insertWallet({ id: "w2", name: "Two", key }), /already holds a different key/);
  assert.equal(db.getWallet("w2"), null);

  db.deleteWallet("w1");
  assert.equal(secrets.getSecret(secrets.walletSecret("w1")), null);   // removing a wallet removes its key
});

test("a marker with no key behind it is reported, not handed out as a key", () => {
  fresh();
  db.insertWallet({ id: "lost", name: "Lost", key: generatePrivateKey() });
  secrets.deleteSecret(secrets.walletSecret("lost"));
  const w = db.getWallet("lost");
  assert.equal(w.key, null);
  assert.equal(w.key_missing, true);
  assert.deepEqual(migrationStatus().missing, ["Lost"]);
});

test("move: copied, checked, and only then removed from the database and .env", () => {
  const k1 = generatePrivateKey(), k2 = generatePrivateKey();
  fresh(`AGENT_PRIVATE_KEY=${k1}\nAGENT_SIGNAL_URL=https://agentsignal.app\nVULTISIG_PASS=correct horse\nVAULT_ACTIVE=false\n`);
  legacyRow("wallet-default", "Default", k1, 1);
  legacyRow("w-lbp", "LBP", k2);

  const before = migrationStatus();
  assert.equal(before.clean, false);
  assert.equal(before.in_files, 4);
  assert.equal(before.env_key_copy_of, "Default");
  assert.deepEqual(before.wallets.map(w => w.where), ["file", "file"]);
  assert.equal(db.getTradingWallet().key, k1);                     // still usable before the move
  assert.equal(vaultPassword(), "correct horse");
  assert.equal(JSON.stringify(before).includes(k1.slice(2)), false);   // the status never carries a key

  const out = moveKeysToKeychain();
  assert.deepEqual(out.moved, [{ name: "Default", address: addr(k1) }, { name: "LBP", address: addr(k2) }]);
  assert.equal(out.adopted, null);
  assert.equal(out.password_moved, true);
  assert.deepEqual(out.env_lines_removed.sort(), ["AGENT_PRIVATE_KEY", "VULTISIG_PASS"]);
  assert.deepEqual(out.leftover_files, []);
  assert.equal(out.status.clean, true);

  assert.equal(rawKey("wallet-default"), db.KEY_IN_KEYCHAIN);
  assert.equal(rawKey("w-lbp"), db.KEY_IN_KEYCHAIN);
  assert.equal(db.getTradingWallet().key, k1);                     // same signer as before
  assert.equal(db.getWallet("w-lbp").key, k2);
  assert.equal(vaultPassword(), "correct horse");
  assert.equal(readFileSync(paths.ENV_PATH, "utf8"), "AGENT_SIGNAL_URL=https://agentsignal.app\nVAULT_ACTIVE=false\n");
  assert.equal(inAnyFile(k1) || inAnyFile(k2) || inAnyFile("correct horse"), false);

  // Safe to run again
  const again = moveKeysToKeychain();
  assert.deepEqual(again.moved, []);
  assert.equal(again.status.clean, true);
  assert.equal(db.getTradingWallet().key, k1);
});

test("move: if a check fails, nothing is removed and this run's Keychain copies are taken out", () => {
  const k1 = generatePrivateKey(), k2 = generatePrivateKey();
  const env = `AGENT_PRIVATE_KEY=${k1}\nVULTISIG_PASS=pw\n`;
  fresh(env);
  legacyRow("a", "First", k1, 1);
  legacyRow("b", "Second", k2);
  secrets.setSecret(secrets.walletSecret("b"), generatePrivateKey());      // another install's key under the same name

  assert.throws(() => moveKeysToKeychain(), /different key under the name used for wallet "Second"\. Nothing was removed from your files\./);
  assert.equal(rawKey("a"), k1);
  assert.equal(rawKey("b"), k2);
  assert.equal(readFileSync(paths.ENV_PATH, "utf8"), env);
  assert.equal(secrets.readSecretFresh(secrets.walletSecret("a")), null);  // written by this run, then undone
  assert.notEqual(secrets.readSecretFresh(secrets.walletSecret("b")), null); // not ours: left alone
  assert.equal(db.getTradingWallet().key, k1);                             // the app still works from the files

  fresh("AGENT_PRIVATE_KEY=not-a-key\n");
  legacyRow("a", "First", k1, 1);
  assert.throws(() => moveKeysToKeychain(), /not a valid key.*Nothing was removed/);
  assert.equal(rawKey("a"), k1);
});

test("move: a key that only .env has is kept as a wallet, never dropped", () => {
  const orphan = generatePrivateKey();
  fresh(`AGENT_PRIVATE_KEY=${orphan}\n`);
  assert.equal(migrationStatus().env_key_copy_of, null);
  const out = moveKeysToKeychain();
  assert.equal(out.adopted.address, addr(orphan));
  assert.equal(db.getWallet(out.adopted.id).key, orphan);
  assert.equal(db.getTradingWallet().id, out.adopted.id);          // it was the only signer, so it stays the signer
  assert.equal(envFileValue("AGENT_PRIVATE_KEY"), null);
  assert.equal(inAnyFile(orphan), false);
});

test("a vault password set after the move never reaches .env", () => {
  fresh("VAULT_ACTIVE=false\n");
  assert.equal(saveVaultPassword("first"), "keychain");
  assert.equal(saveVaultPassword("second"), "keychain");           // changing it replaces the stored one
  assert.equal(vaultPassword(), "second");
  assert.equal(readFileSync(paths.ENV_PATH, "utf8"), "VAULT_ACTIVE=false\n");
});

test("removing .env lines leaves the rest alone, and files are searched for old keys", () => {
  const k = generatePrivateKey();
  fresh(`A=1\nAGENT_PRIVATE_KEY=${k}\n# note\nB=2\n`);
  process.env.AGENT_PRIVATE_KEY = k;
  assert.deepEqual(filesHolding([k]), [paths.ENV_PATH]);
  assert.deepEqual(removeEnvLines(["AGENT_PRIVATE_KEY", "VULTISIG_PASS"]), ["AGENT_PRIVATE_KEY"]);
  assert.equal(readFileSync(paths.ENV_PATH, "utf8"), "A=1\n# note\nB=2\n");
  assert.equal(process.env.AGENT_PRIVATE_KEY, undefined);
  assert.deepEqual(filesHolding([k]), []);
  assert.deepEqual(filesHolding([]), []);
});
