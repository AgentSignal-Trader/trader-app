/**
 * raydium/client.mjs — the Raydium library, loaded for one wallet address. No key: the library
 * only builds transactions here; signing is solana/send.mjs.
 * Reading an owner's positions is an indexed lookup, so this needs ALCHEMY_API_KEY with Solana on.
 */
import { rpcUrls, indexed } from "../solana/rpc.mjs";

let libs = null;
export async function lib() {
  if (!libs) {
    const [sdk, web3, bn] = await Promise.all([import("@raydium-io/raydium-sdk-v2"), import("@solana/web3.js"), import("bn.js")]);
    libs = { sdk: sdk.default ?? sdk, web3, BN: bn.default ?? bn };
  }
  return libs;
}

const loaded = new Map();
/** → the library's client for `owner` (base58), kept a few minutes. */
export async function raydiumFor(owner, { env = process.env } = {}) {
  const hit = loaded.get(owner);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.client;
  const { sdk, web3 } = await lib();
  const connection = new web3.Connection(rpcUrls(env)[0], "confirmed");
  const client = await sdk.Raydium.load({ connection, cluster: "mainnet", owner: new web3.PublicKey(owner), disableFeatureCheck: true, disableLoadToken: true, blockhashCommitment: "confirmed" });
  loaded.set(owner, { at: Date.now(), client });
  if (loaded.size > 12) loaded.delete(loaded.keys().next().value);
  return client;
}
export const canList = (env = process.env) => indexed(env);
