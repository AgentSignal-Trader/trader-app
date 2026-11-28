/**
 * Cosmos account addresses (bech32: cosmos1…, osmo1…, akash1…).
 *
 * The bech32 coding is written out here (BIP-173, about forty lines) so the
 * app does not lean on a library that only happens to be installed because
 * another package needs it.
 */
import { COSMOS_CHAINS } from "./chains.mjs";

const ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
const expand = prefix => [...[...prefix].map(c => c.charCodeAt(0) >>> 5), 0, ...[...prefix].map(c => c.charCodeAt(0) & 31)];

// Regroup bits: 8 → 5 with padding when encoding, 5 → 8 without when decoding
function regroup(data, from, to, pad) {
  let acc = 0, bits = 0;
  const out = [], max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) { bits -= to; out.push((acc >>> bits) & max); }
  }
  if (pad) { if (bits) out.push((acc << (to - bits)) & max); }
  else if (bits >= from || ((acc << (to - bits)) & max)) return null;
  return out;
}

/** { prefix, bytes } or null (wrong characters, mixed case, bad checksum). */
export function bech32Decode(text) {
  const s = String(text ?? "");
  if (s !== s.toLowerCase() || s.length > 90) return null;
  const at = s.lastIndexOf("1");
  if (at < 1 || at + 7 > s.length) return null;
  const prefix = s.slice(0, at);
  const words = [...s.slice(at + 1)].map(c => ALPHABET.indexOf(c));
  if (words.includes(-1)) return null;
  if (polymod([...expand(prefix), ...words]) !== 1) return null;
  const bytes = regroup(words.slice(0, -6), 5, 8, false);
  return bytes ? { prefix, bytes } : null;
}

export function bech32Encode(prefix, bytes) {
  const words = regroup(bytes, 8, 5, true);
  const mod = polymod([...expand(prefix), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = [0, 1, 2, 3, 4, 5].map(i => (mod >>> (5 * (5 - i))) & 31);
  return prefix + "1" + [...words, ...check].map(w => ALPHABET[w]).join("");
}

const PREFIXES = new Set(COSMOS_CHAINS.map(c => c.prefix));
const SHARED = new Set(COSMOS_CHAINS.filter(c => c.sharedKey).map(c => c.prefix));

function decodeCosmos(a) {
  const d = bech32Decode(a);
  return d && PREFIXES.has(d.prefix) && d.bytes.length === 20 ? d : null;
}

/** A valid account address on one of the chains the app reads. */
export const isCosmosAddress = a => typeof a === "string" && decodeCosmos(a) !== null;

/**
 * The same account on another chain, or null when that chain derives a
 * different key (an inj1 or core1 address says nothing about cosmos1).
 */
export function cosmosAddressFor(a, prefix) {
  const d = decodeCosmos(a);
  if (!d) return null;
  if (d.prefix === prefix) return a;
  return SHARED.has(d.prefix) && SHARED.has(prefix) ? bech32Encode(prefix, d.bytes) : null;
}

/**
 * One form per account: an osmo1/akash1/… address becomes its cosmos1 twin, so
 * the same account pasted from two chains is listed once. inj1 and core1 stay.
 */
export const normalizeCosmosAddress = a => cosmosAddressFor(a, "cosmos") ?? a;

/** Every Cosmos address in a pasted blob, normalised, de-duplicated, in order. */
export function parseCosmosAddresses(text) {
  const seen = new Set(), out = [];
  for (const raw of String(text ?? "").match(/\b[a-z]{2,10}1[02-9ac-hj-np-z]{38}\b/g) ?? []) {
    if (!isCosmosAddress(raw)) continue;
    const a = normalizeCosmosAddress(raw);
    if (!seen.has(a)) { seen.add(a); out.push(a); }
  }
  return out;
}
