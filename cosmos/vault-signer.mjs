/**
 * The Vultisig Fast Vault as a signer for Cosmos transactions.
 *
 * The vault signs a 32-byte digest with the key it derives for the chain
 * (`vault.signBytes`), its server co-signing with the vault password. There
 * is no phone step and no key on this computer. The app builds the
 * transaction, sends the digest to be signed, and sends the transaction
 * itself: cosmos/tx.mjs checks the signature belongs to this account first.
 *
 * Chains: only those the Vultisig SDK derives a key for (Cosmos Hub, Osmosis,
 * Akash). On the others the vault's account can be read but not signed for.
 *
 * The public key has to be in the transaction before it is signed. It is
 * taken from the chain when the account has sent anything before (the chain
 * then stores it). For an account that never has, the vault signs one fixed
 * sentence that is not a transaction, and the key is worked out from that.
 * Either way it is accepted only if it gives this vault's own address.
 */
import { Secp256k1, ExtendedSecp256k1Signature, sha256 } from "@cosmjs/crypto";
import { pubkeyToAddress, encodeSecp256k1Pubkey } from "@cosmjs/amino";
import { COSMOS_CHAINS } from "./chains.mjs";
import { cosmosAddressFor } from "./address.mjs";

export const VAULT_COSMOS_CHAINS = { cosmos: "Cosmos", osmosis: "Osmosis", akash: "Akash" };   // chain key → the SDK's name
const KEY_QUESTION = "AgentSignal Trader: this is not a transaction. It is signed once to read this vault's Cosmos public key.";

const hexBytes = h => Uint8Array.from(Buffer.from(String(h).replace(/^0x/, ""), "hex"));

// DER (0x30 len 0x02 rlen r 0x02 slen s) → r and s as 32-byte arrays
function derToRS(der) {
  let i = 0;
  const byte = () => der[i++];
  if (byte() !== 0x30) throw new Error("unexpected signature format");
  byte();
  const int = () => { if (byte() !== 0x02) throw new Error("unexpected signature format"); const len = byte(); const v = der.slice(i, i + len); i += len; return v; };
  const fit = v => { const t = v.length > 32 ? v.slice(v.length - 32) : v; const out = new Uint8Array(32); out.set(t, 32 - t.length); return out; };
  return { r: fit(int()), s: fit(int()) };
}

/** What the SDK returns for one ECDSA signature → 64 bytes, r then s. */
export function toFixedSignature(sig) {
  const part = sig?.signatures?.[0];
  if (part?.r && part?.s) { const out = new Uint8Array(64); const r = hexBytes(part.r), s = hexBytes(part.s); out.set(r, 32 - r.length); out.set(s, 64 - s.length); return out; }
  const raw = hexBytes(sig?.signature ?? "");
  if (raw[0] === 0x30 && raw.length !== 64 && raw.length !== 65) { const { r, s } = derToRS(raw); const out = new Uint8Array(64); out.set(r, 0); out.set(s, 32); return out; }
  if (raw.length === 64 || raw.length === 65) return raw.slice(0, 64);
  throw new Error("The vault returned a signature in a form the app does not know.");
}

const addressOfPubkey = (pubkey, prefix) => pubkeyToAddress(encodeSecp256k1Pubkey(pubkey), prefix);

/** The account's public key as the chain has it, or null if the account has never sent anything. */
async function pubkeyOnChain(fetcher, chain, address) {
  try {
    const r = await fetcher(`${chain.rest}/cosmos/auth/v1beta1/accounts/${address}`, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return null;
    const d = await r.json();
    const a = d?.account?.base_vesting_account?.base_account ?? d?.account?.base_account ?? d?.account;
    return a?.pub_key?.key ? Uint8Array.from(Buffer.from(a.pub_key.key, "base64")) : null;
  } catch { return null; }
}

/**
 * `load()` returns { vault, Chain } for the unlocked vault (the dashboard
 * supplies it; tests pass a stand-in). `expected` is the vault's cosmos1 address.
 */
export async function vaultCosmosSigner(chainKey, { load, expected, fetcher = fetch, name = "Vultisig vault" }) {
  const chain = COSMOS_CHAINS.find(c => c.key === chainKey);
  if (!chain) throw new Error("Unknown chain.");
  if (!VAULT_COSMOS_CHAINS[chainKey]) throw new Error(`The vault cannot sign on ${chain.name}: Vultisig does not derive a key for it. It can sign on ${Object.keys(VAULT_COSMOS_CHAINS).map(k => COSMOS_CHAINS.find(c => c.key === k).name).join(", ")}.`);
  const address = cosmosAddressFor(expected, chain.prefix);
  if (!address) throw new Error("The vault has no Cosmos address on record. Open the vault's section in Settings once so it is read.");
  const { vault, Chain } = await load();
  const sdkChain = Chain[VAULT_COSMOS_CHAINS[chainKey]];
  const vaultAddress = await vault.address(sdkChain);
  if (vaultAddress !== address) throw new Error(`The vault's address on ${chain.name} is not the one on record. Nothing was signed.`);

  const signDigest = async digest => toFixedSignature(await vault.signBytes({ data: "0x" + Buffer.from(digest).toString("hex"), chain: sdkChain }));

  let pubkey = await pubkeyOnChain(fetcher, chain, address);
  if (pubkey && addressOfPubkey(pubkey, chain.prefix) !== address) pubkey = null;
  if (!pubkey) {
    const digest = sha256(new TextEncoder().encode(KEY_QUESTION));
    const sig = await signDigest(digest);
    for (const rec of [0, 1]) {
      try {
        const full = Secp256k1.recoverPubkey(new ExtendedSecp256k1Signature(sig.slice(0, 32), sig.slice(32), rec), digest);
        const candidate = Secp256k1.compressPubkey(full);
        if (addressOfPubkey(candidate, chain.prefix) === address) { pubkey = candidate; break; }
      } catch { /* not this one */ }
    }
    if (!pubkey) throw new Error("The vault's public key could not be worked out for this address. Nothing was signed.");
  }
  return { address, pubkey, chain, name, sign: docBytes => signDigest(sha256(docBytes)), signs_with: "vault" };
}
