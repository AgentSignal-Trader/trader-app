/**
 * lp/routes.mjs — POST /api/lp/{preview,run,start}. The dashboard hands the path and the body over.
 *
 *   preview   read only
 *   run       a key wallet does it; the body must carry the confirm word
 *   start     a vault share: one transaction, as a signing job to follow at /api/vaults/job
 *
 * Every one is started by the owner from the Yield page. BigInts never leave here.
 */

import { preview, run, start, ACTIONS } from "./actions.mjs";

export const CONFIRM = "CONFIRM";

export async function handleLp(path, body = {}, deps = {}) {
  const action = String(body.action ?? "");
  if (!ACTIONS.includes(action)) throw new Error("Unknown action.");
  // A position by its number, or (to open the first one) a pool and the wallet that will hold it.
  const ref = body.pool
    ? { chain: String(body.chain ?? ""), version: String(body.pool).length === 66 ? "v4" : "v3", pool: String(body.pool), wallet: String(body.wallet ?? "") }
    : { chain: String(body.chain ?? ""), version: body.version === "v4" ? "v4" : "v3", tokenId: String(body.tokenId ?? "") };
  if (ref.pool && action !== "open") throw new Error("A pool with no position can only have one opened in it.");
  if (!ref.pool && !/^[0-9]+$/.test(ref.tokenId)) throw new Error("tokenId required");
  const options = body.options && typeof body.options === "object" ? body.options : {};
  if (path === "/api/lp/preview") return { preview: await preview(action, ref, options, deps) };
  if (path === "/api/lp/run") {
    if (body.confirm !== CONFIRM) throw new Error(`Confirm with "${CONFIRM}".`);
    return { result: await run(action, ref, options, deps) };
  }
  if (path === "/api/lp/start") return { job: await start(action, ref, options, String(body.password ?? ""), { ...deps, rememberPassword: body.remember === true }) };
  const e = new Error("Not found"); e.status = 404; throw e;
}

/** POST /api/lp/limit/{status,arm,disarm,list}: a position watched as a limit order (autoclose.mjs). */
export async function handleLimit(path, body = {}, deps = {}) {
  const limits = await import("./autoclose.mjs");
  const what = path.slice("/api/lp/limit/".length);
  if (what === "list") return { limits: await limits.list(deps) };
  const ref = { chain: String(body.chain ?? ""), version: body.version === "v4" ? "v4" : "v3", tokenId: String(body.tokenId ?? "") };
  if (!/^[0-9]+$/.test(ref.tokenId)) throw new Error("tokenId required");
  if (what === "status") return { limit: await limits.status(ref, deps) };
  if (what === "arm") {
    if (body.confirm !== CONFIRM) throw new Error(`Confirm with "${CONFIRM}".`);
    return { limit: await limits.arm(ref, { direction: body.direction ?? null }, deps) };
  }
  if (what === "disarm") return { limit: await limits.disarm(ref, deps) };
  const e = new Error("Not found"); e.status = 404; throw e;
}

/** GET /api/lp/pools, POST /api/lp/pools/{add,remove}: the pools the owner listed on the Yield page (pools.mjs). */
export async function handlePools(path, method, body = {}, deps = {}) {
  const pools = await import("./pools.mjs");
  // GET /api/lp/pools/stats?chain=base: value locked, a day's volume and Uniswap's APR for that chain's offered pools (pool-stats.mjs).
  if (method === "GET" && path.startsWith("/api/lp/pools/stats")) {
    const chain = new URL(path, "http://x").searchParams.get("chain") ?? "";
    const { SUGGESTED_POOLS, OTHER_POOLS } = await import("./suggested.mjs");
    if (OTHER_POOLS[chain]) return { chain, stats: await (await import("./pool-stats.mjs")).venueStats(OTHER_POOLS[chain].venue, OTHER_POOLS[chain].pools, deps) };
    return { chain, stats: await (await import("./pool-stats.mjs")).poolStats(chain, SUGGESTED_POOLS[chain] ?? [], deps) };
  }
  if (method === "GET") {
    const listed = await pools.listPools(deps);
    // The pools the "Add a pool" dialog offers, a tab per chain, with those already listed marked (suggested.mjs).
    const offered = await import("./suggested.mjs");
    return { ...listed, suggested: [...offered.suggestedByChain(listed.pools.map(p => p.id)), ...offered.otherVenueTabs()] };
  }
  if (path === "/api/lp/pools/add") return { pool: await pools.addPool(String(body.address ?? ""), { chain: body.chain ? String(body.chain) : null }, deps) };
  if (path === "/api/lp/pools/remove") return pools.removePool(String(body.id ?? ""), deps);
  const e = new Error("Not found"); e.status = 404; throw e;
}
