/**
 * lp/fee.mjs — the service fee on a liquidity position: a share of the FEES the position earned,
 * paid to the owner's address inside the same transaction that pays those fees out. Never a share
 * of the liquidity itself.
 *
 *   collect    fees to the wallet            compound   fees put back in
 *   rerange    a move to a new range         exit       liquidity taken out (its fees come with it)
 *
 * The share and the address are the owner's settings (fees.mjs, set on agentsignal.app). No
 * address, a share of zero, or a wallet that IS the fee address: no fee, and the transaction is
 * the one it always was.
 *
 * How it is paid (lp/calls.mjs): V3, one more `collect` in the multicall, for exactly the share and
 * to the fee address, before the owner's own. V4, a TAKE of exactly the share to the fee address
 * before the rest is paid out. The share is worked out from the fees read just before signing;
 * fees that arrive after that read go to the owner whole.
 */
import { currentFees } from "../fees.mjs";

const FIELD = { collect: "collectBips", compound: "compoundBips", rerange: "rerangeBips", exit: "exitBips" };

/** → { bips, to, cut0, cut1 } for this action on this position, or null when no fee applies. Never throws. */
export async function poolFee(kind, p, deps = {}) {
  try {
    const fees = await (deps.currentFees ?? currentFees)(deps);
    const bips = fees?.pools?.[FIELD[kind]], to = fees?.pools?.evm?.address;
    if (!to || !(bips > 0) || to.toLowerCase() === String(p.owner).toLowerCase()) return null;
    const cut0 = p.fees0 * BigInt(bips) / 10_000n, cut1 = p.fees1 * BigInt(bips) / 10_000n;
    return cut0 > 0n || cut1 > 0n ? { bips, to, cut0, cut1 } : null;
  } catch { return null; }
}
