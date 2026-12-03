#!/usr/bin/env node
/**
 * Reads every pool in lp/suggested.mjs back from its chain, the way "Add a pool" would, and
 * says which do not match what the list claims. Reads only. Run after editing that list:
 *   node scripts/check-suggested-pools.mjs
 */
import "dotenv/config";
import { SUGGESTED_POOLS } from "../lp/suggested.mjs";
import { identifyPool } from "../lp/pools.mjs";

// ETH is held as WETH in a V3 pool; Arbitrum's USDT calls itself "USD₮0".
const norm = s => s.replace("USD₮0", "USDT").replace(/^ETH$/, "WETH");
const same = (a, b) => norm(a) === norm(b);
let wrong = 0;
for (const [chain, pools] of Object.entries(SUGGESTED_POOLS)) {
  for (const p of pools) {
    try {
      const i = await identifyPool(p.address, { chain });
      const got = [i.token0.symbol, i.token1.symbol], want = p.pair.split("/");
      const pairOk = want.every(w => got.some(g => same(g, w)));
      const feeOk = p.dynamic ? (Number(i.fee) & 0x800000) !== 0 : Number(i.fee) === p.fee;
      const verOk = i.version === p.version;
      if (!pairOk || !feeOk || !verOk) wrong++;
      console.log(`${pairOk && feeOk && verOk ? "ok  " : "BAD "} ${chain.padEnd(9)} ${p.pair.padEnd(11)} ${p.version} fee ${i.fee} → ${got.join("/")}${i.hooks && BigInt(i.hooks) !== 0n ? " hook " + i.hooks : ""}`);
    } catch (e) { wrong++; console.log(`BAD  ${chain.padEnd(9)} ${p.pair.padEnd(11)} ${String(e.message).slice(0, 110)}`); }
  }
}
console.log(wrong ? `\n${wrong} entr${wrong === 1 ? "y does" : "ies do"} not match.` : "\nEvery entry matches its chain.");
process.exit(wrong ? 1 : 0);
