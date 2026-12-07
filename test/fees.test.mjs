import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";

const fees = await import("../fees.mjs");
const engine = await import("../swap/engine.mjs");
const assets = await import("../swap/assets.mjs");

const answer = over => ({
  swaps: { evm: { address: "0x" + "Ab".repeat(20), bips: 30 }, osmosis: { address: "osmo1z0alvng32gen32s64dhd7da0ju342t2pf9hcma", bips: 40 }, solana: { address: "62MH6ZgdvukevhJeSjWquaeevnn8hBkYwwwRAw7cis9m", bips: 50 }, swapkit: { bips: 20 }, thorchain: { bips: 10 } },
  pools: { evm: { address: "0x" + "cd".repeat(20) }, solana: { address: null }, collectBips: 100, compoundBips: 50, rerangeBips: 0, exitBips: 100 },
  staking: { cosmos: { address: null }, claimBips: 100, compoundBips: 0, claimSwapBips: 100 },
  ...over,
});
const site = (body, status = 200) => async () => ({ ok: status === 200, status, json: async () => body });
const io = () => { const files = {}; return { files, writeFile: (p, t) => { files[p] = t; }, readFile: p => { if (!(p in files)) throw new Error("ENOENT"); return files[p]; } }; };

test("the site's fees are used when they are within this app's limits", async () => {
  fees._reset();
  const f = await fees.currentFees({ env: {}, fetcher: site(answer()), ...io() });
  assert.equal(f.from, "site");
  assert.deepEqual(f.swaps.evm, { address: "0x" + "ab".repeat(20), bips: 30 });
  assert.deepEqual([f.swaps.osmosis.bips, f.swaps.solana.bips, f.swaps.swapkit.bips, f.swaps.thorchain.bips], [40, 50, 20, 10]);
  assert.deepEqual([f.pools.evm.address, f.pools.collectBips, f.pools.exitBips], ["0x" + "cd".repeat(20), 100, 100]);
  assert.deepEqual(fees.swapFeeFor(f, "osmosis"), { feeBips: 40, feeTo: "osmo1z0alvng32gen32s64dhd7da0ju342t2pf9hcma" });
  assert.deepEqual(fees.swapFeeFor(f, "swapkit"), { feeBips: 20 });
});

test("a fee above the cap or an address wrong for its chain is not used: the built-in figure is, field by field", async () => {
  const bad = fees.checked(answer({
    swaps: { evm: { address: "0x" + "ab".repeat(20), bips: 5000 }, osmosis: { address: "osmo1z0alvng32gen32s64dhd7da0ju342t2pf9hcmb", bips: 40 }, solana: { address: "0x" + "ab".repeat(20), bips: -1 }, swapkit: { bips: 101 }, thorchain: { bips: 2.5 } },
    pools: { evm: { address: "not an address" }, solana: { address: "osmo1z0alvng32gen32s64dhd7da0ju342t2pf9hcma" }, collectBips: 1001, compoundBips: "50", rerangeBips: 1000, exitBips: null },
    staking: { cosmos: { address: "osmo1z0alvng32gen32s64dhd7da0ju342t2pf9hcma" }, claimBips: 9999, compoundBips: 100, claimSwapBips: 0 },
  }));
  const B = fees.BUILT_IN;
  assert.deepEqual(bad.swaps.evm, { address: "0x" + "ab".repeat(20), bips: B.swaps.evm.bips });          // the address stands, the size does not
  assert.deepEqual(bad.swaps.osmosis, { address: B.swaps.osmosis.address, bips: 40 });                      // a mistyped address: ours, the size stands
  assert.deepEqual(bad.swaps.solana, B.swaps.solana);
  assert.deepEqual([bad.swaps.swapkit.bips, bad.swaps.thorchain.bips], [B.swaps.swapkit.bips, B.swaps.thorchain.bips]);
  assert.deepEqual(bad.pools, { evm: { address: null }, solana: { address: null }, collectBips: 0, compoundBips: 0, rerangeBips: 1000, exitBips: 0 });
  assert.deepEqual(bad.staking, { cosmos: { address: null }, claimBips: 0, compoundBips: 100, claimSwapBips: 0 });
  assert.deepEqual(fees.checked(null), fees.checked({}));
  assert.deepEqual(fees.CAPS, { swapBips: 100, rewardBips: 1000 });
});

test("the site down: the last good answer, then the built-in figures; never an error", async () => {
  fees._reset();
  const disk = io();
  let t = 1_000_000;
  const now = () => t;
  await fees.currentFees({ env: {}, fetcher: site(answer()), now, ...disk });
  assert.equal(Object.keys(disk.files).length, 1);
  // A fresh start with the site down: the saved answer
  fees._reset();
  const down = async () => { throw new Error("ENOTFOUND"); };
  const saved = await fees.currentFees({ env: {}, fetcher: down, now, ...disk });
  assert.deepEqual([saved.from, saved.swaps.evm.bips], ["saved", 30]);
  // No saved answer either
  fees._reset();
  const none = await fees.currentFees({ env: {}, fetcher: site({ error: "x" }, 500), now, ...io() });
  assert.deepEqual([none.from, none.swaps.evm.bips, none.pools.collectBips], ["built-in", 25, 0]);
  // After a failure the site is not asked again for five minutes
  let asked = 0;
  const counting = async () => { asked++; throw new Error("down"); };
  fees._reset();
  await fees.currentFees({ env: {}, fetcher: counting, now, ...io() });
  await fees.currentFees({ env: {}, fetcher: counting, now, ...io() });
  t += 301_000;
  await fees.currentFees({ env: {}, fetcher: counting, now, ...io() });
  assert.equal(asked, 2);
  fees._reset();
});

test("each swap backend is quoted and run with its own fee", async () => {
  const seen = [];
  const provider = id => ({ id, label: id, supports: () => true, quote: async req => { seen.push([id, req.feeBips, req.feeTo ?? null]); return [{ provider: id, via: [id], amountOut: 1n, steps: [{ label: "x" }], needs: [], raw: {} }]; } });
  const f = fees.checked(answer());
  const ATOM = assets.findAsset("cosmos:atom"), OSMO = assets.ASSETS.find(a => a.chain === "osmosis");
  await engine.quoteAll({ from: ATOM, to: OSMO, amount: 1n, slippagePct: 1, feeBips: 25 }, [provider("osmosis"), provider("jupiter"), provider("thorchain"), provider("uniswap")], f);
  assert.deepEqual(seen, [["osmosis", 40, "osmo1z0alvng32gen32s64dhd7da0ju342t2pf9hcma"], ["jupiter", 50, "62MH6ZgdvukevhJeSjWquaeevnn8hBkYwwwRAw7cis9m"], ["thorchain", 10, null], ["uniswap", 30, "0x" + "ab".repeat(20)]]);
});

test("a signal priced above the app's ceiling is not paid for", async () => {
  const { signalPriceUsd, maxSignalUsd } = await import("../execution.mjs");
  assert.equal(signalPriceUsd({ accepts: [{ amount: "10000" }] }), 0.01);
  assert.equal(signalPriceUsd({ accepts: { maxAmountRequired: "5000000" } }), 5);
  assert.ok(Number.isNaN(signalPriceUsd({ accepts: [{}] })));
  assert.equal(maxSignalUsd({}), 0.10);
  assert.equal(maxSignalUsd({ SIGNAL_MAX_USD: "0.5" }), 0.5);
  assert.equal(signalPriceUsd({ accepts: [{ amount: "10000" }] }) <= maxSignalUsd({}), true);
  assert.equal(signalPriceUsd({ accepts: [{ amount: "5000000" }] }) <= maxSignalUsd({}), false);
  assert.equal(NaN <= maxSignalUsd({}), false);
});
