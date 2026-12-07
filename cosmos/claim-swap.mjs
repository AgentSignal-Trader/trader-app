/**
 * cosmos/claim-swap.mjs — claim staking rewards and turn a share of them into USDC, in one go.
 *
 * The flow is the one toknwrks has (components/toknwrks/ClaimSwapModal.tsx): claim, move to
 * Osmosis, swap. What differs: the fee is the owner's flat setting (fees.mjs `claimSwapBips`),
 * not a per-user choice; only the share being swapped is moved to Osmosis, the rest stays on
 * its own chain; the swap is to USDC only.
 *
 *   1  Claim every waiting reward on the chain (cosmos/actions.mjs), the service fee with it
 *   2  Move the share to swap to Osmosis (cosmos/ibc.mjs)          — not on Osmosis itself
 *   3  Swap it to USDC there (cosmos/swap.mjs)
 *
 * Each step is the existing, separately proven action: it re-reads the chain, prices its own fee,
 * and reports "sent but not seen" as unconfirmed. This file only runs them in order, as a job the
 * page follows, and stops at the first step that does not finish: what was done stays done and is
 * said, and the tokens are where that step left them (the Yield page's Move and Swap buttons
 * finish by hand).
 *
 * Owner's click only (confirm "CLAIM"); nothing on a timer. Dry-run signs nothing.
 * NOT RUN FOR REAL (2026-12-07).
 */
import { randomBytes } from "crypto";
import * as actions from "./actions.mjs";
import * as ibc from "./ibc.mjs";
import * as swap from "./swap.mjs";

const firstLine = e => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 260);
const jobs = new Map();

/** The share of the net rewards to swap, as smallest units. `percent` 1–100. */
export function shareUnits(netUnits, percent) {
  const p = Number(percent);
  if (!(p >= 1 && p <= 100)) throw new Error("Swap between 1% and 100% of the rewards.");
  return BigInt(netUnits) * BigInt(Math.round(p * 100)) / 10_000n;
}
const text = (units, decimals) => { const s = String(units).padStart(decimals + 1, "0"); return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, "") || "0"; };

function stepsFor(chain, symbol) {
  return chain.key === "osmosis" ? [`Claim ${symbol} rewards`, `Swap ${symbol} to USDC on Osmosis`]
    : [`Claim ${symbol} rewards on ${chain.name}`, `Move ${symbol} to Osmosis`, `Swap ${symbol} to USDC on Osmosis`];
}

/**
 * What the whole thing would do. Signs nothing. `signer` is the wallet on the rewards' own chain.
 * The later steps are estimates: each is priced again when its turn comes.
 */
export async function preview(signer, { percent = 100 } = {}, deps = {}) {
  const A = deps.actions ?? actions, chain = signer.chain;
  if (chain.key !== "osmosis") (deps.ibc ?? ibc).routeFor(chain.key, "osmosis");          // refuses a chain with no route
  const claim = await A.previewClaim(signer, { ...deps, feeKind: "claimSwap" });
  const units = shareUnits(claim.net_units, percent);
  if (units <= 0n) throw new Error("The rewards are too small to swap.");
  const swapped = Number(units) / 10 ** chain.decimals, price = claim.amount > 0 && claim.value_usd != null ? claim.value_usd / claim.amount : null;
  return {
    ok: true, chain: chain.name, chain_key: chain.key, wallet: signer.name, symbol: chain.symbol, percent: Number(percent),
    claimed: claim.amount, claimed_usd: claim.value_usd, validators: claim.validators,
    service_fee: claim.service_fee, service_fee_pct: claim.service_fee_pct, service_fee_usd: claim.service_fee_usd,
    net: claim.net, swapped, kept: claim.net - swapped, about_usdc: price != null ? swapped * price : null,
    steps: stepsFor(chain, chain.symbol), network_fee: claim.fee, network_fee_usd: claim.fee_usd,
    notes: [
      ...claim.notes,
      claim.can_pay_fee === false ? "" : `Each step pays its own network fee. The USDC figure is from the price now; the swap is quoted again when its turn comes and refused if it moves the price more than ${swap.MAX_PRICE_IMPACT * 100}%.`,
      chain.key === "osmosis" ? "" : "Moving to Osmosis usually takes under a minute. If it has not arrived after two minutes the swap is left for you to do from the Yield page.",
      swapped < claim.net ? `${+(claim.net - swapped).toFixed(6)} ${chain.symbol} stays in the wallet on ${chain.name}.` : "",
    ].filter(Boolean),
    can_start: claim.can_pay_fee !== false,
  };
}

const publicJob = j => ({ id: j.id, status: j.status, title: j.title, steps: j.steps, step: j.step, text: j.text, done: j.done, outcome: j.outcome });
export const getJob = id => { const j = jobs.get(String(id)); return j ? publicJob(j) : null; };
export function _reset() { jobs.clear(); }

/**
 * Start it. `signers`: { home, osmosis } for the same wallet (home is Osmosis' own signer there).
 * `record(kind, out)` is called for each step the chain confirmed. → the job, followed with getJob.
 */
export async function start(signers, { percent = 100, confirm } = {}, deps = {}) {
  if (confirm !== "CLAIM") throw new Error("Not confirmed.");
  if (process.env.TRADER_DRY_RUN === "1" && !deps.allowDryRun) throw new Error("Dry run: nothing is signed.");
  if ([...jobs.values()].some(j => j.status === "running")) throw new Error("Another claim and swap is still running. Wait for it to finish.");
  const A = deps.actions ?? actions, I = deps.ibc ?? ibc, S = deps.swap ?? swap, record = deps.record ?? (() => {});
  const chain = signers.home.chain, onOsmosis = chain.key === "osmosis";
  shareUnits(1n, percent);                                              // refuse a bad share before anything is signed
  if (!onOsmosis) I.routeFor(chain.key, "osmosis");
  const job = { id: randomBytes(8).toString("hex"), status: "running", title: `Claim and swap · ${chain.symbol}`, steps: stepsFor(chain, chain.symbol), step: 0, text: "Claiming…", done: [], outcome: null };
  jobs.set(job.id, job);
  if (jobs.size > 30) jobs.delete(jobs.keys().next().value);

  (async () => {
    const finish = (kind, said) => { job.outcome = { kind, text: said }; job.status = "done"; };
    const settled = (out, what) => {
      if (out.confirmed && out.ok) return true;
      // Sent and not seen is not a failure: it may still land, so nothing more is signed on top of it
      finish(out.confirmed ? "error" : "pending", out.confirmed ? `${what} failed on chain: ${out.error ?? "no reason given"}.` : `${what} was sent and has not been seen on chain yet. Nothing more was signed. Check the wallet before trying again.`);
      return false;
    };
    try {
      const claim = await A.claimRewards(signers.home, { ...deps, feeKind: "claimSwap" });
      if (!settled(claim, "The claim")) return;
      record("claim", claim);
      job.done.push({ label: `Claimed ${+claim.amount.toFixed(6)} ${chain.symbol}` + (claim.service_fee > 0 ? `, service fee ${+claim.service_fee.toFixed(6)} ${chain.symbol}` : ""), hash: claim.hash });
      const units = shareUnits(claim.net_units, percent), amount = text(units, chain.decimals);
      if (units <= 0n) return finish("success", "Claimed. The rewards were too small to swap and are in the wallet.");

      if (!onOsmosis) {
        job.step = 1; job.text = "Moving to Osmosis…";
        let moved;
        try { moved = await I.transfer(signers.home, { to: "osmosis", amount }, deps); }
        catch (e) { return finish("error", `Claimed, and the rewards are in the wallet on ${chain.name}. They were not moved: ${firstLine(e)}`); }
        if (!settled(moved, "The transfer to Osmosis")) return;
        record("ibc", moved);
        job.done.push({ label: `Sent ${amount} ${chain.symbol} to Osmosis`, hash: moved.hash });
        if (!moved.arrived) return finish("pending", `Claimed and sent to Osmosis, but ${amount} ${chain.symbol} had not arrived after two minutes. When it does, swap it from the Yield page.`);
      }

      job.step = job.steps.length - 1; job.text = "Swapping to USDC…";
      let out;
      try { out = await S.swapToUsdc(signers.osmosis, { denom: onOsmosis ? chain.denom : chain.ibcOnOsmosis, amount }, deps); }
      catch (e) { return finish("error", `Claimed${onOsmosis ? "" : " and moved"}: ${amount} ${chain.symbol} is in the wallet on Osmosis. It was not swapped: ${firstLine(e)}`); }
      if (!settled(out, "The swap")) return;
      record("swap", out);
      const got = out.received ?? out.receive;
      job.done.push({ label: `Swapped ${amount} ${chain.symbol} for ${+Number(got).toFixed(4)} USDC`, hash: out.hash });
      finish("success", `Done. ${+Number(got).toFixed(4)} USDC is in the wallet on Osmosis.`);
    } catch (e) {
      finish("error", job.done.length ? `${job.done[job.done.length - 1].label}. Then: ${firstLine(e)}` : firstLine(e));
    }
  })();
  return publicJob(job);
}
