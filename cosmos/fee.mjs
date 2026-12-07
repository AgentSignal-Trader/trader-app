/**
 * cosmos/fee.mjs — the service fee on staking rewards: a share of the rewards CLAIMED, sent to the
 * owner's address in the same transaction as the claim. Never a share of the stake.
 *
 * The share and the address are the owner's settings (fees.mjs, set on agentsignal.app). With no
 * address set, or a share of zero, there is no fee and no message.
 *
 *   claim       rewards to the wallet
 *   compound    rewards staked again (what is staked again is the rewards less the fee)
 *   claimSwap   rewards claimed, moved to Osmosis and swapped (cosmos/claim-swap.mjs)
 *
 * Only the chain's own token is charged; rewards that arrive in other tokens carry no fee.
 * The address is a Cosmos Hub one and the same account is paid on each chain, so only chains that
 * share the Hub's key have a fee. A wallet that IS the fee address pays none.
 */
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { cosmosAddressFor } from "./address.mjs";
import { currentFees } from "../fees.mjs";

const FIELD = { claim: "claimBips", compound: "compoundBips", claimSwap: "claimSwapBips" };

/** → { bips, to } for this kind of action on this chain, or null when no fee applies. Never throws. */
export async function stakingFee(kind, chain, payer, deps = {}) {
  try {
    const fees = await (deps.currentFees ?? currentFees)(deps);
    const bips = fees?.staking?.[FIELD[kind]], home = fees?.staking?.cosmos?.address;
    if (!home || !(bips > 0) || !chain?.sharedKey) return null;
    const to = cosmosAddressFor(home, chain.prefix);
    return to && to !== payer ? { bips, to } : null;
  } catch { return null; }
}

/** The fee on `rewardUnits` (smallest units), rounded down. */
export const feeUnitsOf = (rewardUnits, fee) => (fee ? BigInt(Math.floor(Number(rewardUnits))) * BigInt(fee.bips) / 10_000n : 0n);

export const feeMessage = (chain, from, to, units) => ({
  typeUrl: "/cosmos.bank.v1beta1.MsgSend",
  value: MsgSend.encode(MsgSend.fromPartial({ fromAddress: from, toAddress: to, amount: [{ denom: chain.denom, amount: String(units) }] })).finish(),
});

/** How the fee is told to the owner before signing. */
export const feeNote = (chain, fee, units) => `A service fee of ${fee.bips / 100}% of the rewards (${Number(units) / 10 ** chain.decimals} ${chain.symbol}) is sent in the same transaction.`;
