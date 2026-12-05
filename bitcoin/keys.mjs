/**
 * bitcoin/keys.mjs — Bitcoin wallets the app holds a key for (the Bitcoin account of a Keplr wallet).
 *
 * The same rules as cosmos/keys.mjs: the key lives in the macOS Keychain and nowhere else; without
 * a Keychain the wallet is refused. Its row in `wallets` carries the marker KEY_BITCOIN, so nothing
 * that signs with an EVM key is ever handed it.
 *
 * A recovery phrase can be given instead of a key. The app derives the native segwit key the way
 * Keplr does (m/84'/0'/0'/0/account), keeps that one key, and does not store the phrase.
 * Native segwit (bc1q) only: Keplr's default Bitcoin account is taproot (bc1p), which is another
 * key and not what THORChain is paid from. The owner checks the address shown before saving.
 */
import * as btc from "bitcoinjs-lib";
import { Bip39, EnglishMnemonic, Slip10, Slip10Curve, Secp256k1, Secp256k1Signature, sha256, stringToPath } from "@cosmjs/crypto";
import { getSecret, setSecret, secretStoreKind, bitcoinSecret } from "../secrets.mjs";
import { insertBitcoinKeyWallet, getBitcoinKeyRow } from "../db.mjs";

const HEX_KEY = /^(0x)?[0-9a-fA-F]{64}$/;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const MAX_ACCOUNT = 99;
const words = text => String(text ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
export const looksLikePhrase = text => words(text).length >= 12;

function base58(text) {
  let n = 0n;
  for (const c of text) { const i = B58.indexOf(c); if (i < 0) throw new Error("bad character"); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const zeros = text.match(/^1*/)[0].length;
  return Uint8Array.from([...new Uint8Array(zeros), ...Buffer.from(n === 0n ? "" : hex, "hex")]);
}

/** 32 bytes from a private key: 64 hex characters, or the WIF form wallets export (starts K or L). */
export function parseBitcoinKey(text) {
  const t = String(text ?? "").trim();
  let bytes;
  if (HEX_KEY.test(t)) bytes = Uint8Array.from(Buffer.from(t.replace(/^0x/, ""), "hex"));
  else if (/^[KL][1-9A-HJ-NP-Za-km-z]{51}$/.test(t)) {
    const raw = base58(t), body = raw.slice(0, -4);
    const sum = sha256(sha256(body)).slice(0, 4);
    if (raw.length !== 38 || raw[0] !== 0x80 || raw[33] !== 0x01 || !sum.every((b, i) => b === raw[34 + i])) throw new Error("Not a private key: its checksum does not match.");
    bytes = raw.slice(1, 33);
  } else throw new Error("Not a private key: it should be 64 characters (0-9, a-f), or start with K or L.");
  if (bytes.every(b => b === 0)) throw new Error("Not a private key.");
  return bytes;
}

/** The native segwit key for one account of a recovery phrase, m/84'/0'/0'/0/<account>. The phrase is used here and dropped. */
export async function keyFromPhrase(phrase, account = 0) {
  const n = Number(account);
  if (!Number.isInteger(n) || n < 0 || n > MAX_ACCOUNT) throw new Error(`The account number must be between 0 and ${MAX_ACCOUNT}.`);
  const list = words(phrase);
  if (![12, 15, 18, 21, 24].includes(list.length)) throw new Error(`A recovery phrase has 12 or 24 words; this has ${list.length}.`);
  let mnemonic;
  try { mnemonic = new EnglishMnemonic(list.join(" ")); }
  catch { throw new Error("Not a valid recovery phrase: a word is misspelled or out of order."); }
  return Slip10.derivePath(Slip10Curve.Secp256k1, await Bip39.mnemonicToSeed(mnemonic), stringToPath(`m/84'/0'/0'/0/${n}`)).privkey;
}
export const keyFromInput = async (text, { account = 0 } = {}) => (looksLikePhrase(text) ? keyFromPhrase(text, account) : parseBitcoinKey(text));

async function publicKey(keyBytes) { return Buffer.from(Secp256k1.compressPubkey((await Secp256k1.makeKeypair(keyBytes)).pubkey)); }
/** The bc1q address a key controls. */
export async function bitcoinAddressOfKey(keyBytes) { return btc.payments.p2wpkh({ pubkey: await publicKey(keyBytes), network: btc.networks.bitcoin }).address; }

/** The address a pasted key or phrase belongs to, so the owner can check it against Keplr before saving. Stores nothing. */
export async function previewBitcoinKey(text, { account = 0 } = {}) {
  const phrase = looksLikePhrase(text);
  return { address: await bitcoinAddressOfKey(await keyFromInput(text, { account })), from: phrase ? "phrase" : "key", account: phrase ? Number(account) : null };
}

/** Save a key wallet. `known`: addresses already in the wallet list. */
export async function addBitcoinKey({ name, key, account = 0, known = [] }) {
  const clean = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!clean) throw new Error("A wallet needs a name.");
  if (secretStoreKind() === "none") throw new Error("A Bitcoin key is only kept in the macOS Keychain, and no Keychain is available here. Nothing was saved.");
  const bytes = await keyFromInput(key, { account });      // from a phrase, only this derived key is kept
  const address = await bitcoinAddressOfKey(bytes);
  const id = "btc-" + address.slice(-12);
  if (getBitcoinKeyRow(id)) throw new Error("This key is already saved.");
  if (known.includes(address)) throw new Error(`${address.slice(0, 10)}…${address.slice(-4)} is already in the wallet list. Remove the watched address first, then add the key.`);
  const secret = bitcoinSecret(id), hex = Buffer.from(bytes).toString("hex"), there = getSecret(secret);
  if (there && there !== hex) throw new Error("The Keychain already holds a different key under this wallet's name. Nothing was changed.");
  if (!there) setSecret(secret, hex);
  if (getSecret(secret) !== hex) throw new Error("The key could not be read back from the Keychain. Nothing was saved.");
  insertBitcoinKeyWallet({ id, name: clean, address });
  return { id, name: clean, address };
}

/** Signs every input of a PSBT with one key. Each signature is checked against the key before it is kept. */
export async function signPsbtWithKey(psbtHex, keyBytes) {
  const pubkey = await publicKey(keyBytes);
  const psbt = btc.Psbt.fromHex(psbtHex, { network: btc.networks.bitcoin });
  // bitcoinjs asks for 64 bytes, r then s; cosmjs signs with the low s Bitcoin requires
  const signer = { publicKey: pubkey, sign: async hash => Buffer.from((await Secp256k1.createSignature(Uint8Array.from(hash), keyBytes)).toFixedLength().slice(0, 64)) };
  await psbt.signAllInputsAsync(signer);
  const verified = [];
  const check = (pk, hash, sig) => { const p = Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(Uint8Array.from(sig)), Uint8Array.from(hash), Uint8Array.from(pk)); verified.push(p); return true; };
  psbt.validateSignaturesOfAllInputs(check);
  if (!(await Promise.all(verified)).every(Boolean) || verified.length !== psbt.inputCount) throw new Error("A signature did not verify against this wallet's key. Nothing was sent.");
  return psbt.toHex();
}

/** A signer for one wallet. Reads the key from the Keychain at the moment of signing and checks it still controls the row's address. */
export async function bitcoinSigner(walletId) {
  const row = getBitcoinKeyRow(walletId);
  if (!row) throw new Error("No Bitcoin key wallet with that id.");
  const read = async () => {
    const hex = getSecret(bitcoinSecret(walletId));
    if (!hex) throw new Error("The key for this wallet is not in the Keychain.");
    const bytes = Uint8Array.from(Buffer.from(hex, "hex"));
    if ((await bitcoinAddressOfKey(bytes)) !== row.address) throw new Error("The key in the Keychain does not match this wallet's address. Nothing was signed.");
    return bytes;
  };
  await read();
  return { address: row.address, name: row.name, signs_with: "key", signPsbt: async psbtHex => signPsbtWithKey(psbtHex, await read()) };
}
