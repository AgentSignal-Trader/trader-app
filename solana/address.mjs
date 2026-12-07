/** Solana addresses: base58, 32 bytes. Written out so the wallet list does not load the Solana library to recognise one. */
export const SOL_CHAIN_ID = 501;                // the app's own number for Solana, beside its EVM chain ids (as on toknwrks)
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SHAPE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function base58Decode(text) {
  let n = 0n;
  for (const c of String(text)) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const zeros = String(text).match(/^1*/)[0].length;
  return Uint8Array.from([...new Uint8Array(zeros), ...Buffer.from(n === 0n ? "" : hex, "hex")]);
}
export function base58Encode(bytes) {
  let n = BigInt("0x" + (Buffer.from(bytes).toString("hex") || "0")), out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}

/** Shape only: 32 bytes in base58. It does not prove the address is a wallet. */
// A mistyped Cosmos, THORChain or Bitcoin address (prefix, "1", lowercase) can still be 32 bytes of base58:
// it is somebody's typo, never a Solana address.
const BECH32_LOOK = /^[a-z]{2,12}1[02-9ac-hj-np-z]{38,}$/;
export const isSolanaAddress = a => typeof a === "string" && SHAPE.test(a) && !BECH32_LOOK.test(a) && base58Decode(a)?.length === 32;

/** Every Solana address in a pasted block of text. */
export const parseSolanaAddresses = text => [...new Set((String(text ?? "").match(/(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{32,44}(?![A-Za-z0-9])/g) ?? []).filter(isSolanaAddress))];
