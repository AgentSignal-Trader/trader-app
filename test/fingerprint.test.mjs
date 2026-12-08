import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey } from "viem/accounts";
import "./helpers.mjs";

const db = await import("../db.mjs");
const secrets = await import("../secrets.mjs");
const { fingerprintStatus, turnOnFingerprint, turnOffFingerprint, unlockWalletKeys } = await import("../key-migration.mjs");
const { getSecret, setSecret, hasSecret, walletSecret, cosmosSecret, SecretLockedError } = secrets;

/**
 * A stand-in for the Secure Enclave. `touch` decides what the owner does at
 * the next prompt: true = touches, false = cancels. Sealing is reversible text
 * here; what is tested is who is asked, when, and what is stored.
 */
function fakeEnclave() {
  const f = {
    touch: true, prompts: [], broken: false,
    available: () => true,
    create: () => ({ key: "handle-1", public: "pub-1" }),
    seal: (pub, secret) => Buffer.from(`${pub}|${secret}`).toString("base64"),
    open(key, items, reason) {
      f.prompts.push({ names: Object.keys(items).sort(), reason });
      if (!f.touch) throw new SecretLockedError("Touch ID was not given, so the key stays locked.", "touch_cancelled");
      return Object.fromEntries(Object.entries(items).map(([n, sealed]) => {
        const [pub, ...rest] = Buffer.from(sealed, "base64").toString().split("|");
        assert.equal(key, "handle-1"); assert.equal(pub, "pub-1");
        return [n, f.broken ? "something else" : rest.join("|")];
      }));
    },
  };
  return f;
}

function fresh() {
  for (const w of db.listWalletBookRows()) db.deleteWallet(w.id);
  const store = secrets._resetSecretsForTests();
  const enclave = fakeEnclave();
  secrets._setEnclaveForTests(enclave);
  for (const a of db.getOpenAlerts()) db.resolveAlertById(a.id);
  return { store, enclave };
}
/** What a newly started app sees: same Keychain, empty memory. */
function restart(store) {
  const kept = new Map(store._map);
  const next = secrets._resetSecretsForTests();
  for (const [k, v] of kept) next.set(k, v);
  return next;
}
const twoWallets = () => {
  const a = generatePrivateKey(), b = generatePrivateKey();
  db.insertWallet({ id: "a", name: "A", key: a });
  db.insertWallet({ id: "b", name: "B", key: b });
  db.setTradingWallet("a");
  return { a, b };
};

test("fingerprint: turning it on seals every wallet key after one touch proves each copy", () => {
  const { store, enclave } = fresh();
  const { a, b } = twoWallets();
  setSecret(cosmosSecret("c"), "ab".repeat(32));
  assert.deepEqual([fingerprintStatus().on, fingerprintStatus().plain], [false, 2]);   // the Cosmos name has no wallet row here

  const out = turnOnFingerprint();
  assert.equal(out.sealed, 2);
  assert.equal(enclave.prompts.length, 1);                                  // ONE touch for all
  assert.deepEqual(enclave.prompts[0].names, ["wallet:a", "wallet:b"]);
  for (const id of ["a", "b"]) assert.match(store.get(walletSecret(id)), /^enclave:v1:/);
  assert.equal([...store._map.values()].some(v => v.includes(a.slice(2)) || v.includes(b.slice(2))), false);  // no plain key left
  assert.deepEqual([out.status.on, out.status.sealed, out.status.plain, out.status.locked], [true, 2, 0, false]);
  assert.equal(db.getTradingWallet().key, a);                               // still usable, and no second prompt
  assert.equal(enclave.prompts.length, 1);
});

test("fingerprint: a cancelled touch when turning on changes nothing", () => {
  const { store, enclave } = fresh();
  const { a } = twoWallets();
  enclave.touch = false;
  assert.throws(() => turnOnFingerprint(), /Touch ID was not given/);
  assert.equal(store.get(walletSecret("a")), a);
  assert.equal(store.get("enclave-key"), null);
  assert.equal(fingerprintStatus().on, false);
});

test("fingerprint: a sealed copy that opens to something else is never trusted", () => {
  const { store, enclave } = fresh();
  const { a } = twoWallets();
  enclave.broken = true;
  assert.throws(() => turnOnFingerprint(), /did not open to the same key/);
  assert.equal(store.get(walletSecret("a")), a);
  assert.equal(fingerprintStatus().on, false);
});

test("fingerprint: a failed write puts every key back as it was", () => {
  const { store, enclave } = fresh();
  const { a, b } = twoWallets();
  const real = store.get;
  let reads = 0;
  // The second sealed item reads back wrong once
  store.get = name => (name === walletSecret("b") && String(real(name)).startsWith("enclave:") && reads++ === 0 ? "garbled" : real(name));
  assert.throws(() => turnOnFingerprint(), /put back as they were/);
  store.get = real;
  assert.deepEqual([store.get(walletSecret("a")), store.get(walletSecret("b"))], [a, b]);
  assert.equal(store.get("enclave-key"), null);
  assert.equal(enclave.prompts.length, 1);
});

test("fingerprint: after a restart one touch opens every wallet key; listing asks once", () => {
  let { store, enclave } = fresh();
  const { a, b } = twoWallets();
  turnOnFingerprint();
  store = restart(store); enclave.prompts.length = 0;

  assert.equal(hasSecret(walletSecret("a")), true);                         // asking whether it exists never prompts
  assert.equal(fingerprintStatus().sealed, 2);
  assert.equal(enclave.prompts.length, 0);

  assert.deepEqual(db.listWallets().map(w => w.key).sort(), [a, b].sort());
  assert.equal(db.getTradingWallet().key, a);
  assert.equal(db.getWallet("b").key, b);
  assert.equal(enclave.prompts.length, 1);
  assert.deepEqual(enclave.prompts[0].names, ["wallet:a", "wallet:b"]);
});

test("fingerprint: no touch locks the keys; nothing asks again until the owner unlocks", () => {
  let { store, enclave } = fresh();
  const { a } = twoWallets();
  turnOnFingerprint();
  store = restart(store); enclave.prompts.length = 0;
  enclave.touch = false;

  const tw = db.getTradingWallet();
  assert.deepEqual([tw.key, tw.key_locked, tw.key_missing], [null, true, true]);
  assert.equal(enclave.prompts.length, 1);
  db.listWallets(); db.getTradingWallet(); db.getWallet("b");               // a scheduler coming back every few minutes
  assert.equal(enclave.prompts.length, 1);                                  // no further prompt
  assert.throws(() => getSecret(walletSecret("a")), e => e instanceof SecretLockedError && e.code === "keys_locked");
  assert.equal(fingerprintStatus().locked, true);
  assert.equal(db.getOpenAlerts().some(x => x.code === "keys_locked"), true);

  assert.throws(() => unlockWalletKeys(), /Touch ID was not given/);       // asked again, cancelled again
  assert.equal(enclave.prompts.length, 2);
  enclave.touch = true;
  assert.equal(unlockWalletKeys().opened, 2);
  assert.equal(db.getTradingWallet().key, a);
  assert.equal(fingerprintStatus().locked, false);
  assert.equal(db.getOpenAlerts().some(x => x.code === "keys_locked"), false);
});

test("fingerprint: a key added while it is on is sealed at once, with no touch", () => {
  const { store, enclave } = fresh();
  twoWallets();
  turnOnFingerprint();
  enclave.prompts.length = 0;
  const c = generatePrivateKey();
  db.insertWallet({ id: "c", name: "C", key: c });
  assert.match(store.get(walletSecret("c")), /^enclave:v1:/);
  assert.equal(db.getWallet("c").key, c);
  assert.equal(enclave.prompts.length, 0);
});

test("fingerprint: Cosmos, Bitcoin and Solana keys ask when used, and are not opened with the wallet keys", () => {
  let { store, enclave } = fresh();
  twoWallets();
  turnOnFingerprint();
  const hex = "cd".repeat(32);
  setSecret(cosmosSecret("k"), hex);                                        // added while on: sealed
  assert.match(store.get(cosmosSecret("k")), /^enclave:v1:/);
  store = restart(store); enclave.prompts.length = 0;

  db.listWallets();
  assert.deepEqual(enclave.prompts[0].names, ["wallet:a", "wallet:b"]);    // the Cosmos key was not opened
  assert.equal(getSecret(cosmosSecret("k")), hex);
  assert.equal(enclave.prompts.length, 2);
  assert.match(enclave.prompts[1].reason, /Cosmos wallet/);
  assert.equal(getSecret(cosmosSecret("k")), hex);                          // the steps of one action: remembered briefly
  assert.equal(enclave.prompts.length, 2);

  enclave.touch = false;
  store = restart(store);
  assert.throws(() => getSecret(cosmosSecret("k")), /Touch ID was not given/);
  enclave.touch = true;
  assert.equal(getSecret(cosmosSecret("k")), hex);                          // a cancelled touch here locks nothing
});

test("fingerprint: a Fast Vault's unattended password is sealed and opened by the same touch as the keys", () => {
  let { store, enclave } = fresh();
  twoWallets();
  db.insertVaultWallet?.({ id: "vault-x", name: "Fast", address: "0x" + "11".repeat(20), kind: "fast_vault" });
  setSecret(secrets.vaultSecret("vault-x"), "a long password");              // allowed before protection was on: plain
  setSecret(secrets.VAULT_PASSWORD, "the older vault");
  assert.equal(store.get(secrets.vaultSecret("vault-x")), "a long password");
  const hasRow = db.listWalletBookRows().some(r => r.id === "vault-x");
  secrets.sealSecrets([...db.walletKeySecretNames(), secrets.vaultSecret("vault-x")]);
  assert.match(store.get(secrets.vaultSecret("vault-x")), /^enclave:v1:/);
  assert.equal(store.get(secrets.VAULT_PASSWORD), "the older vault");        // the older single vault is not covered
  store = restart(store); enclave.prompts.length = 0;

  assert.equal(hasSecret(secrets.vaultSecret("vault-x")), true);             // "is it allowed?" never prompts
  assert.equal(enclave.prompts.length, 0);
  secrets.primeSecrets([walletSecret("a"), walletSecret("b"), secrets.vaultSecret("vault-x")]);
  assert.equal(enclave.prompts.length, 1);
  assert.equal(getSecret(secrets.vaultSecret("vault-x")), "a long password");
  assert.equal(enclave.prompts.length, 1);                                   // one touch covered it
  if (hasRow) assert.ok(db.walletKeySecretNames().includes(secrets.vaultSecret("vault-x")));
});

test("fingerprint: a vault password kept for Touch ID is never stored plainly and asks each time", () => {
  let { store, enclave } = fresh();
  twoWallets();
  const name = secrets.vaultTouchSecret("vault-y");
  assert.throws(() => setSecret(name, "pw"), /Turn on fingerprint protection first/);
  assert.equal(store.get(name), null);
  turnOnFingerprint();
  setSecret(name, "pw");
  assert.match(store.get(name), /^enclave:v1:/);
  store = restart(store); enclave.prompts.length = 0;

  db.listWallets();                                                          // the launch touch
  assert.deepEqual(enclave.prompts[0].names, ["wallet:a", "wallet:b"]);     // does not open it
  assert.equal(getSecret(name), "pw");
  assert.equal(enclave.prompts.length, 2);
  assert.match(enclave.prompts[1].reason, /Vultisig Fast Vault/);
  enclave.touch = false;
  store = restart(store);
  assert.throws(() => getSecret(name), /Touch ID was not given/);

  // Turning protection off deletes it rather than leaving the password readable
  enclave.touch = true;
  secrets.unsealSecrets([walletSecret("a"), walletSecret("b"), name]);
  assert.equal(store.get(name), null);
});

test("fingerprint: turning it off stores every key plainly again and removes the Enclave key", () => {
  let { store, enclave } = fresh();
  const { a, b } = twoWallets();
  turnOnFingerprint();
  store = restart(store); enclave.prompts.length = 0;
  enclave.touch = false;
  assert.throws(() => turnOffFingerprint(), /Touch ID was not given/);
  assert.match(store.get(walletSecret("a")), /^enclave:v1:/);               // cancelled: still sealed, still on
  assert.equal(fingerprintStatus().on, true);

  enclave.touch = true;
  assert.equal(turnOffFingerprint().unsealed, 2);
  assert.deepEqual([store.get(walletSecret("a")), store.get(walletSecret("b"))], [a, b]);
  assert.equal(store.get("enclave-key"), null);
  assert.deepEqual([fingerprintStatus().on, fingerprintStatus().plain], [false, 2]);
  assert.equal(db.getTradingWallet().key, a);
});

test("fingerprint: refused while a key is still in the app's files", async () => {
  fresh();
  const Database = (await import("better-sqlite3")).default;
  const { resolve } = await import("path");
  const paths = await import("../paths.mjs");
  const raw = new Database(resolve(paths.DATA_DIR, "trader.db"));
  raw.prepare("INSERT INTO wallets (id, name, key, use_for_trading, show_on_portfolio, show_on_uniswap) VALUES ('old', 'Old', ?, 0, 1, 1)").run(generatePrivateKey());
  raw.close();
  assert.throws(() => turnOnFingerprint(), /Move them to the Keychain first/);
});
