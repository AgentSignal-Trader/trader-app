import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync } from "fs";
import { resolve } from "path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashMessage, recoverMessageAddress } from "viem";
import "./helpers.mjs";

const db = await import("../db.mjs");
const { walletBook, setRole, chooseTradingWallet, removeWatched } = await import("../wallet-book.mjs");
const {
  previewShare, addShare, listShares, shareInfo, removeShare, startSigning, startPairingTest, getJob, cancelJob, VAULTS_DIR, _clearJobs, passwordRemembered, forgetPassword,
} = await import("../vaults.mjs");
const { migrationStatus } = await import("../key-migration.mjs");

const env = {};
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (id, done) => { for (let i = 0; i < 200; i++) { const j = getJob(id); if (done(j)) return j; await wait(5); } throw new Error("job never got there: " + JSON.stringify(getJob(id))); };

/** Stands in for a share file: the "vault" is an ordinary key, so signatures can really be checked. */
function fakeVault({ type = "secure", encrypted = false, party = "MacBook-1A2B", signers = null } = {}) {
  const key = generatePrivateKey();
  const acct = privateKeyToAccount(key);
  const content = `vult:${acct.address}:${type}`;
  const inspect = async ({ content: c, password }) => {
    if (!c.startsWith("vult:")) throw new Error("This is not a Vultisig vault share (.vult) file.");
    if (encrypted && !password) { const e = new Error("This share is encrypted. Enter the password it was exported with."); e.code = "password_required"; throw e; }
    if (encrypted && password !== "right") throw new Error("The share could not be opened. Check the password.");
    return { name: "Family vault", type, localPartyId: party, signers: signers ?? [party, type === "fast" ? "Server-9" : "iPhone-7C"], threshold: 2, encrypted, address: acct.address.toLowerCase() };
  };
  return { key, acct, content, inspect, address: acct.address.toLowerCase() };
}

function fresh() {
  for (const r of db.listWalletBookRows()) db.deleteWallet(r.id);
  _clearJobs();
  const key = generatePrivateKey();
  db.insertWallet({ id: "main", name: "Default", key });
  db.setTradingWallet("main");
}

test("a share is described before it is added, and the wrong kind of share is refused", async () => {
  fresh();
  const v = fakeVault();
  const p = await previewShare({ content: v.content }, { inspect: v.inspect });
  assert.deepEqual([p.kind, p.signs_with, p.other_parties, p.address, p.problems], ["secure_vault", "phone", ["iPhone-7C"], v.address, []]);
  assert.equal(db.listWalletBookRows().length, 1);                       // a preview adds nothing

  const fast = fakeVault({ type: "fast", party: "sdk-ab12" });
  assert.deepEqual([(await previewShare({ content: fast.content }, { inspect: fast.inspect })).kind, (await previewShare({ content: fast.content }, { inspect: fast.inspect })).signs_with], ["fast_vault", "password"]);

  const server = fakeVault({ type: "fast", party: "Server-9", signers: ["sdk-ab12", "Server-9"] });
  assert.match((await previewShare({ content: server.content }, { inspect: server.inspect })).problems[0], /server's share/);
  await assert.rejects(() => addShare({ content: server.content }, { inspect: server.inspect }), /server's share/);

  const locked = fakeVault({ encrypted: true });
  await assert.rejects(() => previewShare({ content: locked.content }, { inspect: locked.inspect }), e => e.code === "password_required");
  await assert.rejects(() => previewShare({ content: locked.content, password: "wrong" }, { inspect: locked.inspect }), /Check the password/);
  await assert.rejects(() => previewShare({ content: "hello" }, { inspect: v.inspect }), /not a Vultisig vault share/);
  assert.equal(db.listWalletBookRows().length, 1);
});

test("adding a share: kept as a file, listed as Manual, and never handed to anything that signs with a key", async () => {
  fresh();
  const v = fakeVault({ encrypted: true });
  const out = await addShare({ content: v.content, password: "right", name: "  Cold  vault " }, { inspect: v.inspect });
  assert.equal(out.name, "Cold vault");
  assert.equal(readFileSync(resolve(VAULTS_DIR, out.id + ".vult"), "utf8"), v.content);     // as given: still encrypted if it was
  assert.equal(JSON.stringify(shareInfo(out.id)).includes("right"), false);                 // the password is stored nowhere
  assert.equal(readFileSync(resolve(VAULTS_DIR, out.id + ".json"), "utf8").includes("right"), false);

  const e = walletBook({ env }).find(x => x.id === out.id);
  assert.deepEqual([e.kind, e.role, e.roles, e.can_sign, e.is_vault, e.signs_with, e.address], ["secure_vault", "manual", ["manual"], true, true, "phone", v.address]);
  assert.deepEqual(listShares().map(s => [s.name, s.kind, s.encrypted, s.file_present]), [["Cold vault", "secure_vault", true, true]]);

  // Out of every path that signs with a key or trades unattended
  assert.deepEqual(db.listWallets().map(w => w.id), ["main"]);
  assert.deepEqual(db.listWalletRowsRaw().map(w => w.id), ["main"]);
  assert.equal(db.getWallet(out.id).key, null);
  assert.equal(db.getWallet(out.id).vault, true);
  assert.equal(migrationStatus().wallets.length, 1);
  assert.throws(() => setRole(out.id, "automated", { env }), /can only be Manual/);
  assert.throws(() => chooseTradingWallet(out.id, { env }), /needs its other device for every signature/);
  assert.throws(() => db.setTradingWallet(out.id), /cannot trade with it unattended/);
  assert.equal(db.getTradingWallet().id, "main");
  assert.throws(() => removeWatched(out.id, { env }), /Only a watched address/);

  // The same vault is not added twice, and an address already listed is not doubled
  await assert.rejects(() => addShare({ content: v.content, password: "right" }, { inspect: v.inspect }), /already in the wallet list as "Cold vault"/);

  assert.deepEqual(removeShare(out.id), { removed: out.id, name: "Cold vault" });
  assert.equal(existsSync(resolve(VAULTS_DIR, out.id + ".vult")), false);
  assert.equal(walletBook({ env }).some(x => x.id === out.id), false);
  assert.throws(() => removeShare("main"), /No vault share/);
});

test("signing: the QR code is shown, the phone joins, and the result is the vault's own signature", async () => {
  fresh();
  const v = fakeVault({ type: "fast", party: "sdk-ab12" });      // the message test is the Fast Vault path
  const { id } = await addShare({ content: v.content }, { inspect: v.inspect });
  let release;
  const approved = new Promise(r => { release = r; });
  const seen = {};
  const loadAccount = async ({ vultPath, password }) => {
    seen.vultPath = vultPath; seen.password = password;
    return {
      address: v.acct.address,
      async signDigest(digest, opts) {
        seen.digest = digest;
        await opts.onQRCodeReady("vultisig://pair?session=abc");
        await approved;                                                // the owner scans and approves on the phone
        opts.onDeviceJoined("iPhone-7C", 2, 2);
        await wait(5);
        return v.acct.sign({ hash: digest });
      },
    };
  };
  const job = startPairingTest({ id }, { loadAccount, qrSvg: async p => `<svg data-p="${p}"></svg>` });
  assert.equal(job.status, "starting");
  assert.equal(job.purpose, "pairing_test");
  assert.match(job.message, /pairing test\. This signature moves no funds/);

  const waiting = await until(job.id, j => j.status === "waiting");
  assert.equal(waiting.qr_svg, '<svg data-p="vultisig://pair?session=abc"></svg>');
  assert.equal(seen.vultPath, resolve(VAULTS_DIR, id + ".vult"));
  assert.equal(seen.digest, hashMessage(job.message));

  // One signature at a time per vault
  assert.throws(() => startPairingTest({ id }, { loadAccount }), /already waiting/);

  release();
  const done = await until(job.id, j => j.status === "done");
  assert.deepEqual([done.joined, done.required, done.qr_svg, done.error], [2, 2, null, null]);          // the QR code is useless once it is over
  assert.equal(done.result.address, v.address);
  assert.equal((await recoverMessageAddress({ message: job.message, signature: done.result.signature })).toLowerCase(), v.address);
  assert.equal(JSON.stringify(done).includes("abort"), false);
});

test("signing: refused, failed, cancelled and timed out are all said plainly, and nothing is left waiting", async () => {
  fresh();
  const v = fakeVault({ encrypted: true });
  const { id } = await addShare({ content: v.content, password: "right" }, { inspect: v.inspect });
  const digest = hashMessage("x");

  assert.throws(() => startSigning({ id, digest, purpose: "t" }), e => e.code === "password_required");
  assert.throws(() => startSigning({ id: "nope", digest, purpose: "t" }), /No vault share/);

  // The other device declines, or the relay fails
  const failing = async () => ({ address: v.acct.address, async signDigest() { throw new Error("keysign failed: peer rejected\n  at stack…"); } });
  const f = await until(startSigning({ id, password: "right", digest, purpose: "t" }, { loadAccount: failing }).id, j => j.status === "failed");
  assert.equal(f.error, "keysign failed: peer rejected");
  assert.equal(f.result, null);

  // The share on disk is not the vault this entry says it is
  const other = async () => ({ address: privateKeyToAccount(generatePrivateKey()).address, async signDigest() { return "0x"; } });
  assert.match((await until(startSigning({ id, password: "right", digest, purpose: "t" }, { loadAccount: other }).id, j => j.status === "failed")).error, /belongs to 0x.*not to this entry/);

  // Cancelled by the owner: the signer is told to stop and a late signature is thrown away
  let aborted = false;
  const hanging = async () => ({ address: v.acct.address, async signDigest(d, opts) { await opts.onQRCodeReady("q"); await new Promise(r => opts.signal.addEventListener("abort", () => { aborted = true; r(); })); return v.acct.sign({ hash: d }); } });
  const c = startSigning({ id, password: "right", digest, purpose: "t" }, { loadAccount: hanging, qrSvg: async () => "<svg/>" });
  await until(c.id, j => j.status === "waiting");
  assert.equal(cancelJob(c.id).status, "cancelled");
  await wait(20);
  assert.equal(aborted, true);
  assert.deepEqual([getJob(c.id).status, getJob(c.id).result], ["cancelled", null]);

  // Nobody approves
  const t = startSigning({ id, password: "right", digest, purpose: "t" }, { loadAccount: hanging, qrSvg: async () => "<svg/>", timeoutMs: 30 });
  const timed = await until(t.id, j => j.status === "failed");
  assert.match(timed.error, /Nothing was approved within 5 minutes.*Nothing was signed/);

  // The file went missing
  unlinkSync(resolve(VAULTS_DIR, id + ".vult"));
  assert.throws(() => startSigning({ id, password: "right", digest, purpose: "t" }), /share file is missing/);
  assert.equal(getJob("nope"), null);
  assert.equal(cancelJob("nope"), null);
});

test("a Secure Vault's pairing test signs a transaction the other device can show, and hands back no signature", async () => {
  fresh();
  const { TEST_TRANSACTION } = await import("../vaults.mjs");
  const v = fakeVault();
  const { id } = await addShare({ content: v.content }, { inspect: v.inspect });
  const seen = {};
  // Stands in for signTestTransaction: the real one builds a 1 wei self-send with the SDK and signs it with the phone.
  const signTest = async ctx => {
    Object.assign(seen, { vultPath: ctx.vultPath, address: ctx.address, hasSignal: !!ctx.signal });
    await ctx.onQRCodeReady("vultisig://vultisig.com?type=SignTransaction&jsonData=tx");
    ctx.onDeviceJoined("iPhone-7C", 2, 2);
    return { address: ctx.address, sent_by: "the other device" };
  };
  const loadAccount = async () => { throw new Error("a Secure Vault must not be asked to sign a bare digest"); };
  const job = startPairingTest({ id }, { signTest, loadAccount, qrSvg: async p => `<svg>${p.length}</svg>` });
  assert.equal(job.message, TEST_TRANSACTION);
  assert.match(TEST_TRANSACTION, /1 wei\) on Base from this vault to itself/);
  const done = await until(job.id, j => j.status === "done");
  assert.deepEqual(done.result, { address: v.address, sent_by: "the other device" });   // no signature leaves this app; the device that approved sends
  assert.deepEqual([seen.vultPath, seen.address, seen.hasSignal], [resolve(VAULTS_DIR, id + ".vult"), v.address, true]);
  assert.deepEqual([done.joined, done.required], [2, 2]);

  // A failure inside it is reported like any other
  const failing = async () => { throw new Error("Relay signing failed: Timeout waiting for devices. Got 1/2 devices."); };
  assert.match((await until(startPairingTest({ id }, { signTest: failing }).id, j => j.status === "failed")).error, /Timeout waiting for devices/);
});

test("a password is remembered only when asked, only once it has signed, only for the time given, and only in memory", async () => {
  fresh();
  const v = fakeVault({ encrypted: true });
  const { id } = await addShare({ content: v.content, password: "right" }, { inspect: v.inspect });
  const seen = [];
  const run = async ctx => { seen.push(ctx.password); if (ctx.password !== "right") throw new Error("wrong password"); return { ok: true }; };

  // Not asked to remember: nothing is kept
  await until(startSigning({ id, password: "right", purpose: "t", run }).id, j => j.status === "done");
  assert.equal(passwordRemembered(id), 0);
  assert.throws(() => startSigning({ id, purpose: "t", run }), e => e.code === "password_required");

  // A password that did not sign is not kept
  await until(startSigning({ id, password: "wrong", purpose: "t", run, remember: true }).id, j => j.status === "failed");
  assert.equal(passwordRemembered(id), 0);

  // Asked, and it signed: the next step needs none
  await until(startSigning({ id, password: "right", purpose: "t", run, remember: true }, { rememberMs: 60_000 }).id, j => j.status === "done");
  assert.ok(passwordRemembered(id) > 50 && passwordRemembered(id) <= 60);
  await until(startSigning({ id, purpose: "t", run }).id, j => j.status === "done");
  assert.equal(seen.at(-1), "right");
  assert.equal(passwordRemembered(id, Date.now() + 61_000), 0);                       // time up
  assert.equal(JSON.stringify(getJob(startSigning({ id, password: "right", purpose: "t", run, remember: true }).id)).includes("right"), false);   // never in what the page is sent

  // Forget
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(forgetPassword(id), { forgotten: true });
  assert.throws(() => startSigning({ id, purpose: "t", run }), e => e.code === "password_required");
});
