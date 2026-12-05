/** THORChain account addresses (thor1…). Their key is not the Cosmos one, so no other address gives them. */
import { bech32Decode } from "../cosmos/address.mjs";

export function isThorAddress(a) {
  const d = typeof a === "string" ? bech32Decode(a) : null;
  return d !== null && d.prefix === "thor" && d.bytes.length === 20;
}

/** Every thor1 address in a pasted block of text. */
export const parseThorAddresses = text => [...new Set((String(text ?? "").toLowerCase().match(/\bthor1[02-9ac-hj-np-z]{38}\b/g) ?? []).filter(isThorAddress))];
