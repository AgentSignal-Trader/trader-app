import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TRADER_SECRET_STORE = "memory";
const { getSecret, setSecret, deleteSecret, hasSecret, secretStoreKind, walletSecret, VAULT_PASSWORD, _resetSecretsForTests } = await import("../secrets.mjs");

const KEY = "0x" + "ab".repeat(32);

test("secrets: the test suite never touches the real Keychain", () => {
  assert.equal(secretStoreKind(), "memory");
});

test("secrets: set, get, has, delete", () => {
  _resetSecretsForTests();
  assert.equal(getSecret(walletSecret("w1")), null);
  assert.equal(hasSecret(walletSecret("w1")), false);
  setSecret(walletSecret("w1"), KEY);
  assert.equal(getSecret(walletSecret("w1")), KEY);
  assert.equal(hasSecret("wallet:w1"), true);
  setSecret(walletSecret("w1"), "0x" + "cd".repeat(32));          // overwrite
  assert.equal(getSecret("wallet:w1"), "0x" + "cd".repeat(32));
  deleteSecret("wallet:w1");
  assert.equal(getSecret("wallet:w1"), null);
  deleteSecret("wallet:w1");                                      // deleting what is not there is fine
});

test("secrets: a secret written after a miss is found (a miss is not cached)", () => {
  const store = _resetSecretsForTests();
  assert.equal(getSecret(VAULT_PASSWORD), null);
  store.set(VAULT_PASSWORD, "hunter two");                         // written by another part of the app
  assert.equal(getSecret(VAULT_PASSWORD), "hunter two");
});

test("secrets: a found secret is read from the store once", () => {
  const store = _resetSecretsForTests();
  setSecret("wallet:w2", KEY);
  let reads = 0;
  const real = store.get;
  store.get = name => { reads++; return real(name); };
  getSecret("wallet:w2"); getSecret("wallet:w2"); getSecret("wallet:w2");
  assert.equal(reads, 0);                                          // setSecret already cached it
});

test("secrets: refuses names and values that cannot be stored safely", () => {
  _resetSecretsForTests();
  assert.throws(() => setSecret("wallet:w3", ""), /non-empty/);
  assert.throws(() => setSecret("wallet:w3", "line one\nline two"), /line break/);
  assert.throws(() => setSecret("bad name!", KEY), /Invalid secret name/);
  assert.throws(() => setSecret("wallet:w3", 12345), /non-empty string/);
  assert.equal(getSecret("wallet:w3"), null);
});

test("secrets: a store that hands back something else is not trusted", () => {
  const store = _resetSecretsForTests();
  const real = store.get;
  store.get = name => (name === "wallet:w4" ? "something else" : real(name));
  assert.throws(() => setSecret("wallet:w4", KEY), /did not return what was stored/);
  store.get = real;
  assert.equal(getSecret("wallet:w4"), null);                      // and it was removed again
});

test("secrets: values with quotes, backslashes and spaces round-trip", () => {
  _resetSecretsForTests();
  const awkward = 'p@ss "word" with \\ back\\slash and $dollar `tick` \'single\'';
  setSecret(VAULT_PASSWORD, awkward);
  assert.equal(getSecret(VAULT_PASSWORD), awkward);
});
