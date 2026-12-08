/**
 * vaults.mjs — vault shares the app holds, and signing with the vault's other party.
 *
 * A Vultisig vault splits one key between parties. This app can hold ONE share
 * of a vault, as a file in data/vaults. That share cannot sign alone:
 *
 *   Secure Vault  the other share is on another of the owner's devices. To sign,
 *                 the app shows a QR code, the phone scans it in the Vultisig
 *                 app and approves, and the two sign together over Vultisig's
 *                 relay. Whatever runs on this Mac, nothing is signed without
 *                 the phone.
 *   Fast Vault    the other share is on VultiServer, which co-signs for whoever
 *                 presents the share and the vault password.
 *
 * A password is stored in ONE case only: the owner allowed unattended signing with a
 * Fast Vault (`storePassword`, 2026-12-03), so strategies can use it as an Automated
 * wallet. It is then kept in the Keychain, never in a file. Read the note at
 * `storePassword` before changing anything about it. Otherwise nothing is stored:
 * a share file that is encrypted stays
 * encrypted on disk, and its password is asked for when it is needed.
 * When the owner ticks "remember for 10 minutes", a password that has just
 * worked is held in this process's memory for that long (`remembered`), so the
 * steps of one action do not each ask for it. It is never written anywhere and
 * is gone when the app quits, the time is up, or the owner clicks Forget.
 *
 * The share to import is the one from the device that will NOT be scanning:
 * two parties with the same share cannot sign together (the same reason a
 * Fast Vault's server share is refused).
 *
 * What exists so far: add a share, remove it, and a pairing test.
 * Signing real transactions with a vault added here is not wired in yet.
 *
 * HOW A SECURE VAULT MUST BE ASKED TO SIGN (found the hard way, 2026-11-27):
 * the SDK's `vault.signBytes()` does not work with a phone. Its QR code carries
 * the session and nothing to sign, so the phone joins and waits for ever; this
 * is the same in SDK 2.2.1 and 11.1.0. The route that works is `vault.sign()`
 * with a transaction built by the SDK (`prepareSendTx`, `prepareContractCallTx`):
 * the QR code then carries the transaction and the phone shows it. So anything
 * a Secure Vault signs here must be a transaction the SDK can describe, never
 * a bare digest. That is also what makes the phone's approval mean something.
 *
 * THE OTHER DEVICE SENDS THE TRANSACTION. Seen on the owner's first successful
 * pairing (2026-11-27, on Base): this app signed, checked and discarded
 * the signature and broadcast nothing, and the transaction was on chain within
 * seconds. The Vultisig phone app broadcasts once both parties have signed. So
 * for a Secure Vault, approving on the phone IS sending. Code that signs a real
 * transaction here must expect it to be on chain already, find it by its hash
 * or nonce, and never broadcast a second copy with a new nonce.
 * (The older single "Vultisig vault" in Settings, kept in data/vault.vult and
 * able to trade unattended, is separate and unchanged.)
 */

import { mkdirSync, writeFileSync, readFileSync, unlinkSync, existsSync } from "fs";
import { resolve } from "path";
import { randomBytes } from "crypto";
import { hashMessage } from "viem";
import { DATA_DIR } from "./paths.mjs";
import { insertVaultWallet, deleteWallet, listWalletBookRows, setWalletMeta } from "./db.mjs";
import { getSecret, hasSecret, setSecret, deleteSecret, vaultSecret, vaultTouchSecret, fingerprintState } from "./secrets.mjs";

export const VAULTS_DIR = resolve(DATA_DIR, "vaults");
const shareFile = id => resolve(VAULTS_DIR, `${id}.vult`);
const infoFile = id => resolve(VAULTS_DIR, `${id}.json`);
const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");

/**
 * Read a share file with the Vultisig SDK and say what it is. Nothing is saved.
 * Returns { name, type, localPartyId, signers, threshold, encrypted, address }.
 */
export async function inspectShare({ content, password }) {
  if (!content || !String(content).trim()) throw new Error("The file is empty.");
  const { Vultisig, MemoryStorage, Chain } = await import("@vultisig/sdk");
  const sdk = new Vultisig({ storage: new MemoryStorage(), onPasswordRequired: password ? async () => password : undefined });
  await sdk.initialize();
  let encrypted;
  try { encrypted = sdk.isVaultEncrypted(content); } catch { throw new Error("This is not a Vultisig vault share (.vult) file."); }
  if (encrypted && !password) { const e = new Error("This share is encrypted. Enter the password it was exported with."); e.code = "password_required"; throw e; }
  let vault;
  try { vault = await sdk.importVault(content, encrypted ? password : undefined); }
  catch (e) { throw new Error(encrypted ? "The share could not be opened. Check the password." : `The share could not be read: ${String(e.message).slice(0, 120)}`); }
  if (!vault) throw new Error("This is not a valid vault share.");
  const d = vault.data ?? vault.coreVault ?? {};
  const signers = [...(d.signers ?? vault.signers ?? [])];
  return {
    name: vault.name ?? d.name ?? "Vault",
    type: vault.type ?? d.type ?? "secure",
    localPartyId: d.localPartyId ?? vault.localPartyId ?? "",
    signers,
    threshold: Number(vault.threshold ?? 0) || null,
    encrypted,
    address: (await vault.address(Chain.Hyperliquid)).toLowerCase(),      // the same derivation the signer uses (vultisig-account.mjs)
    cosmos_address: await vault.address(Chain.Cosmos).catch(() => null),   // the same account on Osmosis and Akash
    thor_address: await vault.address(Chain.THORChain).catch(() => null),
    btc_address: await vault.address(Chain.Bitcoin).catch(() => null),          // native segwit (bc1q)
    sol_address: await vault.address(Chain.Solana).catch(() => null),
  };
}

function describe(info) {
  const others = info.signers.filter(s => s !== info.localPartyId);
  return {
    ...info,
    kind: info.type === "fast" ? "fast_vault" : "secure_vault",
    // Who else must take part in a signature
    other_parties: others,
    signs_with: info.type === "fast" ? "password" : "phone",
  };
}

/** What a share file is, before it is added. */
export async function previewShare(input, { inspect = inspectShare } = {}) {
  const info = describe(await inspect(input));
  const problems = [];
  if (/^Server-/i.test(info.localPartyId)) problems.push("This is the server's share of a Fast Vault. It cannot sign with the server, which holds the same share. Export the device share instead.");
  const there = listWalletBookRows().find(r => r.address === info.address);
  if (there) problems.push(`This vault's address is already in the wallet list as "${there.name}". Remove that entry first if you want to add the share.`);
  return { ...info, problems };
}

/** Add a share. The file is kept as it was given (still encrypted if it was). No password is stored. */
export async function addShare({ content, password, name }, { inspect = inspectShare } = {}) {
  const p = await previewShare({ content, password }, { inspect });
  if (p.problems.length) throw new Error(p.problems[0]);
  const id = "vault-" + p.address.slice(2, 14);
  mkdirSync(VAULTS_DIR, { recursive: true });
  writeFileSync(shareFile(id), content, { encoding: "utf8", mode: 0o600 });
  const label = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 40) || p.name;
  const info = { type: p.type, kind: p.kind, localPartyId: p.localPartyId, signers: p.signers, threshold: p.threshold, encrypted: p.encrypted, address: p.address, cosmos_address: p.cosmos_address ?? null, thor_address: p.thor_address ?? null, btc_address: p.btc_address ?? null, sol_address: p.sol_address ?? null, added_at: new Date().toISOString() };
  writeFileSync(infoFile(id), JSON.stringify(info, null, 2), { encoding: "utf8", mode: 0o600 });
  try { insertVaultWallet({ id, name: label, address: p.address, kind: p.kind }); }
  catch (e) { try { unlinkSync(shareFile(id)); unlinkSync(infoFile(id)); } catch {} throw e; }
  return { id, name: label, ...info };
}

/** What is known about an added share. Null if there is none under that id. */
export function shareInfo(id) {
  try { return { id, ...JSON.parse(readFileSync(infoFile(id), "utf8")), file_present: existsSync(shareFile(id)) }; } catch { return null; }
}

/**
 * Read a share's Cosmos address and keep it with the share, so the Portfolio and the Yield page can read that
 * account. Shares added before 2026-12-04 do not have it. An encrypted one needs its password once.
 */
export async function readCosmosAddress({ id, password }, { inspect = inspectShare } = {}) {
  const info = shareInfo(id);
  if (!info?.file_present) throw new Error("No vault share with that id.");
  const pass = password || keptPassword(id);
  const got = await inspect({ content: readFileSync(shareFile(id), "utf8"), password: pass || undefined });
  if (got.address !== info.address) throw new Error("The share file is not the one that was added. Nothing was changed.");
  if (!got.cosmos_address) throw new Error("This share gave no Cosmos address.");
  const { id: _id, file_present: _there, ...kept } = info;
  writeFileSync(infoFile(id), JSON.stringify({ ...kept, cosmos_address: got.cosmos_address, thor_address: got.thor_address ?? null, btc_address: got.btc_address ?? null, sol_address: got.sol_address ?? null }, null, 2), { encoding: "utf8", mode: 0o600 });
  return { id, cosmos_address: got.cosmos_address, thor_address: got.thor_address ?? null, btc_address: got.btc_address ?? null, sol_address: got.sol_address ?? null };
}

/** Read the Cosmos address of every share that needs no password for it. A failure is logged and tried again later. */
export async function fillCosmosAddresses(deps = {}) {
  for (const s of listShares()) {
    // thor_address undefined: never asked (shares added before 2026-12-04); null: asked, the share gave none
    // btc_address the same, for shares added before 2026-12-05
    if ((s.cosmos_address && s.thor_address !== undefined && s.btc_address !== undefined && s.sol_address !== undefined) || !s.file_present || (s.encrypted && !s.unattended)) continue;
    try { await readCosmosAddress({ id: s.id }, deps); } catch (e) { console.error(`[vault] ${s.name}: Cosmos address: ${e.message}`); }
  }
}

/**
 * A Fast Vault share opened to sign a Cosmos transaction the owner started: with the password typed now, the one
 * remembered for ten minutes, or the one kept for unattended signing. → what cosmos/vault-signer.mjs `load` returns.
 */
export async function loadForCosmos({ id, password }, deps = {}) {
  const info = shareInfo(id);
  const row = listWalletBookRows().find(r => r.id === id && r.is_vault);
  if (!info?.file_present || !row) throw new Error("No vault share with that id.");
  if (info.type !== "fast") throw new Error(`${row.name} signs with another device, and signing on Cosmos that way is not built.`);
  const pass = password || keptPassword(id);
  if (!pass) { const e = new Error(`Enter the password of ${row.name}.`); e.code = "password_required"; throw e; }
  const load = deps.loadAccount ?? (await import("./vultisig-account.mjs")).loadVultisigAccount;
  const { vault } = await load({ vultPath: shareFile(id), password: pass });
  const { Chain } = await import("@vultisig/sdk");
  return { vault, Chain, name: row.name, expected: info.cosmos_address };
}

/** Every vault share in the wallet list, with what is known about each. */
export function listShares() {
  return listWalletBookRows().filter(r => r.is_vault).map(r => ({
    id: r.id, name: r.name, address: r.address, kind: r.kind, role: r.role, unattended: passwordStored(r.id), touch: touchStored(r.id), daily_buy_limit_usd: r.daily_buy_limit_usd ?? null,
    show_on_portfolio: !!r.show_on_portfolio, show_on_uniswap: !!r.show_on_uniswap,
    ...(shareInfo(r.id) ?? { file_present: false }),
  }));
}

/** Take a share out of the app. The owner's own copy of the file, and the vault itself, are untouched. */
export function removeShare(id) {
  const row = listWalletBookRows().find(r => r.id === id && r.is_vault);
  if (!row) throw new Error("No vault share with that id.");
  deleteWallet(id);
  try { deleteSecret(vaultSecret(id)); } catch { /* none was stored */ }
  try { deleteSecret(vaultTouchSecret(id)); } catch { /* none was stored */ }
  for (const f of [shareFile(id), infoFile(id)]) { try { unlinkSync(f); } catch {} }
  return { removed: id, name: row.name };
}

// ── Unattended signing with a Fast Vault (owner's choice, 2026-12-03) ────────
//
// The owner asked for Fast Vaults to be usable by strategies: "I personally am moving more
// towards that setup." A Fast Vault's other party is Vultisig's server, which co-signs for
// whoever presents the share and the vault password. So unattended signing needs the password
// kept where the app can read it without the owner: the Keychain, under `vaultSecret(id)`.
//
// What that means, and what the owner was told before saying yes: THE PASSWORD IS THE WHOLE
// SECOND FACTOR. With the share and the password both on this Mac, whoever controls the Mac can
// sign alone, the same exposure as a key in the Keychain. What is still gained over a key
// wallet: the whole private key never exists in one place. What is added: nothing can be signed
// while Vultisig's server is unreachable. So: working funds only, and a daily buy limit.
//
//   - Only a Fast Vault. A Secure Vault needs its other device for every signature, always.
//   - Opt in per vault, and the password is proved before it is kept: the share and the server
//     sign a message that moves nothing, and the signature must be this vault's.
//   - Stopping it deletes the password and sets the vault back to Manual. So does removing the share.
//   - The ten-minute memory above is separate and unchanged: that one is for the owner's own clicks.

/** Is this vault's password kept, so strategies can sign with it unattended? Never the password. */
export const passwordStored = id => hasSecret(vaultSecret(id));

/** Keep a Fast Vault's password for unattended signing, after proving it signs. → { id, stored: true } */
export async function storePassword({ id, password }, deps = {}) {
  const info = shareInfo(id), row = listWalletBookRows().find(r => r.id === id && r.is_vault);
  if (!info || !row) throw new Error("No vault share with that id.");
  if (info.kind !== "fast_vault") throw new Error(`${row.name} is a Secure Vault: every signature needs its other device, so nothing can sign with it unattended.`);
  if (!info.file_present) throw new Error("The share file is missing from this computer. Remove this entry and add the share again.");
  if (!password) throw new Error("Enter the vault password.");
  const loadAccount = deps.loadAccount ?? (async o => (await import("./vultisig-account.mjs")).loadVultisigAccount(o));
  const account = await loadAccount({ vultPath: shareFile(id), password });
  if (account.address && account.address.toLowerCase() !== row.address) throw new Error(`The share on disk belongs to ${short(account.address)}, not to this entry (${short(row.address)}).`);
  // signDigest only returns a signature that recovers to the vault's address: a wrong password never gets this far.
  await account.signDigest(hashMessage(`AgentSignal Trader: allow unattended signing with this vault. This signature moves no funds. ${new Date().toISOString()}`), {});
  setSecret(vaultSecret(id), password);
  return { id, name: row.name, stored: true };
}

/** Stop unattended signing: the password is deleted and the vault is Manual again. */
export function removeStoredPassword(id) {
  const row = listWalletBookRows().find(r => r.id === id && r.is_vault);
  if (!row) throw new Error("No vault share with that id.");
  try { deleteSecret(vaultSecret(id)); } catch { /* none was stored */ }
  setWalletMeta(id, { role: "manual" });
  return { id, name: row.name, stored: false };
}

// ── Touch ID in place of typing the password (2026-12-07) ────────────────────
//
// Owner: "Only requiring the touch id to trade?" With fingerprint protection on (secrets.mjs)
// a Fast Vault's password can be kept sealed under `vaultTouchSecret(id)`: every signature the
// owner starts then asks for a touch, not the password. It is a different item from the one
// above on purpose: this one never lets a strategy sign (the vault stays Manual), it is never
// stored plainly, and turning fingerprint protection off deletes it.
// Only a Fast Vault: a Secure Vault's second signer is another device, which no touch here replaces.

/** Is this vault's password kept behind Touch ID for the owner's own signatures? Never the password. */
export const touchStored = id => hasSecret(vaultTouchSecret(id));

/** Keep a Fast Vault's password behind Touch ID, after proving it signs. → { id, touch: true } */
export async function storeTouchPassword({ id, password }, deps = {}) {
  const info = shareInfo(id), row = listWalletBookRows().find(r => r.id === id && r.is_vault);
  if (!info || !row) throw new Error("No vault share with that id.");
  if (info.kind !== "fast_vault") throw new Error(`${row.name} is a Secure Vault: every signature needs its other device, and Touch ID on this Mac cannot stand in for it.`);
  if (!info.file_present) throw new Error("The share file is missing from this computer. Remove this entry and add the share again.");
  if (!fingerprintState().on) throw new Error("Turn on fingerprint protection first (Settings → Wallets, \"Require my fingerprint\").");
  if (!password) throw new Error("Enter the vault password.");
  const loadAccount = deps.loadAccount ?? (async o => (await import("./vultisig-account.mjs")).loadVultisigAccount(o));
  const account = await loadAccount({ vultPath: shareFile(id), password });
  if (account.address && account.address.toLowerCase() !== row.address) throw new Error(`The share on disk belongs to ${short(account.address)}, not to this entry (${short(row.address)}).`);
  await account.signDigest(hashMessage(`AgentSignal Trader: use Touch ID for this vault's password. This signature moves no funds. ${new Date().toISOString()}`), {});
  setSecret(vaultTouchSecret(id), password);
  remembered.delete(id);
  return { id, name: row.name, touch: true };
}

/** Stop: the sealed password is deleted and the vault asks for its password again. */
export function removeTouchPassword(id) {
  const row = listWalletBookRows().find(r => r.id === id && r.is_vault);
  if (!row) throw new Error("No vault share with that id.");
  try { deleteSecret(vaultTouchSecret(id)); } catch { /* none was stored */ }
  return { id, name: row.name, touch: false };
}

/**
 * Sign with a Fast Vault and nobody at the screen. `run` is the same kind of function `startSigning` takes
 * (lp/send.mjs `vaultRun`): it gets the share, the stored password and the vault's address, and returns what it did.
 * Throws when unattended signing was not allowed for this vault. No QR code is ever shown: there is nobody to scan it.
 */
export async function signUnattended(id, run) {
  const info = shareInfo(id), row = listWalletBookRows().find(r => r.id === id && r.is_vault);
  if (!info || !row) throw new Error("No vault share with that id.");
  if (info.kind !== "fast_vault") throw new Error(`${row.name} is a Secure Vault and cannot sign unattended.`);
  if (!info.file_present) throw new Error(`The share file of ${row.name} is missing from this computer.`);
  const password = getSecret(vaultSecret(id));
  if (!password) throw new Error(`Unattended signing is not allowed for ${row.name}: its password is not stored. Allow it in Settings → Wallets.`);
  return run({ vultPath: shareFile(id), password, address: row.address, kind: info.kind, setStage: text => console.log(`[vault] ${row.name}: ${text}`) });
}

// ── Signing with the other party ─────────────────────────────────────────────

const JOB_TIMEOUT_MS = 5 * 60_000;
const jobs = new Map();

// Passwords the owner asked to be remembered: id → { password, until }. Memory only.
export const REMEMBER_MS = 10 * 60_000;
const remembered = new Map();
const recall = (id, now = Date.now()) => { const r = remembered.get(id); if (r && r.until > now) return r.password; remembered.delete(id); return ""; };
/**
 * Seconds a vault's password is still remembered for; 0 when it is not. Never the password.
 * HELD_BY_TOUCH when the app holds it behind Touch ID (for the owner's touch, or opened at
 * app start for unattended signing): the pages then ask for no password.
 */
export const HELD_BY_TOUCH = 9_999_999;
export function passwordRemembered(id, now = Date.now()) {
  if (recall(id, now)) return Math.ceil((remembered.get(id).until - now) / 1000);
  return hasSecret(vaultTouchSecret(id)) || hasSecret(vaultSecret(id)) ? HELD_BY_TOUCH : 0;
}
/**
 * The password the app holds for a vault without the owner typing it: remembered for ten
 * minutes, kept for unattended signing, or kept behind Touch ID. The last asks for a touch
 * (and so may the second, when the keys have not been unlocked since the app started); no
 * touch throws, and nothing is signed. "" when none is held.
 */
function keptPassword(id) {
  const r = recall(id);
  if (r) return r;
  if (hasSecret(vaultSecret(id))) return getSecret(vaultSecret(id));
  if (hasSecret(vaultTouchSecret(id))) return getSecret(vaultTouchSecret(id));
  return "";
}
export function forgetPassword(id) { const had = remembered.delete(id); return { forgotten: had }; }

const publicJob = j => ({
  id: j.id, vault_id: j.vault_id, status: j.status, purpose: j.purpose,
  qr_svg: j.status === "waiting" || j.status === "joined" ? j.qr_svg : null,      // useless once signing is over
  joined: j.joined, required: j.required, message: j.message,
  stage: j.stage ?? null,                 // set once both have signed and the app is waiting to see the transaction on chain
  result: j.result, error: j.error, started_at: j.started_at,
});

export function getJob(id) {
  const j = jobs.get(id);
  return j ? publicJob(j) : null;
}

export function cancelJob(id) {
  const j = jobs.get(id);
  if (!j) return null;
  // After both have signed there is nothing left to cancel: the transaction is on its way.
  if (!["done", "failed", "cancelled"].includes(j.status) && !j.stage) { j.status = "cancelled"; j.abort.abort(); }
  return publicJob(j);
}

/**
 * Sign one 32-byte digest with a vault share and its other party. Returns at
 * once with a job; the page polls `getJob` for the QR code and the outcome.
 *   starting → waiting (QR shown) → joined → done | failed | cancelled
 * `loadAccount` and `qrSvg` are replaceable for tests.
 */
export function startSigning({ id, password, digest = null, purpose, message = null, run = null, remember = false }, deps = {}) {
  const typed = !!password;
  password = password || keptPassword(id);
  const info = shareInfo(id);
  const row = listWalletBookRows().find(r => r.id === id && r.is_vault);
  if (!info || !row) throw new Error("No vault share with that id.");
  if (!info.file_present) throw new Error("The share file is missing from this computer. Remove this entry and add the share again.");
  if (info.encrypted && !password) { const e = new Error("This share is encrypted. Enter its password."); e.code = "password_required"; throw e; }
  for (const j of jobs.values()) {
    if (j.vault_id === id && ["starting", "waiting", "joined"].includes(j.status)) throw new Error("A signature with this vault is already waiting. Finish or cancel it first.");
  }

  const job = {
    id: randomBytes(8).toString("hex"), vault_id: id, purpose, message, status: "starting",
    qr_svg: null, joined: 0, required: null, result: null, error: null,
    started_at: new Date().toISOString(), abort: new AbortController(),
  };
  jobs.set(job.id, job);
  if (jobs.size > 40) jobs.delete(jobs.keys().next().value);

  const loadAccount = deps.loadAccount ?? (async o => (await import("./vultisig-account.mjs")).loadVultisigAccount(o));
  const qrSvg = deps.qrSvg ?? (async payload => (await import("qrcode")).default.toString(payload, { type: "svg", margin: 2, errorCorrectionLevel: "L" }));
  const timer = setTimeout(() => { if (["starting", "waiting", "joined"].includes(job.status)) { job.status = "failed"; job.error = "Nothing was approved within 5 minutes, so the request was dropped. Nothing was signed."; job.abort.abort(); } }, deps.timeoutMs ?? JOB_TIMEOUT_MS);
  timer.unref?.();

  (async () => {
    try {
      const callbacks = {
        signal: job.abort.signal,
        onQRCodeReady: async payload => {
          try { job.qr_svg = await qrSvg(payload); if (job.status === "starting") job.status = "waiting"; }
          catch (e) { job.error = `The QR code could not be drawn: ${e.message}`; }
        },
        onDeviceJoined: (_device, total, required) => { job.joined = total; job.required = required; if (job.status === "waiting" || job.status === "starting") job.status = "joined"; },
        setStage: text => { job.stage = String(text); },
      };
      let result;
      if (run) {
        // The caller signs something of its own (a transaction). It gets the share and the callbacks.
        result = await run({ vultPath: shareFile(id), password: password || undefined, address: row.address, kind: info.kind, ...callbacks });
      } else {
        const account = await loadAccount({ vultPath: shareFile(id), password: password || undefined });
        if (account.address && account.address.toLowerCase() !== row.address) throw new Error(`The share on disk belongs to ${short(account.address)}, not to this entry (${short(row.address)}).`);
        // signDigest only returns a signature that recovers to the vault's address.
        result = { signature: await account.signDigest(digest, callbacks), address: row.address };
      }
      // Once both have signed (a stage is set), the outcome is reported even if the owner closed the dialog.
      if ((job.status === "cancelled" || job.status === "failed") && !job.stage) return;
      // It signed, so the password was right. Ten minutes from when it was typed, not from each use.
      if (remember && typed) remembered.set(id, { password, until: Date.now() + (deps.rememberMs ?? REMEMBER_MS) });
      job.result = result;
      job.status = "done";
    } catch (e) {
      if (job.status === "cancelled" || job.status === "failed") return;
      job.status = "failed";
      job.error = String(e?.message ?? e).split("\n")[0].slice(0, 300);
    } finally {
      clearTimeout(timer);
    }
  })();

  return publicJob(job);
}

/** What a Secure Vault's pairing test asks the other device to approve. Shown to the owner before and after. */
export const TEST_TRANSACTION = "Send 0.000000000000000001 ETH (1 wei) on Base from this vault to itself";

/**
 * Sign the smallest possible transaction: 1 wei on Base from the vault to its
 * own address. It has to be a real transaction because that is the only thing
 * the other device can be shown and asked to sign (see the notes at the top of
 * this file). This app checks the signature against the vault's address and
 * discards it; it does not broadcast. The other device does: the transaction
 * goes out, moving 1 wei from the vault to itself and paying a network fee
 * (about 0.0000001 ETH when first run).
 */
async function signTestTransaction({ vultPath, password, address, signal, onQRCodeReady, onDeviceJoined }) {
  const { Vultisig, MemoryStorage, Chain } = await import("@vultisig/sdk");
  const sdk = new Vultisig({ storage: new MemoryStorage(), onPasswordRequired: password ? async () => password : undefined });
  await sdk.initialize();
  const content = readFileSync(vultPath, "utf8");
  const vault = await sdk.importVault(content, sdk.isVaultEncrypted(content) ? password : undefined);
  const chain = Chain.Base;
  const from = await vault.address(chain);
  if (from.toLowerCase() !== address) throw new Error(`The share on disk belongs to ${short(from)}, not to this entry (${short(address)}).`);
  const transaction = await vault.prepareSendTx({ coin: { chain, address: from, decimals: 18, ticker: "ETH" }, receiver: from, amount: 1n });
  const messageHashes = await vault.extractMessageHashes(transaction);
  if (messageHashes.length !== 1) throw new Error(`Expected one thing to sign for the test transaction, got ${messageHashes.length}.`);
  const sig = await vault.sign({ transaction, chain, messageHashes }, { signal, onQRCodeReady, onDeviceJoined });
  const { toCheckedEvmSignature } = await import("./vultisig-account.mjs");
  await toCheckedEvmSignature(sig, "0x" + String(messageHashes[0]).replace(/^0x/, ""), address);     // throws unless it is this vault's signature
  return { address, sent_by: "the other device" };              // this app broadcasts nothing; the device that approved does
}

/**
 * The pairing test: prove this share and the vault's other party can sign
 * together, and that the result is this vault's signature. Nothing is sent.
 *   Secure Vault  the test transaction above, approved on the other device.
 *   Fast Vault    a short message, co-signed by VultiServer with the password.
 */
export function startPairingTest({ id, password }, deps = {}) {
  if (shareInfo(id)?.kind === "secure_vault") {
    return startSigning({ id, password, purpose: "pairing_test", message: TEST_TRANSACTION, run: deps.signTest ?? signTestTransaction }, deps);
  }
  const message = `AgentSignal Trader pairing test. This signature moves no funds. ${new Date().toISOString()}`;
  return startSigning({ id, password, digest: hashMessage(message), purpose: "pairing_test", message }, deps);
}

/** Tests only. */
export function _clearJobs() { jobs.clear(); remembered.clear(); }
