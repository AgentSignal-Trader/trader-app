/**
 * solana/keys.mjs — Solana wallets the app holds a key for (a Phantom or Solflare account).
 *
 * The same rules as cosmos/keys.mjs and bitcoin/keys.mjs: the key lives in the macOS Keychain
 * and nowhere else; without a Keychain the wallet is refused. Its row in `wallets` carries the
 * marker KEY_SOLANA, so nothing that signs with an EVM key is ever handed it.
 *
 * What can be pasted:
 *   a private key   as Phantom exports it (base58, 64 bytes), as Solflare or the CLI write it
 *                   (a list of 64 numbers), or the 32-byte seed in base58 or hex
 *   a recovery phrase with an account number: m/44'/501'/<account>'/0', what Phantom and
 *                   Solflare derive. Only that derived key is kept; the phrase is not stored.
 * The owner checks the address shown before saving.
 */
import { Bip39, EnglishMnemonic, Slip10, Slip10Curve, Slip10RawIndex } from "@cosmjs/crypto";
import { getSecret, setSecret, secretStoreKind, solanaSecret } from "../secrets.mjs";
import { insertSolanaKeyWallet, getSolanaKeyRow } from "../db.mjs";
import { base58Decode } from "./address.mjs";

export const MAX_ACCOUNT = 99;
const words = text => String(text ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
export const looksLikePhrase = text => words(text).length >= 12 && !String(text).trim().startsWith("[");
const web3 = () => import("@solana/web3.js");

/** The 32-byte seed of a pasted private key. A 64-byte key carries its public key; the two must agree. */
export async function parseSolanaKey(text) {
  const t = String(text ?? "").trim();
  let bytes = null;
  if (/^\[[\s\d,]+\]$/.test(t)) { try { bytes = Uint8Array.from(JSON.parse(t)); } catch {} }
  else if (/^(0x)?([0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/.test(t)) bytes = Uint8Array.from(Buffer.from(t.replace(/^0x/, ""), "hex"));
  else if (/^[1-9A-HJ-NP-Za-km-z]{43,90}$/.test(t)) bytes = base58Decode(t);
  if (!bytes || (bytes.length !== 32 && bytes.length !== 64)) throw new Error("Not a Solana private key: paste the key as Phantom or Solflare exports it, or a recovery phrase.");
  const seed = bytes.slice(0, 32);
  if (seed.every(b => b === 0)) throw new Error("Not a private key.");
  if (bytes.length === 64) {
    const { Keypair } = await web3();
    if (!Buffer.from(Keypair.fromSeed(seed).publicKey.toBytes()).equals(Buffer.from(bytes.slice(32)))) throw new Error("Not a Solana private key: its two halves do not belong together.");
  }
  return seed;
}

/** The key for one account of a recovery phrase, m/44'/501'/<account>'/0'. The phrase is used here and dropped. */
export async function keyFromPhrase(phrase, account = 0) {
  const n = Number(account);
  if (!Number.isInteger(n) || n < 0 || n > MAX_ACCOUNT) throw new Error(`The account number must be between 0 and ${MAX_ACCOUNT}.`);
  const list = words(phrase);
  if (![12, 15, 18, 21, 24].includes(list.length)) throw new Error(`A recovery phrase has 12 or 24 words; this has ${list.length}.`);
  let mnemonic;
  try { mnemonic = new EnglishMnemonic(list.join(" ")); }
  catch { throw new Error("Not a valid recovery phrase: a word is misspelled or out of order."); }
  const h = Slip10RawIndex.hardened;
  return Slip10.derivePath(Slip10Curve.Ed25519, await Bip39.mnemonicToSeed(mnemonic), [h(44), h(501), h(n), h(0)]).privkey;
}
export const keyFromInput = async (text, { account = 0 } = {}) => (looksLikePhrase(text) ? keyFromPhrase(text, account) : parseSolanaKey(text));

export async function solanaAddressOfKey(seed) { return (await web3()).Keypair.fromSeed(seed).publicKey.toBase58(); }

/** The address a pasted key or phrase belongs to, so the owner can check it against their wallet before saving. Stores nothing. */
export async function previewSolanaKey(text, { account = 0 } = {}) {
  const phrase = looksLikePhrase(text);
  return { address: await solanaAddressOfKey(await keyFromInput(text, { account })), from: phrase ? "phrase" : "key", account: phrase ? Number(account) : null };
}

/** Save a key wallet. `known`: addresses already in the wallet list. */
export async function addSolanaKey({ name, key, account = 0, known = [] }) {
  const clean = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!clean) throw new Error("A wallet needs a name.");
  if (secretStoreKind() === "none") throw new Error("A Solana key is only kept in the macOS Keychain, and no Keychain is available here. Nothing was saved.");
  const seed = await keyFromInput(key, { account });      // from a phrase, only this derived key is kept
  const address = await solanaAddressOfKey(seed);
  const id = "sol-" + address.slice(-12);
  if (getSolanaKeyRow(id)) throw new Error("This key is already saved.");
  if (known.includes(address)) throw new Error(`${address.slice(0, 6)}…${address.slice(-4)} is already in the wallet list. Remove the watched address first, then add the key.`);
  const secret = solanaSecret(id), hex = Buffer.from(seed).toString("hex"), there = getSecret(secret);
  if (there && there !== hex) throw new Error("The Keychain already holds a different key under this wallet's name. Nothing was changed.");
  if (!there) setSecret(secret, hex);
  if (getSecret(secret) !== hex) throw new Error("The key could not be read back from the Keychain. Nothing was saved.");
  insertSolanaKeyWallet({ id, name: clean, address });
  return { id, name: clean, address };
}

/**
 * A signer for one wallet: { address, name, sign(messageBytes) → 64-byte signature }.
 * Reads the key from the Keychain at the moment of signing and checks it still controls the row's address.
 */
export async function solanaSigner(walletId) {
  const row = getSolanaKeyRow(walletId);
  if (!row) throw new Error("No Solana key wallet with that id.");
  const { Keypair } = await web3();
  const read = () => {
    const hex = getSecret(solanaSecret(walletId));
    if (!hex) throw new Error("The key for this wallet is not in the Keychain.");
    const pair = Keypair.fromSeed(Uint8Array.from(Buffer.from(hex, "hex")));
    if (pair.publicKey.toBase58() !== row.address) throw new Error("The key in the Keychain does not match this wallet's address. Nothing was signed.");
    return pair;
  };
  read();
  return { address: row.address, name: row.name, signs_with: "key", keypair: read };
}
