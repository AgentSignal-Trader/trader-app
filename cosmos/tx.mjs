/**
 * Building, pricing, signing and sending a Cosmos transaction, over the
 * chain's REST node only (the same node the balances are read from).
 *
 * Steps, each of which can refuse:
 *   1. the node must say it is the chain we think it is (chain id)
 *   2. the account's number and sequence are read from the chain
 *   3. the transaction is simulated to learn the gas it needs
 *   4. the fee is gas × the chain's published gas price, and is refused above a cap
 *   5. sign (SIGN_MODE_DIRECT), send, and wait until the chain reports the result
 *
 * A transaction that was sent but not yet seen is reported as "sent, not
 * confirmed", never as done.
 *
 * A signer is { address, pubkey, chain, name, sign(signDocBytes) → 64 bytes }.
 * Whoever signs (a key from the Keychain, the vault with its server), the
 * signature is checked against the signer's public key here before anything
 * is sent: a signature that is not this account's never leaves the app.
 */
import { makeAuthInfoBytes, makeSignDoc, encodePubkey } from "@cosmjs/proto-signing";
import { encodeSecp256k1Pubkey } from "@cosmjs/amino";
import { TxRaw, TxBody, SignDoc } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";

export const GAS_MARGIN = 1.4;          // simulation is an estimate; unused gas is not refunded on most chains, so not more
export const MAX_FEE_USD = 2;           // a claim or a swap costs cents; a fee above this means something was read wrong

const message = e => String(e?.message ?? e).split("\n")[0].slice(0, 200);

async function rest(fetcher, chain, path, body) {
  const r = await fetcher(chain.rest + path, {
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.message ? `${chain.name}: ${data.message}` : `${chain.name}: HTTP ${r.status}`);
  return data;
}

/** The gas price the chain publishes for its own token (chain registry, "average"). */
export async function gasPrice(chain, { fetcher = fetch } = {}) {
  const r = await fetcher(`https://raw.githubusercontent.com/cosmos/chain-registry/master/${chain.registry}/chain.json`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`The gas price for ${chain.name} could not be read (HTTP ${r.status}).`);
  const data = await r.json();
  if (data.chain_id !== chain.chainId) throw new Error(`The registry lists ${chain.name} as ${data.chain_id}, not ${chain.chainId}.`);
  const fee = (data.fees?.fee_tokens ?? []).find(f => f.denom === chain.denom);
  const price = fee?.average_gas_price ?? fee?.low_gas_price ?? fee?.fixed_min_gas_price;
  if (!(price > 0)) throw new Error(`No gas price is published for ${chain.name}.`);
  return price;
}

async function accountOf(fetcher, chain, address) {
  const data = await rest(fetcher, chain, `/cosmos/auth/v1beta1/accounts/${address}`);
  // Vesting and other wrapped accounts keep the plain account inside
  const a = data?.account?.base_vesting_account?.base_account ?? data?.account?.base_account ?? data?.account;
  if (a?.account_number == null) throw new Error(`${chain.name}: this account has never been used on the chain.`);
  return { accountNumber: Number(a.account_number), sequence: Number(a.sequence ?? 0) };
}

const bodyBytes = (messages, memo) => TxBody.encode(TxBody.fromPartial({ messages, memo })).finish();
const authBytes = (pubkey, sequence, feeAmount, gas) =>
  makeAuthInfoBytes([{ pubkey: encodePubkey(encodeSecp256k1Pubkey(pubkey)), sequence }], feeAmount, gas, undefined, undefined);
const b64 = bytes => Buffer.from(bytes).toString("base64");

/**
 * What sending `messages` would cost. Signs nothing.
 * `signer` here needs only { address, pubkey, chain }.
 */
export async function estimate(signer, messages, { fetcher = fetch, memo = "", priceUsd = null, feeToken = null } = {}) {
  const { chain } = signer;
  const info = await rest(fetcher, chain, "/cosmos/base/tendermint/v1beta1/node_info");
  const network = info?.default_node_info?.network;
  if (network !== chain.chainId) throw new Error(`The node for ${chain.name} says it is "${network}", not "${chain.chainId}". Nothing was signed.`);
  const account = await accountOf(fetcher, chain, signer.address);
  const body = bodyBytes(messages, memo);
  // Simulation checks everything but the signature, so an empty one is sent
  const sim = await rest(fetcher, chain, "/cosmos/tx/v1beta1/simulate", {
    tx_bytes: b64(TxRaw.encode({ bodyBytes: body, authInfoBytes: authBytes(signer.pubkey, account.sequence, [], 0), signatures: [new Uint8Array()] }).finish()),
  });
  const used = Number(sim?.gas_info?.gas_used);
  if (!(used > 0)) throw new Error(`${chain.name} did not say how much gas this needs.`);
  const gas = Math.ceil(used * GAS_MARGIN);
  // The fee is paid in the chain's own token at its published price, unless the caller names another
  // token the chain accepts for fees: feeToken = { denom, decimals, symbol, priceUsd, gasPrice(gas) }
  const pay = feeToken ?? { denom: chain.denom, decimals: chain.decimals, symbol: chain.symbol, priceUsd, gasPrice: () => gasPrice(chain, { fetcher }) };
  const feeUnits = Math.ceil(gas * await pay.gasPrice(gas));
  const fee = feeUnits / 10 ** pay.decimals;
  const feeUsd = pay.priceUsd != null ? fee * pay.priceUsd : null;
  if (feeUsd != null && feeUsd > MAX_FEE_USD) throw new Error(`The fee works out at $${feeUsd.toFixed(2)}, above the $${MAX_FEE_USD} limit for this kind of transaction. Nothing was signed.`);
  return { ...account, gas, feeUnits, fee, feeUsd, feeSymbol: pay.symbol, feeDenom: pay.denom, body, memo };
}

// Cosmos chains accept only the lower of the two equivalent `s` values
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export function lowS(sig) {
  if (sig.length !== 64) return sig;
  const s = BigInt("0x" + Buffer.from(sig.slice(32)).toString("hex"));
  if (s <= N / 2n) return sig;
  const out = Uint8Array.from(sig);
  out.set(Buffer.from((N - s).toString(16).padStart(64, "0"), "hex"), 32);
  return out;
}

/** Sign what `estimate` priced, send it, and wait for the chain's verdict. */
export async function signAndSend(signer, est, { fetcher = fetch, waitMs = 60_000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const { chain } = signer;
  const auth = authBytes(signer.pubkey, est.sequence, [{ denom: est.feeDenom ?? chain.denom, amount: String(est.feeUnits) }], est.gas);
  const doc = makeSignDoc(est.body, auth, chain.chainId, est.accountNumber);
  const docBytes = SignDoc.encode(doc).finish();
  const signature = lowS(Uint8Array.from(await signer.sign(docBytes)));
  if (signature.length !== 64 || !(await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), sha256(docBytes), signer.pubkey))) {
    throw new Error("The signature that came back is not this account's. Nothing was sent.");
  }
  const raw = TxRaw.encode({ bodyBytes: doc.bodyBytes, authInfoBytes: doc.authInfoBytes, signatures: [signature] }).finish();
  const sent = await rest(fetcher, chain, "/cosmos/tx/v1beta1/txs", { tx_bytes: b64(raw), mode: "BROADCAST_MODE_SYNC" });
  const res = sent?.tx_response;
  if (!res?.txhash) throw new Error(`${chain.name} did not accept the transaction.`);
  if (res.code) throw new Error(`${chain.name} refused the transaction: ${message({ message: res.raw_log || `code ${res.code}` })}`);
  const hash = res.txhash;
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await sleep(3000);
    try {
      const got = (await rest(fetcher, chain, `/cosmos/tx/v1beta1/txs/${hash}`))?.tx_response;
      if (got) {
        if (got.code) return { hash, confirmed: true, ok: false, error: message({ message: got.raw_log || `code ${got.code}` }), height: Number(got.height) };
        return { hash, confirmed: true, ok: true, height: Number(got.height), gasUsed: Number(got.gas_used), events: got.events ?? [] };
      }
    } catch { /* not in a block yet */ }
  }
  return { hash, confirmed: false, ok: null };
}
