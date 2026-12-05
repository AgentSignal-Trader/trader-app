/**
 * bitcoin/memo-payment.mjs — a Bitcoin payment that carries a memo: how a THORChain swap is
 * started from Bitcoin. Ported from toknwrks lib/bitcoin/memo-payment.ts; keep the two in step.
 *
 * Layout, as THORChain asks for it: output 0 pays the recipient, output 1 is change back to the
 * sender, the last output is an OP_RETURN holding the memo (80 bytes at most). Inputs are the
 * sender's own native segwit (P2WPKH) coins, confirmed ones only, with no replace-by-fee.
 *
 * The signer only signs. After it does, the transaction is compared with what was built, input
 * by input and output by output, before it is broadcast. Keep that check whoever signs.
 *
 * bitcoinjs-lib 7 here (the Vultisig SDK asks for it); toknwrks has 6. In 7 amounts are BigInt.
 */
import * as btc from "bitcoinjs-lib";
import * as chain from "./chain.mjs";
import { P2WPKH } from "./address.mjs";

const MAX_MEMO_BYTES = 80;
/** Smaller change than this is left to the fee rather than made into an output nobody can spend economically. */
const MIN_CHANGE = 546;
/** Coins this small are skipped: not worth their own input fee, and where inscriptions tend to sit. */
const MIN_INPUT = 1000;
/** Refuse to build at a fee rate above this; a rate this high means the estimate is wrong. */
const MAX_FEE_RATE = 500;
const NON_RBF_SEQUENCE = 0xffffffff;
const network = btc.networks.bitcoin;
const same = (a, b) => Buffer.from(a).equals(Buffer.from(b));

/** Virtual size: P2WPKH inputs, a P2WPKH payment, optional P2WPKH change, and the memo output. */
export function vsize(inputs, hasChange, memoBytes) {
  const opReturn = 8 + 1 + 1 + (memoBytes > 75 ? 2 : 1) + memoBytes;
  return Math.ceil(10.5 + 68 * inputs + 31 + (hasChange ? 31 : 0) + opReturn);
}

/** Picks the coins to spend, largest first, and works out fee and change. Throws when the address cannot cover it. → { inputs, change, fee, feeRate } */
export function planMemoPayment(utxos, amount, memoBytes, feeRate) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Invalid Bitcoin amount.");
  if (!Number.isFinite(feeRate) || feeRate < 1 || feeRate > MAX_FEE_RATE) throw new Error(`Refusing to pay a fee rate of ${feeRate} sat/vB.`);
  const spendable = utxos.filter(u => u.confirmed && u.value >= MIN_INPUT).sort((a, b) => b.value - a.value);
  const inputs = [];
  let total = 0;
  for (const utxo of spendable) {
    inputs.push(utxo);
    total += utxo.value;
    const feeWithChange = vsize(inputs.length, true, memoBytes) * feeRate;
    if (total >= amount + feeWithChange + MIN_CHANGE) return { inputs, change: total - amount - feeWithChange, fee: feeWithChange, feeRate };
    // Enough to pay, but not enough left for change worth having: the remainder goes to the fee.
    if (total >= amount + vsize(inputs.length, false, memoBytes) * feeRate) return { inputs, change: 0, fee: total - amount, feeRate };
  }
  const short = amount + vsize(Math.max(1, spendable.length), true, memoBytes) * feeRate - total;
  throw new Error(`Not enough confirmed bitcoin at this address: about ${short.toLocaleString("en-US")} sats short, network fee included.`);
}

/** The unsigned PSBT for a payment { from, to, amount (sats, bigint), memo, minFeeRate? }, in hex, with the plan it follows. */
export function buildMemoPsbt(payment, utxos, feeRate) {
  const { from, to, memo } = payment;
  if (!P2WPKH.test(from)) throw new Error("Paying from this wallet needs its native segwit (bc1q) address.");
  if (!P2WPKH.test(to)) throw new Error("The payment address is not a native segwit address.");
  if (from === to) throw new Error("The payment address is the wallet's own address.");
  const memoBuffer = Buffer.from(String(memo ?? ""), "utf8");
  if (memoBuffer.length === 0 || memoBuffer.length > MAX_MEMO_BYTES) throw new Error("The memo does not fit in a Bitcoin payment.");
  const amount = Number(payment.amount);
  const plan = planMemoPayment(utxos, amount, memoBuffer.length, Math.max(feeRate, payment.minFeeRate ?? 0));
  const fromScript = btc.address.toOutputScript(from, network);
  const psbt = new btc.Psbt({ network });
  for (const u of plan.inputs) psbt.addInput({ hash: u.txid, index: u.vout, sequence: NON_RBF_SEQUENCE, witnessUtxo: { script: fromScript, value: BigInt(u.value) } });
  psbt.addOutput({ address: to, value: BigInt(amount) });
  if (plan.change > 0) psbt.addOutput({ address: from, value: BigInt(plan.change) });
  psbt.addOutput({ script: btc.script.compile([btc.opcodes.OP_RETURN, memoBuffer]), value: 0n });
  return { psbtHex: psbt.toHex(), plan };
}

/** Turns the signed PSBT into a transaction ready to broadcast, after checking it spends exactly the inputs and creates exactly the outputs of the PSBT that was handed over. */
export function finishMemoPayment(unsignedPsbtHex, signedPsbtHex) {
  const built = btc.Psbt.fromHex(unsignedPsbtHex, { network }), signed = btc.Psbt.fromHex(signedPsbtHex, { network });
  // Signers differ on whether they finalize; an input that is already final throws here and is fine.
  for (let i = 0; i < signed.inputCount; i++) { try { signed.finalizeInput(i); } catch { /* already final, or left for extractTransaction to report */ } }
  const tx = signed.extractTransaction();
  const sameInputs = tx.ins.length === built.txInputs.length
    && tx.ins.every((input, i) => same(input.hash, built.txInputs[i].hash) && input.index === built.txInputs[i].index && input.sequence === NON_RBF_SEQUENCE);
  const sameOutputs = tx.outs.length === built.txOutputs.length
    && tx.outs.every((out, i) => same(out.script, built.txOutputs[i].script) && BigInt(out.value) === BigInt(built.txOutputs[i].value));
  if (!sameInputs || !sameOutputs) throw new Error("The signer returned a different transaction from the one it was asked to sign. Nothing was sent.");
  return { hex: tx.toHex(), txid: tx.getId() };
}

/**
 * The whole payment: read the sender's coins, build, sign, check, broadcast. Resolves to { txid, plan }.
 * `signPsbt` takes the unsigned PSBT in hex and resolves to the signed one in hex.
 */
export async function payWithMemo(payment, signPsbt, deps = {}) {
  const C = deps.chain ?? chain;
  const [utxos, feeRate] = await Promise.all([C.getUtxos(payment.from, deps), C.getFeeRate(deps)]);
  const { psbtHex, plan } = buildMemoPsbt(payment, utxos, feeRate);
  const signedHex = await signPsbt(psbtHex);
  if (typeof signedHex !== "string" || !/^([0-9a-fA-F]{2})+$/.test(signedHex)) throw new Error("The signer did not return a signed transaction. Nothing was sent.");
  const { hex, txid } = finishMemoPayment(psbtHex, signedHex);
  const sent = await C.broadcast(hex, deps);
  if (sent !== txid) throw new Error("The network reported a different transaction id than expected.");
  return { txid, plan };
}
