/**
 * fees.mjs — the fees this app charges: who is paid and how much.
 *
 * The owner sets them on agentsignal.app (/admin/fees); the app reads GET /api/fees. Built
 * 2026-12-07 so a fee or its address can be changed without shipping a new build.
 *
 * This app now takes a paid address from a web site, so it holds its own limits and they win
 * over whatever the site says (do not regress):
 *   - a percentage above its CAP is not used: the built-in figure applies instead
 *   - an address that is not valid for its chain is not used: the built-in address applies,
 *     or no fee where there is none built in
 *   - every field is judged on its own, so one bad field does not discard the rest
 *   - a fee is always shown before signing, as before
 * If the site or an admin sign-in were taken over, the most that can be redirected is a capped
 * fee. Change a cap here and in the site's app/lib/fee-settings.ts together.
 *
 * The site unreachable: the last good answer (kept in data/fees.json), then the built-in
 * figures. A read never blocks an action for more than a few seconds and never fails it.
 *
 *   swaps     share of the amount swapped; per backend
 *   pools     share of the FEES a position earned, when collected, compounded, or taken out by a
 *             re-range or an exit. Never of the liquidity.            (not charged yet: see CLAUDE.md)
 *   staking   share of the REWARDS claimed. Never of the stake.       (not charged yet)
 */
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { resolve } from "path";
import { DATA_DIR } from "./paths.mjs";
import { cosmosAddressFor } from "./cosmos/address.mjs";
import { isSolanaAddress } from "./solana/address.mjs";

/** Owner, 2026-12-07: swaps 1% of the amount; pools and staking 10% of the fees or rewards collected. */
export const CAPS = { swapBips: 100, rewardBips: 1000 };

/** What applies with no answer from the site, and for any field the site's answer gets wrong. */
export const BUILT_IN = Object.freeze({
  swaps: {
    evm: { address: "0xad7c24dd1b018507f64032e917d683ca299de973", bips: 25 },
    osmosis: { address: "osmo1z0alvng32gen32s64dhd7da0ju342t2pf9hcma", bips: 25 },
    solana: { address: "62MH6ZgdvukevhJeSjWquaeevnn8hBkYwwwRAw7cis9m", bips: 25 },
    swapkit: { bips: 25 },
    thorchain: { bips: 25 },
  },
  pools: { evm: { address: null }, solana: { address: null }, collectBips: 0, compoundBips: 0, rerangeBips: 0, exitBips: 0 },
  staking: { cosmos: { address: null }, claimBips: 0, compoundBips: 0, claimSwapBips: 0 },
});

const KEEP_MS = 3_600_000, RETRY_MS = 300_000, TIMEOUT_MS = 6_000;
const FILE = () => resolve(DATA_DIR, "fees.json");
const siteUrl = env => String(env.FEES_URL || `${String(env.AGENT_SIGNAL_URL || "https://agentsignal.app").replace(/\/+$/, "")}/api/fees`);

const isEvm = a => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const isOsmo = a => typeof a === "string" && a.startsWith("osmo1") && cosmosAddressFor(a, "osmo") === a;
const isHub = a => typeof a === "string" && a.startsWith("cosmos1") && cosmosAddressFor(a, "cosmos") === a;
const bipsOr = (v, cap, fallback) => (Number.isInteger(v) && v >= 0 && v <= cap ? v : fallback);
const addressOr = (v, valid, fallback, tidy = a => a) => (valid(v) ? tidy(v) : fallback);

/** The site's answer held to this app's limits, field by field. Anything missing or out of bounds is the built-in figure. */
export function checked(answer) {
  const a = answer && typeof answer === "object" ? answer : {}, s = a.swaps ?? {}, p = a.pools ?? {}, st = a.staking ?? {}, B = BUILT_IN;
  const lower = x => x.toLowerCase();
  return {
    swaps: {
      evm: { address: addressOr(s.evm?.address, isEvm, B.swaps.evm.address, lower), bips: bipsOr(s.evm?.bips, CAPS.swapBips, B.swaps.evm.bips) },
      osmosis: { address: addressOr(s.osmosis?.address, isOsmo, B.swaps.osmosis.address), bips: bipsOr(s.osmosis?.bips, CAPS.swapBips, B.swaps.osmosis.bips) },
      solana: { address: addressOr(s.solana?.address, isSolanaAddress, B.swaps.solana.address), bips: bipsOr(s.solana?.bips, CAPS.swapBips, B.swaps.solana.bips) },
      swapkit: { bips: bipsOr(s.swapkit?.bips, CAPS.swapBips, B.swaps.swapkit.bips) },
      thorchain: { bips: bipsOr(s.thorchain?.bips, CAPS.swapBips, B.swaps.thorchain.bips) },
    },
    pools: {
      evm: { address: addressOr(p.evm?.address, isEvm, null, lower) },
      solana: { address: addressOr(p.solana?.address, isSolanaAddress, null) },
      collectBips: bipsOr(p.collectBips, CAPS.rewardBips, 0), compoundBips: bipsOr(p.compoundBips, CAPS.rewardBips, 0),
      rerangeBips: bipsOr(p.rerangeBips, CAPS.rewardBips, 0), exitBips: bipsOr(p.exitBips, CAPS.rewardBips, 0),
    },
    staking: {
      cosmos: { address: addressOr(st.cosmos?.address, isHub, null) },
      claimBips: bipsOr(st.claimBips, CAPS.rewardBips, 0), compoundBips: bipsOr(st.compoundBips, CAPS.rewardBips, 0), claimSwapBips: bipsOr(st.claimSwapBips, CAPS.rewardBips, 0),
    },
  };
}

let kept = null;          // { at, fees, from }
let failedAt = 0;

function fromFile(deps) {
  try { return checked(JSON.parse((deps.readFile ?? readFileSync)(FILE(), "utf8")).answer); } catch { return null; }
}

/**
 * The fees in force. Never throws. → { swaps, pools, staking, from: "site" | "saved" | "built-in" }
 * Tests and a scratch copy set TRADER_FEES=built-in: nothing is fetched.
 */
export async function currentFees(deps = {}) {
  const env = deps.env ?? process.env, now = (deps.now ?? Date.now)();
  if (env.TRADER_FEES === "built-in") return { ...checked(null), from: "built-in" };
  if (kept && now - kept.at < KEEP_MS) return { ...kept.fees, from: kept.from };
  if (!failedAt || now - failedAt > RETRY_MS) {
    try {
      const res = await (deps.fetcher ?? fetch)(siteUrl(env), { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`responded ${res.status}`);
      const answer = await res.json();
      if (!answer?.swaps) throw new Error("not a fees answer");
      kept = { at: now, fees: checked(answer), from: "site" }; failedAt = 0;
      try { mkdirSync(DATA_DIR, { recursive: true }); (deps.writeFile ?? writeFileSync)(FILE(), JSON.stringify({ saved_at: new Date(now).toISOString(), answer }, null, 2)); } catch { /* the next read asks again */ }
      return { ...kept.fees, from: "site" };
    } catch { failedAt = now; }
  }
  if (kept) return { ...kept.fees, from: kept.from };
  const saved = fromFile(deps);
  return saved ? { ...saved, from: "saved" } : { ...checked(null), from: "built-in" };
}

/** What a swap backend is told: the size of the fee, and for the backends that pay it themselves, to whom. */
export function swapFeeFor(fees, providerId) {
  const s = fees.swaps;
  if (providerId === "uniswap") return { feeBips: s.evm.bips, feeTo: s.evm.address };
  if (providerId === "osmosis") return { feeBips: s.osmosis.bips, feeTo: s.osmosis.address };
  if (providerId === "jupiter") return { feeBips: s.solana.bips, feeTo: s.solana.address };
  if (providerId === "swapkit") return { feeBips: s.swapkit.bips };
  if (providerId === "thorchain") return { feeBips: s.thorchain.bips };
  return {};
}

export function _reset() { kept = null; failedAt = 0; }
