import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const cl = await import("../cosmos/cl-actions.mjs");
const { tickToPrice } = await import("../cosmos/cl-positions.mjs");
const { OSMOSIS } = await import("../cosmos/chains.mjs");
const { BinaryReader } = await import("cosmjs-types/binary");
const { TxBody, TxRaw } = await import("cosmjs-types/cosmos/tx/v1beta1/tx");
const { osmosisScript } = await import("../osmosis-page.mjs");

const ATOM = "ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2", USDC = "ibc/498A0751C798A0D9A389AA3691123DADA57DAA4FE165D5C75894505B876BA6E4";
const ME = "osmo1me", OTHER = "osmo1other";

/** Osmosis' node, asset list, prices and the chain registry. `sims` collects what was sent to simulation. */
function world({ price = 5, tick = null, have = { uosmo: "5000000", [ATOM]: "10000000", [USDC]: "100000000" }, owner = ME, owed = true, liquidity = "1234.5", reject = null } = {}) {
  const sims = [], sqrt = Math.sqrt(price);
  const fetcher = async (url, init) => {
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    if (url.includes("assetlist.json")) return ok({ assets: [{ coinMinimalDenom: ATOM, symbol: "ATOM", decimals: 6 }, { coinMinimalDenom: USDC, symbol: "USDC", decimals: 6 }] });
    if (url.includes("chain-registry")) return ok({ chain_id: "osmosis-1", fees: { fee_tokens: [{ denom: "uosmo", average_gas_price: 0.025 }] } });
    if (url.includes("sqs.osmosis.zone")) return ok({ [ATOM]: { usdc: String(price) }, [USDC]: { usdc: "1" }, uosmo: { usdc: "0.02" } });
    if (url.includes("/poolmanager/v1beta1/pools/7")) return ok({ pool: { id: "7", token0: "uosmo", token1: ATOM } });                       // a classic pool: no sqrt price
    if (url.includes("/poolmanager/v1beta1/pools/")) return ok({ pool: { id: "3505", token0: ATOM, token1: USDC, current_sqrt_price: String(sqrt), current_tick: String(tick ?? cl.priceToTick(price)), tick_spacing: "100", exponent_at_price_one: "-6", spread_factor: "0.002" } });
    if (url.includes("position_by_id")) return ok({ position: { position: { position_id: "42", address: owner, pool_id: "3505", lower_tick: String(cl.priceToTick(4)), upper_tick: String(cl.priceToTick(6)), liquidity }, asset0: { denom: ATOM, amount: "2000000" }, asset1: { denom: USDC, amount: "9000000" },
      claimable_spread_rewards: owed ? [{ denom: USDC, amount: "30000" }] : [], claimable_incentives: owed ? [{ denom: "uosmo", amount: "500000" }] : [] } });
    if (url.includes("/by_denom")) { const denom = decodeURIComponent(url.split("denom=")[1]); return ok({ balance: { denom, amount: have[denom] ?? "0" } }); }
    if (url.endsWith("/node_info")) return ok({ default_node_info: { network: "osmosis-1" } });
    if (url.includes("/auth/v1beta1/accounts/")) return ok({ account: { account_number: "9", sequence: "1" } });
    if (url.endsWith("/simulate")) {
      if (reject) return { ok: false, status: 400, json: async () => ({ message: reject }) };
      sims.push(TxBody.decode(TxRaw.decode(Buffer.from(JSON.parse(init.body).tx_bytes, "base64")).bodyBytes).messages); return ok({ gas_info: { gas_used: "400000" } });
    }
    throw new Error("unexpected request " + url);
  };
  return { fetcher, sims };
}
const signer = { chain: OSMOSIS, address: ME, name: "Keplr", pubkey: new Uint8Array(33).fill(2) };
const line = (p, k) => (p.lines.find(l => l[0] === k) ?? [])[1];
/** Read a message's fields back: { field number: [values] } with strings decoded. */
function fields(bytes) {
  const r = new BinaryReader(bytes), out = {};
  while (r.pos < r.len) { const tag = r.uint32(), n = tag >>> 3, v = (tag & 7) === 0 ? r.int64() : r.bytes(); (out[n] ??= []).push(v); }
  return out;
}
const text = b => Buffer.from(b).toString();
const coin = b => { const f = fields(b); return [text(f[1][0]), text(f[2][0])]; };

test("Osmosis ticks: a price and its tick go both ways, and a range lands on the pool's spacing round the price", () => {
  for (const p of [0.000123, 0.0508859, 1, 1.05743, 9.99, 10, 123.456, 65000]) assert.ok(Math.abs(tickToPrice(cl.priceToTick(p)) / p - 1) < 1e-5, String(p));
  assert.equal(cl.priceToTick(1), 0);
  assert.equal(cl.priceToTick(10), 9_000_000);
  const pool = { rawPrice: 5, exponent: -6, spacing: 100, token0: { decimals: 6 }, token1: { decimals: 6 } };
  const r = cl.rangeFor(pool, { widthPct: 10 });
  assert.ok(r.lower % 100 === 0 && r.upper % 100 === 0 && tickToPrice(r.lower) <= 4.5 && tickToPrice(r.upper) >= 5.5);
  const own = cl.rangeFor(pool, { priceLower: "6", priceUpper: "7" });
  assert.deepEqual([tickToPrice(own.lower), tickToPrice(own.upper)].map(v => +v.toFixed(4)), [6, 7]);
  // decimals: a pool of an 18-decimal token against a 6-decimal one is priced in raw units on chain
  const wide = cl.rangeFor({ ...pool, rawPrice: 3000e-12, token0: { decimals: 18 } }, { priceLower: "2000", priceUpper: "4000" });
  assert.ok(Math.abs(tickToPrice(wide.lower) / 2000e-12 - 1) < 1e-4);
  assert.throws(() => cl.rangeFor(pool, { priceLower: "7", priceUpper: "6" }), /lowest price must be under/);
  assert.throws(() => cl.rangeFor(pool, { widthPct: 95 }), /between 0.1% and 90%/);
  assert.equal(cl.dec18("12.5"), "12500000000000000000");
  assert.equal(cl.dec18("0.000000000000000001"), "1");
});

test("what a range takes: both tokens round the price in its own mix, one token when the price is outside", () => {
  const pool = { sqrtPrice: Math.sqrt(5), exponent: -6, token0: { symbol: "ATOM" }, token1: { symbol: "USDC" } }, lo = cl.priceToTick(4), hi = cl.priceToTick(6);
  const a = cl.amountsFor(pool, lo, hi, 0, 1_000_000), b = cl.amountsFor(pool, lo, hi, 1, a.amount1);
  assert.ok(a.amount1 > 0 && Math.abs(b.amount0 / 1_000_000 - 1) < 1e-9);                                 // naming either token gives the same pair
  assert.deepEqual(cl.amountsFor(pool, cl.priceToTick(6), cl.priceToTick(7), 0, 500), { amount0: 500, amount1: 0 });
  assert.throws(() => cl.amountsFor(pool, cl.priceToTick(6), cl.priceToTick(7), 1, 500), /above the price: it takes ATOM only/);
  assert.throws(() => cl.amountsFor(pool, cl.priceToTick(3), cl.priceToTick(4), 0, 500), /below the price: it takes USDC only/);
});

test("open: exactly the two amounts worked out, a floor under each, the coins in denom order; nothing is sent by a preview", async () => {
  const w = world();
  const p = await cl.preview("open", signer, { pool: "3505", widthPct: 10, side: 0, amount: "1" }, w);
  assert.equal(p.can_start, true);
  assert.match(line(p, "Goes in"), /^1 ATOM \+ [\d.]+ USDC$/);
  assert.equal(line(p, "In range now"), "yes");
  const [msg] = w.sims[0], f = fields(msg.value);
  assert.equal(msg.typeUrl, "/osmosis.concentratedliquidity.v1beta1.MsgCreatePosition");
  assert.deepEqual([f[1][0], text(f[2][0])], [3505n, ME]);
  assert.ok(f[3][0] < f[4][0] && f[3][0] % 100n === 0n);
  const coins = f[5].map(coin);
  assert.deepEqual(coins.map(c => c[0]), [ATOM, USDC]);                                                   // "ibc/2…" sorts before "ibc/4…"
  assert.equal(coins[0][1], "1000000");
  assert.equal(text(f[6][0]), "990000");                                                                  // 1% under
  assert.equal(text(f[7][0]), String(Math.floor(Number(coins[1][1]) * 0.99)));
  // never more than held; a pool that is not concentrated; a price that moved since the look
  await assert.rejects(cl.preview("open", signer, { pool: "3505", side: 0, amount: "11" }, w), /needs 11 ATOM and the wallet holds 10/);
  await assert.rejects(cl.preview("open", signer, { pool: "7", side: 0, amount: "1" }, w), /not a concentrated pool/);
  await assert.rejects(cl.preview("open", signer, { pool: "3505", side: 0, amount: "1", seen_tick: cl.priceToTick(5.2) }, w), /price has moved 3\.85% since you looked/);
  await assert.rejects(cl.preview("open", signer, { pool: "3505", side: 0, amount: "1" }, world({ reject: "slippage bound: insufficient amount of token 0 created" })), /price has moved past your limit/);
  // too little OSMO for the network fee: said, and Sign is off
  const poor = await cl.preview("open", signer, { pool: "3505", side: 0, amount: "1" }, world({ have: { uosmo: "10", [ATOM]: "10000000", [USDC]: "100000000" } }));
  assert.equal(poor.can_start, false); assert.match(poor.notes[0], /too little OSMO/);
});

test("collect, remove and add on the wallet's own position; another address's is refused", async () => {
  const w = world();
  const c = await cl.preview("collect", signer, { position: "42" }, w);
  assert.deepEqual(w.sims[0].map(m => m.typeUrl.split(".").pop()), ["MsgCollectSpreadRewards", "MsgCollectIncentives"]);
  const ids = new BinaryReader(fields(w.sims[0][0].value)[1][0]);
  assert.deepEqual([ids.uint64(), text(fields(w.sims[0][0].value)[2][0])], [42n, ME]);
  assert.equal(line(c, "You receive"), "0.03 USDC + 0.5 OSMO");
  assert.equal(c.value_usd, 0.04);
  await assert.rejects(cl.preview("collect", signer, { position: "42" }, world({ owed: false })), /nothing to collect/);

  const half = await cl.preview("remove", signer, { position: "42", percent: 50 }, w), f = fields(w.sims[1][0].value);
  assert.deepEqual([w.sims[1][0].typeUrl.split(".").pop(), f[1][0], text(f[3][0])], ["MsgWithdrawPosition", 42n, "617250000000000000000"]);      // half of 1234.5, as an 18-place integer
  assert.equal(line(half, "Comes out, about"), "1 ATOM + 4.5 USDC");
  assert.equal(line(half, "Rewards paid out"), undefined);
  const all = await cl.preview("remove", signer, { position: "42" }, w);
  assert.equal(text(fields(w.sims[2][0].value)[3][0]), "1234500000000000000000");
  assert.equal(line(all, "Rewards paid out"), "0.03 USDC + 0.5 OSMO");

  const add = await cl.preview("add", signer, { position: "42", side: 0, amount: "1" }, w), a = fields(w.sims[3][0].value);
  assert.equal(w.sims[3][0].typeUrl.split(".").pop(), "MsgAddToPosition");
  assert.equal(text(a[3][0]), "1000000");
  assert.ok(BigInt(text(a[5][0])) < 990000n && BigInt(text(a[5][0])) > 980000n);                          // the floor, less room for the chain's rounding
  assert.match(add.notes.join(" "), /replaces the position with a new one/);

  await assert.rejects(cl.preview("collect", signer, { position: "42" }, world({ owner: OTHER })), /belongs to another address/);
  await assert.rejects(cl.preview("remove", signer, { position: "42", percent: 0 }, w), /more than 0% and at most 100%/);
});

test("run: read again, sent once, reported as it ended; dry run signs nothing; the page script parses", async () => {
  const w = world(), sent = [];
  const done = await cl.run("collect", signer, { position: "42" }, { ...w, send: async (s, est) => { sent.push(est); return { hash: "H1", confirmed: true, ok: true }; } });
  assert.deepEqual([sent.length, done.done, done.record.action, done.record.income, done.record.value_usd], [1, true, "COLLECT FEES", true, 0.04]);
  const unseen = await cl.run("collect", signer, { position: "42" }, { ...w, send: async () => ({ hash: "H2", confirmed: false }) });
  assert.equal(unseen.done, false);
  await assert.rejects(cl.run("open", signer, { pool: "3505", side: 0, amount: "1" }, { ...world({ have: { uosmo: "10", [ATOM]: "10000000", [USDC]: "100000000" } }), send: async () => { throw new Error("must not send"); } }), /too little OSMO/);
  process.env.TRADER_DRY_RUN = "1";
  try { await assert.rejects(cl.run("collect", signer, { position: "42" }, { ...w, send: async () => { throw new Error("must not send"); } }), /Dry run/); }
  finally { delete process.env.TRADER_DRY_RUN; }
  new Function(osmosisScript());
});
