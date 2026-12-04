import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const po = await import("../portfolio-overview.mjs");
const db = await import("../db.mjs");

test("parts add up to the total, largest first, empty venues left out", () => {
  const { parts, total } = po.venueParts([
    { name: "A", usd: 100 }, { name: "B", usd: 0 }, { name: "C", usd: 300 }, { name: "D", usd: NaN },
  ]);
  assert.equal(total, 400);
  assert.deepEqual(parts.map(p => p.name), ["C", "A"]);
  assert.equal(parts.reduce((s, p) => s + p.usd, 0), total);
  assert.ok(Math.abs(parts.reduce((s, p) => s + p.share, 0) - 1) < 1e-9);
});

test("a venue keeps its colour when the sizes change", () => {
  const colourOf = (venues, name) => po.venueParts(venues).parts.find(p => p.name === name).colour;
  const a = [{ name: "A", usd: 100 }, { name: "B", usd: 50 }];
  const b = [{ name: "A", usd: 10 }, { name: "B", usd: 500 }];
  assert.equal(colourOf(a, "A"), colourOf(b, "A"));
  assert.equal(colourOf(a, "B"), colourOf(b, "B"));
  assert.notEqual(colourOf(a, "A"), colourOf(a, "B"));
});

test("more venues than colours: the smallest fold into Other, nothing is lost", () => {
  const venues = Array.from({ length: 11 }, (_, i) => ({ name: `V${i}`, usd: (i + 1) * 10 }));
  const { parts, total } = po.venueParts(venues);
  assert.equal(parts.length, po.VENUE_COLOURS.length);
  const other = parts.at(-1);
  assert.match(other.name, /^Other \(4\)$/);
  assert.deepEqual(other.holds, ["V0", "V1", "V2", "V3"]);
  assert.equal(parts.reduce((s, p) => s + p.usd, 0), total);
  assert.equal(new Set(parts.map(p => p.colour)).size, parts.length);
});

test("the page script survives a venue name with quotes and tags", () => {
  const html = po.renderOverview({
    venues: [{ name: `Bob's "main" <b>`, usd: 5 }, { name: "Kraken", usd: 7 }],
    failed: ["Schwab"],
    points: [{ t: 1, v: 10 }, { t: 2, v: 12 }],
  });
  assert.ok(!html.includes("<b>"));
  assert.match(html, /Schwab/);
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(m[1]);   // parses
});

test("one value an hour, and none for an empty total", () => {
  const t0 = Date.UTC(2026, 0, 1);
  assert.equal(db.insertPortfolioValue({ total: 0 }, t0), false);
  assert.equal(db.insertPortfolioValue({ total: 100, venues: [{ name: "A", usd: 100 }] }, t0), true);
  assert.equal(db.insertPortfolioValue({ total: 101 }, t0 + 59 * 60_000), false);
  assert.equal(db.insertPortfolioValue({ total: 102 }, t0 + 61 * 60_000), true);
  assert.deepEqual(db.getPortfolioValues(1, t0 + 2 * 3_600_000), [{ t: t0, v: 100 }, { t: t0 + 61 * 60_000, v: 102 }]);
});

test("by asset: one line however it is held, and a wallet's rows add up to what it counts", () => {
  const rows = po.walletAssetRows({ chains: [{ holdings: [
    { symbol: "WETH", usdValue: 100 },
    { symbol: "ETH/USDC", usdValue: 50, parts: [{ symbol: "ETH", usdValue: 30 }, { symbol: "USDC", usdValue: 20 }] },
    { symbol: "ATOM", usdValue: 12, parts: [{ symbol: "ATOM", usdValue: 10 }, { symbol: "ATOM rewards", usdValue: 2 }] },
    { symbol: "SPAM", usdValue: null },
  ] }] }, "Wallet");
  const assets = po.assetTotals([...rows, { symbol: "ETH.B", usd: 5, venue: "Kraken" }]);
  assert.deepEqual(assets.map(a => [a.name, a.usd]), [["ETH", 135], ["USDC", 20], ["ATOM", 12]]);
  assert.deepEqual(assets[0].holds, ["Wallet", "Kraken"]);
  const html = po.renderVenueRing([{ name: "Wallet", usd: 162 }], { assets });
  assert.match(html, /data-tab="asset"/);
  assert.match(html, /data-pane="asset" hidden/);
});

test("each tab's line comes out of the saved points", async () => {
  const { tabSeries } = await import("../portfolio-overview.mjs");
  const history = [
    { t: 1, venues: [{ name: "Kraken", usd: 5 }, { name: "Midgard", usd: 10 }], pools: null },
    { t: 2, venues: [{ name: "Coinbase", usd: 7 }, { name: "Midgard", usd: 10 }, { name: "LBP", usd: 1 }], pools: 4 },
  ];
  assert.deepEqual(tabSeries(history, "kr"), [{ t: 1, v: 5 }, { t: 2, v: 0 }]);
  assert.deepEqual(tabSeries(history, "cb"), [{ t: 2, v: 7 }]);
  assert.deepEqual(tabSeries(history, "wal"), [{ t: 1, v: 10 }, { t: 2, v: 11 }]);
  assert.deepEqual(tabSeries(history, "uni"), [{ t: 2, v: 4 }]);
  assert.deepEqual(tabSeries(history, "schwab"), []);
});
