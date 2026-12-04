import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { fifo, byVenueYear } = await import("../fifo.mjs");
const ti = await import("../trade-import.mjs");
const db = await import("../db.mjs");

const f = (side, qty, usd, ms, extra = {}) => ({ venue: "kraken", id: `${ms}`, ms, asset: "AKT", side, qty, usd, fee_usd: 0, kind: "trade", ...extra });

test("first in first out, across Kraken and Coinbase, and what has no cost is said", () => {
  const r = fifo([f("buy", 10, 10, 1), f("buy", 10, 30, 2, { venue: "coinbase" }), f("sell", 15, 60, 3), f("sell", 10, 40, 4)]);
  assert.equal(r[2].pnl, 60 - 10 - 15);
  assert.deepEqual([r[3].pnl, r[3].matched_qty, r[3].unknown_qty], [5, 5, 5]);
  assert.deepEqual(byVenueYear(r).kraken[1970], { pnl: 40, closes: 2, unknown: 1, fees: 0 });
  const reward = fifo([f("buy", 1, null, 1, { kind: "reward" }), f("sell", 1, 5, 2)]);
  assert.deepEqual([reward[1].pnl, reward[1].unknown_qty], [null, 1]);
});

test("an option sold to open and bought back", () => {
  const o = { venue: "schwab", asset: "X  260101C00010000" };
  const r = fifo([f("sell", 1, 200, 1, { ...o, effect: "OPENING" }), f("buy", 1, 50, 2, { ...o, effect: "CLOSING" })]);
  assert.deepEqual([r[0].pnl, r[1].pnl], [null, 150]);
});

test("a Kraken trade is its two ledger sides; a reward has no cost", () => {
  const fills = ti.krakenFills([
    { id: "a", refid: "T1", type: "trade", asset: "ZUSD", amount: "-100", fee: "0.26", time: 1 },
    { id: "b", refid: "T1", type: "trade", asset: "XXBT", amount: "0.002", fee: "0", time: 1 },
    { id: "c", refid: "S1", type: "staking", asset: "AKT", amount: "2", fee: "0", time: 2 },
    { id: "d", refid: "D1", type: "deposit", asset: "AKT", amount: "50", fee: "0", time: 3 },
  ]);
  assert.deepEqual(fills.map(x => [x.asset, x.side, x.qty, x.usd, x.fee_usd, x.kind]), [["AKT", "buy", 2, null, 0, "reward"], ["BTC", "buy", 0.002, 100, 0.26, "trade"]]);
});

test("importing again adds nothing; one exchange failing leaves the others", async () => {
  const read = async venue => { if (venue === "schwab") throw new Error("not signed in"); return venue === "kraken" ? [f("buy", 1, 1, 1)] : null; };
  const first = await ti.importTrades({ read, save: db.saveExchangeFills });
  assert.deepEqual([first.results.kraken.added, first.results.coinbase.ok, first.results.schwab.error], [1, false, "not signed in"]);
  assert.equal((await ti.importTrades({ read, save: db.saveExchangeFills })).results.kraken.added, 0);
});

test("Crypto.com: a full page is split by time, and a fee in the coin changes what arrived", async () => {
  const t = (id, ms) => ({ trade_id: id, instrument_name: "CRO_USD", side: "BUY", traded_quantity: "10", traded_price: "0.1", fees: "-1", fee_instrument_name: "CRO", create_time: ms });
  assert.deepEqual([ti.cryptocomFill(t("1", 5)).qty, ti.cryptocomFill(t("1", 5)).usd], [9, 1]);
  const all = Array.from({ length: 150 }, (_, i) => t(String(i), 1000 + i * 500_000));
  const request = async (_m, p) => ({ data: all.filter(x => x.create_time >= p.start_time && x.create_time <= p.end_time).slice(0, 100) });
  const got = await ti.readCryptocom({ request, now: 86_400_000, days: 1, pause: async () => {} });
  assert.equal(got.length, 150);
});

test("Schwab: an expired option closes for nothing; a split leaves the cost unknown", () => {
  const entry = (description, assetType, amount) => ({ type: "RECEIVE_AND_DELIVER", activityId: 1, time: "2026-01-02T00:00:00Z", description, transferItems: [{ instrument: { assetType, symbol: "X" }, amount, cost: 0 }] });
  assert.deepEqual(ti.schwabFills(entry("REMOVAL OF OPTION DUE TO EXPIRATION", "OPTION", 1)).map(x => [x.side, x.usd, x.effect]), [["buy", 0, "CLOSING"]]);
  const [split] = ti.schwabFills(entry("Mandatory Reverse Split", "EQUITY", -10));
  assert.equal(split.kind, "corporate");
  const s = { venue: "schwab", asset: "X" };
  const r = fifo([f("buy", 10, 100, 1, s), { ...split, ms: 2 }, f("sell", 1, 50, 3, s)]);
  assert.deepEqual([r[2].pnl, r[2].unknown_qty], [null, 1]);
});

test("average cost, a hand-set cost, and corrections that survive deleting the import", async () => {
  const two = [f("buy", 10, 10, 1), f("buy", 10, 30, 2), f("sell", 10, 40, 3)];
  assert.equal(fifo(two)[2].pnl, 30);
  assert.equal(fifo(two, { method: "average" })[2].pnl, 20);
  assert.deepEqual([fifo([f("sell", 2, 10, 1, { unit_cost: 3 })])[0].pnl, fifo([f("sell", 2, 10, 1, { unit_cost: 3 })])[0].unknown_qty], [4, 0]);

  const is = await import("../import-settings.mjs");
  const ms = Date.parse("2026-03-01");
  const sale = f("sell", 2, 10, ms, { venue: "coinbase", id: "s1", asset: "ZZ" });
  db.saveExchangeFills([sale]);
  const mine = () => is.importedHistory().results.find(r => r.id === "s1");
  assert.equal(mine().pnl, null);
  is.correctFill({ venue: "coinbase", id: "s1", unit_cost: "$3" });
  assert.equal(mine().pnl, 4);
  assert.throws(() => is.correctFill({ venue: "coinbase", id: "s1", usd: "abc" }), /number/);
  db.deleteExchangeFills("coinbase");
  db.saveExchangeFills([sale]);
  assert.equal(mine().pnl, 4);
  is.correctFill({ venue: "coinbase", id: "s1", excluded: true });
  assert.equal(is.importedHistory().years.coinbase, undefined);
  is.saveImportSettings({ from: "2027-01-01", venues: ["kraken", "nope"], show: false });
  assert.deepEqual([is.importedHistory().results.length, is.importSettings().venues, is.importSettings().show], [0, ["kraken"], false]);
  assert.throws(() => is.saveImportSettings({ method: "lifo" }), /method/);
});

test("a Kraken rollover is a financing cost, not a sale", () => {
  const rows = ti.krakenFills([
    { id: "m", refid: "1", type: "margin", asset: "ZUSD", amount: "5", fee: "1", time: 1 },
    { id: "r", refid: "2", type: "rollover", asset: "ZUSD", amount: "0", fee: "0.5", time: 2 },
    { id: "o", refid: "3", type: "margin", asset: "ZUSD", amount: "0", fee: "0.25", time: 3 },
  ]);
  assert.deepEqual(rows.map(r => r.kind), ["margin", "fee", "fee"]);
  assert.deepEqual(byVenueYear(fifo(rows)).kraken[1970], { pnl: 3.25, closes: 1, unknown: 0, fees: -0.75 });
});
