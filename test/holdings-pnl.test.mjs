import { test } from "node:test";
import assert from "node:assert/strict";
import { openLots } from "../fifo.mjs";
import { costBasis, pnlCells, schwabOpenPnl } from "../holdings-pnl.mjs";
import { steps, renderOnboarding } from "../onboarding.mjs";

const fill = (ms, side, qty, usd, extra = {}) => ({ venue: "coinbase", id: String(ms), ms, asset: "BTC", side, qty, usd, fee_usd: 0, kind: "trade", ...extra });

test("open P&L uses the newest lots and leaves unknown cost out", () => {
  const lots = openLots([fill(1, "buy", 1, 100), fill(2, "buy", 1, 300), fill(3, "sell", 0.5, 200)]);
  assert.deepEqual(costBasis(lots, { BTC: 1 }).BTC, { unit: 300, known: 1 });
  assert.equal(costBasis(lots, { BTC: 1.5 }).BTC.unit, (300 + 50) / 1.5);
  assert.equal(costBasis(lots, { BTC: 3 }).BTC.known, 0.5);
  assert.deepEqual(costBasis(openLots([fill(1, "buy", 1, null, { kind: "reward" })]), { BTC: 1 }), {});
  assert.match(pnlCells({ unit: 300, known: 1 }, 1, 330), /\+\$30\.00 \(\+10\.0%\)/);
  assert.match(pnlCells(undefined, 1, 330), /—/);
  assert.match(schwabOpenPnl({ longQuantity: 2, averagePrice: 5, marketValue: 800, instrument: { assetType: "OPTION" } }), /−\$200\.00/);
});

test("setup steps show until the app is set up", () => {
  assert.match(renderOnboarding(steps({})), /Welcome/);
  assert.match(renderOnboarding(steps({ wallets: 1 })), /Finish setting up[\s\S]*Hide/);
  assert.equal(renderOnboarding(steps({ exchanges: 1, agentKey: true, alchemyKey: true, strategies: 1 })), "");
});
