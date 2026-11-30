/**
 * Cosmos wallets the app holds a key for (a key exported from Keplr).
 *
 * The key lives in the macOS Keychain and nowhere else: never in the database,
 * never in .env. Without a Keychain the wallet is refused, not stored in a file.
 *
 * The wallet's row in `wallets` carries the marker KEY_COSMOS in its key
 * column, so nothing that signs with an EVM key (listWallets, the trading
 * wallet, Uniswap) is ever handed it. A Cosmos key is 32 bytes like an EVM key
 * and would "work" as one, on an address its owner has never seen.
 *
 * A recovery phrase can be given instead of a key. The app derives the Cosmos
 * key from it the way Keplr does (m/44'/118'/0'/0/account), keeps that one key,
 * and does not store the phrase anywhere. A phrase controls every account on
 * every chain made from it, which is why only the one derived key is kept.
 *
 * One key covers the chains that share a key (cosmos1, osmo1, akash1, …).
 * Injective and TX derive their accounts differently and are not covered.
 */
import { DirectSecp256k1Wallet } from "@cosmjs/proto-signing";
import { Bip39, EnglishMnemonic, Slip10, Slip10Curve, Secp256k1, sha256 } from "@cosmjs/crypto";
import { makeCosmoshubPath } from "@cosmjs/amino";
import { getSecret, setSecret, secretStoreKind, cosmosSecret } from "../secrets.mjs";
import { insertCosmosKeyWallet, getCosmosKeyRow } from "../db.mjs";
import { COSMOS_CHAINS } from "./chains.mjs";

const HEX_KEY = /^(0x)?[0-9a-fA-F]{64}$/;

/** 32 bytes from what Keplr shows under "View private key" (64 hex characters, with or without 0x). */
export function parseCosmosKey(text) {
  const t = String(text ?? "").trim();
  if (!HEX_KEY.test(t)) throw new Error("Not a private key: it should be 64 characters, 0-9 and a-f.");
  const bytes = Uint8Array.from(Buffer.from(t.replace(/^0x/, ""), "hex"));
  if (bytes.every(b => b === 0)) throw new Error("Not a private key.");
  return bytes;
}

/** The account a key controls, as a cosmos1 address. */
export async function cosmosAddressOfKey(keyBytes) {
  const wallet = await DirectSecp256k1Wallet.fromKey(keyBytes, "cosmos");
  return (await wallet.getAccounts())[0].address;
}

const words = text => String(text ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
export const looksLikePhrase = text => words(text).length >= 12;
export const MAX_ACCOUNT = 99;

/**
 * The Cosmos key for one account of a recovery phrase: the same derivation
 * Keplr uses, m/44'/118'/0'/0/<account>. The phrase is used here and dropped.
 */
export async function keyFromPhrase(phrase, account = 0) {
  const n = Number(account);
  if (!Number.isInteger(n) || n < 0 || n > MAX_ACCOUNT) throw new Error(`The account number must be between 0 and ${MAX_ACCOUNT}.`);
  const list = words(phrase);
  if (![12, 15, 18, 21, 24].includes(list.length)) throw new Error(`A recovery phrase has 12 or 24 words; this has ${list.length}.`);
  let mnemonic;
  try { mnemonic = new EnglishMnemonic(list.join(" ")); }
  catch { throw new Error("Not a valid recovery phrase: a word is misspelled or out of order."); }
  const seed = await Bip39.mnemonicToSeed(mnemonic);
  return Slip10.derivePath(Slip10Curve.Secp256k1, seed, makeCosmoshubPath(n)).privkey;
}

/** 32 key bytes from whatever was pasted: a private key, or a recovery phrase and an account number. */
export async function keyFromInput(text, { account = 0 } = {}) {
  return looksLikePhrase(text) ? keyFromPhrase(text, account) : parseCosmosKey(text);
}

/** The address a pasted key or phrase belongs to, so the owner can check it against Keplr before saving. Stores nothing. */
export async function previewCosmosKey(text, { account = 0 } = {}) {
  const phrase = looksLikePhrase(text);
  return { address: await cosmosAddressOfKey(await keyFromInput(text, { account })), from: phrase ? "phrase" : "key", account: phrase ? Number(account) : null };
}

/** Save a key wallet. `known`: addresses already in the wallet list. */
export async function addCosmosKey({ name, key, account = 0, known = [] }) {
  const clean = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!clean) throw new Error("A wallet needs a name.");
  if (secretStoreKind() === "none") throw new Error("A Cosmos key is only kept in the macOS Keychain, and no Keychain is available here. Nothing was saved.");
  const bytes = await keyFromInput(key, { account });      // from a phrase, only this derived key is kept
  const address = await cosmosAddressOfKey(bytes);
  const id = "cosmos-" + address.slice(-12);
  if (getCosmosKeyRow(id)) throw new Error("This key is already saved.");
  // An address that is only watched is replaced by the caller; anything else with this address is a clash
  if (known.includes(address)) throw new Error(`${address.slice(0, 10)}…${address.slice(-4)} is already in the wallet list. Remove the watched address first, then add the key.`);
  const secret = cosmosSecret(id);
  const hex = Buffer.from(bytes).toString("hex");
  const there = getSecret(secret);
  if (there && there !== hex) throw new Error("The Keychain already holds a different key under this wallet's name. Nothing was changed.");
  if (!there) setSecret(secret, hex);
  if (getSecret(secret) !== hex) throw new Error("The key could not be read back from the Keychain. Nothing was saved.");
  insertCosmosKeyWallet({ id, name: clean, address });
  return { id, name: clean, address };
}

/**
 * A signer for one wallet on one chain. Reads the key from the Keychain at the
 * moment of signing and checks it still controls the address on the row.
 */
export async function cosmosSigner(walletId, chainKey) {
  const row = getCosmosKeyRow(walletId);
  if (!row) throw new Error("No Cosmos key wallet with that id.");
  const chain = COSMOS_CHAINS.find(c => c.key === chainKey);
  if (!chain) throw new Error("Unknown chain.");
  if (!chain.sharedKey) throw new Error(`${chain.name} derives its accounts differently; this key does not cover it.`);
  const hex = getSecret(cosmosSecret(walletId));
  if (!hex) throw new Error("The key for this wallet is not in the Keychain.");
  const bytes = Uint8Array.from(Buffer.from(hex, "hex"));
  if ((await cosmosAddressOfKey(bytes)) !== row.address) throw new Error("The key in the Keychain does not match this wallet's address. Nothing was signed.");
  const wallet = await DirectSecp256k1Wallet.fromKey(bytes, chain.prefix);
  const [account] = await wallet.getAccounts();
  // The key is read again from the Keychain for each signature and not kept in this object
  const sign = async docBytes => {
    const k = getSecret(cosmosSecret(walletId));
    if (k !== hex) throw new Error("The key in the Keychain changed while this was being prepared. Nothing was signed.");
    return (await Secp256k1.createSignature(sha256(docBytes), Uint8Array.from(Buffer.from(k, "hex")))).toFixedLength().slice(0, 64);
  };
  return { address: account.address, pubkey: account.pubkey, chain, name: row.name, sign, signs_with: "key" };
}
