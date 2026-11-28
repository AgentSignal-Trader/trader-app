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
 * One key covers the chains that share a key (cosmos1, osmo1, akash1, …).
 * Injective and TX derive their accounts differently and are not covered.
 */
import { DirectSecp256k1Wallet } from "@cosmjs/proto-signing";
import { getSecret, setSecret, secretStoreKind, cosmosSecret } from "../secrets.mjs";
import { insertCosmosKeyWallet, getCosmosKeyRow } from "../db.mjs";
import { COSMOS_CHAINS } from "./chains.mjs";

const HEX_KEY = /^(0x)?[0-9a-fA-F]{64}$/;

/** 32 bytes from what Keplr shows under "View private key" (64 hex characters, with or without 0x). */
export function parseCosmosKey(text) {
  const t = String(text ?? "").trim();
  if (/\s/.test(t) && t.split(/\s+/).length >= 12) throw new Error("That looks like a recovery phrase. Paste the private key instead: in Keplr, the account menu, then View private key.");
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

/** The address a pasted key belongs to, so the owner can check it against Keplr before saving. Stores nothing. */
export async function previewCosmosKey(text) {
  return { address: await cosmosAddressOfKey(parseCosmosKey(text)) };
}

/** Save a key wallet. `known`: addresses already in the wallet list. */
export async function addCosmosKey({ name, key, known = [] }) {
  const clean = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!clean) throw new Error("A wallet needs a name.");
  if (secretStoreKind() === "none") throw new Error("A Cosmos key is only kept in the macOS Keychain, and no Keychain is available here. Nothing was saved.");
  const bytes = parseCosmosKey(key);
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
  return { wallet, address: account.address, pubkey: account.pubkey, chain, name: row.name };
}
