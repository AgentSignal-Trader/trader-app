import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import "./helpers.mjs";

const db = await import("../db.mjs");
const secrets = await import("../secrets.mjs");
const vaults = await import("../vaults.mjs");
const { walletBook } = await import("../wallet-book.mjs");
const { turnOnFingerprint, turnOffFingerprint, fingerprintStatus } = await import("../key-migration.mjs");
const { vaultSecret, vaultTouchSecret, hasSecret, SecretLockedError } = secrets;

function fakeEnclave() {
  const f = {
    touch: true, prompts: [],
    available: () => true,
    create: () => ({ key: "handle", public: "pub" }),
    seal: (pub, secret) => Buffer.from(`${pub}|${secret}`).toString("base64"),
    open(key, items, reason) {
      f.prompts.push({ names: Object.keys(items).sort(), reason });
      if (!f.touch) throw new SecretLockedError("Touch ID was not given, so the key stays locked.", "touch_cancelled");
      return Object.fromEntries(Object.entries(items).map(([n, s]) => [n, Buffer.from(s, "base64").toString().split("|").slice(1).join("|")]));
    },
  };
  return f;
}
/** The "vault" is an ordinary key, and "the server" signs only for the right password. */
function fakeVault(type) {
  const acct = privateKeyToAccount(generatePrivateKey()), address = acct.address.toLowerCase();
  const inspect = async () => ({ name: type === "fast" ? "Bot vault" : "Family vault", type, localPartyId: "MacBook-1A2B", signers: ["MacBook-1A2B", type === "fast" ? "Server-9" : "iPhone-7C"], threshold: 2, encrypted: false, address });
  const used = [];
  const loadAccount = async ({ password }) => ({ address: acct.address, signDigest: async () => { used.push(password); if (password !== "right") throw new Error("The vault's server refused to sign: wrong password."); return "0xsig"; } });
  return { content: `vult:${acct.address}:${type}`, inspect, loadAccount, address, used };
}
function fresh() {
  for (const w of db.listWalletBookRows()) { try { vaults.removeShare(w.id); } catch { db.deleteWallet(w.id); } }
  const store = secrets._resetSecretsForTests();
  const enclave = fakeEnclave();
  secrets._setEnclaveForTests(enclave);
  vaults._clearJobs();
  return { store, enclave };
}
function restart(store) {
  const kept = new Map(store._map);
  const next = secrets._resetSecretsForTests();
  for (const [k, v] of kept) next.set(k, v);
  vaults._clearJobs();
  return next;
}
const add = async v => (await vaults.addShare({ content: v.content, name: "" }, { inspect: v.inspect })).id;
const DIGEST = "0x" + "ab".repeat(32);
async function finished(job) {
  for (let i = 0; i < 200; i++) { const j = vaults.getJob(job.id); if (["done", "failed", "cancelled"].includes(j.status)) return j; await new Promise(r => setTimeout(r, 5)); }
  throw new Error("the job did not finish");
}

test("Touch ID for a Fast Vault's password needs fingerprint protection on, and a password that signs", async () => {
  fresh();
  const fast = fakeVault("fast"), id = await add(fast);
  await assert.rejects(vaults.storeTouchPassword({ id, password: "right" }, fast), /Turn on fingerprint protection first/);
  turnOnFingerprint();
  await assert.rejects(vaults.storeTouchPassword({ id, password: "" }, fast), /Enter the vault password/);
  await assert.rejects(vaults.storeTouchPassword({ id, password: "wrong" }, fast), /refused to sign: wrong password/);
  assert.equal(vaults.touchStored(id), false);
  assert.deepEqual(await vaults.storeTouchPassword({ id, password: "right" }, fast), { id, name: "Bot vault", touch: true });
  assert.equal(vaults.touchStored(id), true);
  assert.equal(vaults.listShares().find(s => s.id === id).touch, true);
});

test("it never lets a strategy sign: the vault stays Manual and unattended signing is still refused", async () => {
  fresh();
  const fast = fakeVault("fast"), id = await add(fast);
  turnOnFingerprint();
  await vaults.storeTouchPassword({ id, password: "right" }, fast);
  const e = walletBook().find(x => x.id === id);
  assert.deepEqual([e.role, e.roles, e.unattended], ["manual", ["manual"], false]);
  assert.equal(hasSecret(vaultSecret(id)), false);
  await assert.rejects(vaults.signUnattended(id, async () => "signed"), /Unattended signing is not allowed/);
});

test("a Secure Vault is refused: its second signer is another device", async () => {
  fresh();
  const secure = fakeVault("secure"), id = await add(secure);
  turnOnFingerprint();
  await assert.rejects(vaults.storeTouchPassword({ id, password: "right" }, secure), /Secure Vault: every signature needs its other device/);
});

test("signing by hand asks for a touch in place of the password; no touch signs nothing", async () => {
  let { store, enclave } = fresh();
  const fast = fakeVault("fast"), id = await add(fast);
  turnOnFingerprint();
  await vaults.storeTouchPassword({ id, password: "right" }, fast);
  assert.match(store.get(vaultTouchSecret(id)), /^enclave:v1:/);             // never plain
  store = restart(store); enclave.prompts.length = 0; fast.used.length = 0;

  assert.equal(vaults.passwordRemembered(id), vaults.HELD_BY_TOUCH);        // the pages ask for no password
  assert.equal(enclave.prompts.length, 0);                                   // and saying so costs no touch

  const done = await finished(vaults.startSigning({ id, password: "", digest: DIGEST, purpose: "test" }, fast));
  assert.equal(done.status, "done");
  assert.deepEqual(fast.used, ["right"]);
  assert.equal(enclave.prompts.length, 1);
  assert.match(enclave.prompts[0].reason, /Vultisig Fast Vault/);
  await finished(vaults.startSigning({ id, password: "", digest: DIGEST, purpose: "next step" }, fast));
  assert.equal(enclave.prompts.length, 1);                                   // the steps of one action: one touch

  store = restart(store); enclave.prompts.length = 0; fast.used.length = 0;
  enclave.touch = false;
  assert.throws(() => vaults.startSigning({ id, password: "", digest: DIGEST, purpose: "test" }, fast), /Touch ID was not given/);
  assert.deepEqual(fast.used, []);                                           // nothing reached the vault
  // The owner can still type the password
  const typed = await finished(vaults.startSigning({ id, password: "right", digest: DIGEST, purpose: "typed" }, fast));
  assert.equal(typed.status, "done");
});

test("a vault allowed to sign unattended is opened by the launch touch, and locked without it", async () => {
  let { store, enclave } = fresh();
  const fast = fakeVault("fast"), id = await add(fast);
  db.insertWallet({ id: "w", name: "W", key: generatePrivateKey() });
  await vaults.storePassword({ id, password: "right" }, fast);               // allowed before protection: plain in the Keychain
  assert.equal(store.get(vaultSecret(id)), "right");
  assert.equal(fingerprintStatus().plain, 2);
  turnOnFingerprint();
  assert.match(store.get(vaultSecret(id)), /^enclave:v1:/);
  store = restart(store); enclave.prompts.length = 0;

  assert.equal(walletBook().find(x => x.id === id).unattended, true);        // still known to be allowed, with no touch
  db.getTradingWallet(); db.listWallets();                                    // app start
  assert.equal(enclave.prompts.length, 1);
  assert.deepEqual(enclave.prompts[0].names, ["wallet:w", vaultSecret(id)].sort());
  let got = null;
  await vaults.signUnattended(id, async a => { got = a.password; });
  assert.equal(got, "right");
  assert.equal(enclave.prompts.length, 1);                                   // strategies sign with no further touch

  store = restart(store); enclave.prompts.length = 0; enclave.touch = false;
  db.listWallets();                                                           // app start, no touch
  await assert.rejects(vaults.signUnattended(id, async () => "signed"), /Wallet keys are locked/);
  assert.equal(enclave.prompts.length, 1);                                   // and nothing asks again by itself
});

test("turning protection off deletes a Touch ID password and puts an unattended one back as it was", async () => {
  const { store } = fresh();
  const a = fakeVault("fast"), b = fakeVault("fast"), ida = await add(a), idb = await add(b);
  await vaults.storePassword({ id: ida, password: "right" }, a);
  turnOnFingerprint();
  await vaults.storeTouchPassword({ id: idb, password: "right" }, b);
  turnOffFingerprint();
  assert.equal(store.get(vaultSecret(ida)), "right");
  assert.equal(store.get(vaultTouchSecret(idb)), null);
  assert.equal(vaults.touchStored(idb), false);
  assert.equal(vaults.passwordRemembered(idb), 0);
});

test("removing a share deletes its Touch ID password", async () => {
  const { store } = fresh();
  const fast = fakeVault("fast"), id = await add(fast);
  turnOnFingerprint();
  await vaults.storeTouchPassword({ id, password: "right" }, fast);
  vaults.removeShare(id);
  assert.equal(store.get(vaultTouchSecret(id)), null);
});
