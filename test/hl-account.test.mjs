import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const hla = await import("../hl-account.mjs");
const db = await import("../db.mjs");

// Shapes as Hyperliquid returns them; the numbers are made up.
const perp = {
  marginSummary: { accountValue: "50.5", totalMarginUsed: "50.5" }, withdrawable: "0.0",
  assetPositions: [
    { position: { coin: "BTC", szi: "0.01", leverage: { type: "isolated", value: 10 }, entryPx: "50000.0", positionValue: "505.0", unrealizedPnl: "5.0", liquidationPx: "45500.5", marginUsed: "50.5" } },
    { position: { coin: "ETH", szi: "0.0", entryPx: "0", positionValue: "0", unrealizedPnl: "0" } },
  ],
};
const spot = { balances: [{ coin: "USDC", total: "200.0", hold: "50.5" }] };

test("unified account: the spot figure is the whole account, margin is not counted twice", () => {
  const a = hla.summarize({ perp, spot, mode: "unifiedAccount" });
  assert.equal(a.equity, 200);
  assert.equal(a.available, 149.5);
  assert.equal(a.marginUsed, 50.5);
});

test("separate ledgers: perp account value plus spot", () => {
  const a = hla.summarize({ perp: { ...perp, withdrawable: "12" }, spot, mode: "default" });
  assert.equal(a.equity, 250.5);
  assert.equal(a.available, 212);
});

test("open positions are listed, closed ones are not", () => {
  const a = hla.summarize({ perp, spot, mode: "unifiedAccount" });
  assert.equal(a.positions.length, 1);
  const p = a.positions[0];
  assert.deepEqual([p.coin, p.side, p.size, p.entry, p.mark, p.leverage, p.isolated, p.liquidation], ["BTC", "Long", 0.01, 50000, 50500, 10, true, 45500.5]);
  assert.equal(a.unrealizedPnl, 5);
  const html = hla.renderHlAccounts([{ name: "Trader <1>", address: "0x" + "ab".repeat(20), trading: true, ...a }]);
  assert.match(html, /BTC/);
  assert.match(html, /Long/);
  assert.match(html, /10x isolated/);
  assert.match(html, /\$45,501/);
  assert.ok(!html.includes("<1>"));
});

test("an account that could not be read says so; an empty account has no positions", () => {
  const html = hla.renderHlAccounts([
    { name: "A", address: "0x" + "11".repeat(20), trading: true, error: "Hyperliquid answered 500" },
    { name: "B", address: "0x" + "22".repeat(20), trading: false, ...hla.summarize({ perp: {}, spot: {}, mode: "default" }) },
  ]);
  assert.match(html, /Could not be read: Hyperliquid answered 500/);
  assert.match(html, /No open positions/);
});

test("value points: one an hour, kept per account, older unnamed rows included", () => {
  const t0 = Date.UTC(2026, 5, 1, 12);
  assert.equal(db.insertSnapshot({ net_liq: 80 }, t0), true);                       // an older row: no account
  assert.equal(db.insertSnapshot({ net_liq: 90, account: "0xAA" }, t0 + 30 * 60_000), false);
  assert.equal(db.insertSnapshot({ net_liq: 90, account: "0xAA" }, t0 + 61 * 60_000), true);
  assert.equal(db.insertSnapshot({ net_liq: 7, account: "0xBB" }, t0 + 125 * 60_000), true);
  assert.deepEqual(db.getAccountValuePoints("0xaa"), [{ t: t0, v: 80 }, { t: t0 + 61 * 60_000, v: 90 }]);
});

test("leverage above the asset's own maximum is refused in words, anything else is not", async () => {
  const { leverageRefusal } = await import("../hyperliquid.mjs");
  assert.match(leverageRefusal("vvv", 10, 3), /VVV allows at most 3x on Hyperliquid.*10x.*3x or lower/);
  assert.equal(leverageRefusal("VVV", 3, 3), null);
  assert.equal(leverageRefusal("BTC", 10, 40), null);
  assert.equal(leverageRefusal("NOPE", 50, null), null);          // no limit known: the exchange decides
});
