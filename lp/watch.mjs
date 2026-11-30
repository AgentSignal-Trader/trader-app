/**
 * lp/watch.mjs — notice when a liquidity position leaves its range, or comes back.
 *
 * Read only. It signs nothing and changes no position. The desktop app runs
 * `checkRanges()` on a timer; the outcome is an ordinary alert (banner and
 * notification). `LP_RANGE_ALERTS=off` in .env switches it off.
 *
 * An alert is raised when a position's state CHANGES (lp_range_state in db.mjs
 * remembers the last one), so a dismissed alert is not raised again every run.
 * A wallet or chain that could not be read changes nothing: a failed read must
 * never look like "back in range" or "closed".
 */

export const OUT = "lp_out_of_range", BACK = "lp_back_in_range";
const CHAINS = [
  { key: "base", id: 8453, name: "Base", versions: ["v3", "v4"] },
  { key: "ethereum", id: 1, name: "Ethereum", versions: ["v3", "v4"] },
  { key: "arbitrum", id: null, name: "Arbitrum", versions: ["v3"] },
  { key: "robinhood", id: 4663, name: "Robinhood Chain", versions: ["v3", "v4"] },
];
const num = n => String(+Number(n).toPrecision(5));
export const rangeKey = (chain, version, tokenId) => `lp:${chain}:${version}:${tokenId}`;

/** The positions of one address on one chain and version, from the readers the Yield page uses. */
async function readPositions(chain, version, address) {
  if (chain.id && process.env.ALCHEMY_API_KEY) {
    const u = await import("../evm/uniswap.mjs");
    return version === "v4" ? u.fetchV4Positions(chain.id, address) : u.fetchV3Positions(chain.id, address);
  }
  const api = await import("../uniswap-api.mjs");
  if (version === "v3" && chain.key === "base") return (await api.getV3Positions(address)).positions;
  if (version === "v3" && (chain.key === "arbitrum" || chain.key === "ethereum")) return (await api.getV3PositionsForChain(address, chain.key)).positions;
  throw new Error("needs an Alchemy API key");
}

/** The sentence of an alert. Prices are token1 per token0, as the Yield page shows them. */
export function describe(p, chainName, wallet, state) {
  const unit = `${p.token1.symbol} per ${p.token0.symbol}`, who = wallet ? ` (${wallet})` : "";
  const head = `${p.token0.symbol}/${p.token1.symbol} position #${p.tokenId} on ${chainName}${who}`;
  if (state === "back") return `${head} is back in range and earning fees again. Price now: ${num(p.poolPrice)} ${unit}.`;
  const lo = Number(p.priceLower), hi = Number(p.priceUpper), price = Number(p.poolPrice);
  const above = price >= hi;
  return `${head} is out of range: the price, ${num(price)} ${unit}, is ${above ? "above" : "below"} its range of ${num(lo)} to ${num(hi)}. It earns no fees while it stays there and now holds only ${above ? p.token1.symbol : p.token0.symbol}.`;
}

/**
 * Look at every listed wallet's positions and raise or clear alerts where the state changed.
 * → { checked, out, changed: [{ key, state }], failed: ["Base V3 for LBP: …"] }
 */
export async function checkRanges(deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const entries = deps.entries ?? (await import("../wallet-book.mjs")).walletBook().filter(e => e.address?.startsWith("0x") && e.show_on_uniswap && e.kind !== "hl_agent");
  const read = deps.read ?? readPositions;
  const before = new Map(db.listLpRangeStates().map(r => [r.key, !!r.in_range]));
  const seen = new Set(), readOk = new Set(), readBad = new Set(), failed = [], changed = [];
  let checked = 0, out = 0;

  await Promise.all(entries.flatMap(e => CHAINS.flatMap(chain => chain.versions.map(async version => {
    let positions;
    try { positions = await read(chain, version, e.address); }
    catch (err) { readBad.add(`lp:${chain.key}:${version}:`); failed.push(`${chain.name} ${version.toUpperCase()} for ${e.name}: ${String(err.message).split("\n")[0].slice(0, 100)}`); return; }
    readOk.add(`lp:${chain.key}:${version}:`);
    for (const p of positions) {
      if (!p.hasLiquidity || p.inRange == null) continue;                    // closed, or the pool's price could not be read
      const key = rangeKey(chain.key, version, p.tokenId), was = before.get(key);
      seen.add(key); checked++;
      if (!p.inRange) out++;
      if (was === p.inRange) continue;
      db.setLpRangeState(key, p.inRange);
      if (!p.inRange) {
        db.resolveAlert(key, BACK);
        db.raiseAlert({ strategy_id: key, code: OUT, level: "warning", message: describe(p, chain.name, e.name, "out") });
        changed.push({ key, state: "out" });
      } else {
        db.resolveAlert(key, OUT);
        if (was === false) { db.raiseAlert({ strategy_id: key, code: BACK, level: "warning", message: describe(p, chain.name, e.name, "back") }); changed.push({ key, state: "back" }); }
      }
    }
  }))));

  // A position that is no longer there (closed, or moved to another wallet): its alerts have nothing to say.
  // Only when every wallet was read on that chain and version; otherwise it may just not have been seen.
  const whole = prefix => readOk.has(prefix) && !readBad.has(prefix);
  for (const key of before.keys()) {
    if (seen.has(key)) continue;
    const [, chain, version] = key.split(":");
    if (!whole(`lp:${chain}:${version}:`)) continue;
    db.resolveAlert(key, OUT); db.resolveAlert(key, BACK); db.deleteLpRangeState(key);
    changed.push({ key, state: "gone" });
  }
  return { checked, out, changed, failed };
}

export const rangeAlertsOn = (env = process.env) => String(env.LP_RANGE_ALERTS ?? "").toLowerCase() !== "off";
