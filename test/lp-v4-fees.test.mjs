import test from "node:test";
import assert from "node:assert/strict";
const { pastV4Collections } = await import("../lp/history.mjs");
const { v4Salt } = await import("../lp/positions.mjs");

const Q = 1n << 128n, M = 1n << 256n;
const log = (block, delta, tokenId = "7") => ({ blockNumber: block, transactionHash: "0x" + block, args: { salt: v4Salt(tokenId), liquidityDelta: delta } });
const world = (logs, states, { limit = null } = {}) => ({
  getBlockNumber: async () => 1000n,
  getLogs: async ({ event, fromBlock, toBlock }) => {
    if (event.name === "Transfer") return logs.slice(0, 1);
    if (limit && toBlock - fromBlock > limit) throw new Error("too many results");
    return logs.filter(l => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
  },
  readContract: async ({ blockNumber }) => states(blockNumber),
});
const position = { chain: "base", tokenId: "7", poolId: "0x" + "11".repeat(32), tickLower: -60, tickUpper: 60 };

test("V4 fees are the liquidity held before a change times the growth of the fee counter", async () => {
  // Opened at block 10 with 100 liquidity; collected at 20; half removed at 30. Another position is ignored.
  const states = b => (b < 10n ? [0n, 0n, 0n] : b < 20n ? [100n, M - 2n * Q, 0n] : b < 30n ? [100n, 3n * Q, 0n] : [50n, 4n * Q, 2n * Q]);
  const client = world([log(10n, 100n), log(20n, 0n), log(30n, -50n), log(25n, 0n, "8")], states);
  const got = await pastV4Collections(position, { client });
  assert.deepEqual(got.map(c => [c.block, c.fees0, c.fees1, c.with_removal]), [[20n, 500n, 0n, false], [30n, 100n, 200n, true]]);
});

test("a node that refuses a large range is asked for smaller ones, and a failure is not 'no fees'", async () => {
  const states = b => (b < 900n ? [10n, 0n, 0n] : [10n, Q, 0n]);
  const got = await pastV4Collections(position, { client: world([log(900n, 0n)], states, { limit: 100n }) });
  assert.equal(got[0].fees0, 10n);
  await assert.rejects(pastV4Collections(position, { client: world([], states, { limit: -1n }) }));
});

test("P&L counts every deposit and withdrawal at its own day's price", async () => {
  const { positionFlows } = await import("../lp/history.mjs");
  const DAY = 86400, e18 = 10n ** 18n;
  const ev = (block, amount0, amount1) => ({ blockNumber: block, logIndex: 0, transactionHash: "0x" + block, args: { amount0, amount1 } });
  const logs = { IncreaseLiquidity: [ev(1n, 10n * e18, 0n), ev(2n, 10n * e18, 0n)], DecreaseLiquidity: [ev(3n, 5n * e18, 0n)], Collect: [ev(3n, 6n * e18, 0n)] };
  const client = { getLogs: async ({ event }) => logs[event.name], getBlock: async ({ blockNumber }) => ({ timestamp: (blockNumber - 1n) * BigInt(DAY) }) };
  const p = { chain: "base", version: "v3", tokenId: "1", token0: { address: "0xa", decimals: 18 }, token1: { address: "0xb", decimals: 18 } };
  const got = await positionFlows(p, { client, now: 3 * DAY, pricesAt: (c, a, t) => ({ "0xa": 1 + t / DAY }) });
  assert.equal(got.in.usd0 + got.in.usd1, 30);      // 10 at $1, then 10 at $2
  assert.equal(got.out.usd0, 15);                  // 5 at $3
  assert.equal(got.fees.usd0, 3);                  // the 6 collected, less the 5 that were principal
  assert.equal(got.averageUsd, (10 + 30 + 15) / 3);
  assert.equal(got.deposits, 2);
  assert.equal(got.waiting.amount0, 0);
  // Removed and not collected: not yet taken out, not fees, still there at today's price.
  logs.Collect = [];
  const held = await positionFlows(p, { client, now: 3 * DAY, pricesAt: (c, a, t) => ({ "0xa": 1 + t / DAY }) });
  assert.deepEqual([held.out.usd0, held.fees.usd0, held.waiting.amount0, held.waiting.usd0], [0, 0, 5, 20]);
});
