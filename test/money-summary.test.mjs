import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { summarise, renderMoney } = await import("../money-summary.mjs");

test("YTD and income: nothing counted twice, and last year's stays out of this year", () => {
  const now = Date.parse("2026-12-04T00:00:00Z"), at = "2026-03-01 10:00:00";
  const row = (action, pnl, exchange, created_at = at) => ({ action, pnl, exchange, created_at, strategy_id: action === "COLLECT FEES" ? "uniswap" : "s" });
  const s = summarise({
    now, hl: { net: -100, funding: -5 },
    trades: [row("CLOSED", -90, "hyperliquid"), row("CLOSED", 7, "coinbase"), row("CLOSED", 3, "alpaca"), row("COLLECT FEES", 50, null), row("COLLECT FEES", 20, null, "2025-05-01 00:00:00"), row("CLAIM REWARDS", 2, null)],
    fills: [
      { venue: "coinbase", ms: Date.parse(at), kind: "trade", pnl: -30, unknown_qty: 0 },
      { venue: "coinbase", ms: Date.parse(at), kind: "income", usd: 4, pnl: null, unknown_qty: 0 },
      { venue: "kraken", ms: Date.parse(at), kind: "reward", usd: null, pnl: null, unknown_qty: 0 },
      { venue: "coinbase", ms: Date.parse(at), kind: "trade", pnl: 999, unknown_qty: 0, excluded: true },
    ],
  });
  assert.equal(s.ytd.total, -100 - 5 - 30 + 3 + 50 + 2 + 4);     // the log's HL and Coinbase rows are left out
  assert.deepEqual([s.income.year, s.income.all], [56, 76]);
  assert.equal(s.income.rows.find(r => r.source.startsWith("Kraken")).unpriced, 1);
  assert.equal(summarise({ now, trades: [row("CLOSED", -90, "hyperliquid")] }).ytd.total, -90);   // exchange not read: the log
  assert.match(renderMoney(s).cards, /Rewards &amp; fees collected/);
});
