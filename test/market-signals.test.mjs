import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const ms = await import("../market-signals.mjs");
const base = "https://site.test";
const now = Date.UTC(2026, 10, 28, 3);

const site = (answers, seen = []) => async url => {
  seen.push(url);
  const path = url.replace(base, "");
  const body = answers[path];
  if (body === "boom") throw new Error("network down");
  return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
};

test("today's report missing: yesterday's is used and said to be yesterday's", async () => {
  const seen = [];
  const data = await ms.fetchMarketSignals({ base, now, fresh: true, fetcher: site({
    "/api/oracle/compass?date=2026-11-27": { date: "2026-11-27", compass: -5, label: "🔴 Strong Risk Off" },
    "/api/oracle/radar?date=2026-11-28": { date: "2026-11-28", radar: 0, label: "Neutral", nextFedDays: 12, nextCpiDays: 1, fedBlackout: false },
    "/api/crypto-radar": { date: "2026-11-28", score: -3, summary: "Ten hacks. More text.", market_context: { fear_greed: { value: 10, label: "Extreme Fear" } } },
  }, seen) });
  assert.equal(data.compass.compass, -5);
  assert.ok(seen.includes(`${base}/api/oracle/compass?date=2026-11-28`));
  const html = ms.renderSignalCards(data, { base });
  assert.match(html, /−5/);
  assert.match(html, /Strong Risk Off/);
  assert.ok(!html.includes("🔴"));
  assert.match(html, /Yesterday, Nov 27 · today&#39;s is not out yet|Yesterday, Nov 27 · today's is not out yet/);
  assert.match(html, /CPI in 1 day ·|CPI in 1 day</);
  assert.match(html, /Fear &amp; Greed 10, Extreme Fear/);
  assert.match(html, /Ten hacks\./);
  assert.ok(!html.includes("More text.<"));
});

test("one source failing leaves the other cards, and is not kept", async () => {
  const answers = { "/api/oracle/compass?date=2026-11-28": { date: "2026-11-28", compass: 2, label: "Risk On" }, "/api/crypto-radar": "boom" };
  const data = await ms.fetchMarketSignals({ base, now, fresh: true, fetcher: site(answers) });
  assert.equal(data.radar, null);
  assert.match(data.crypto.error, /network down/);
  const html = ms.renderSignalCards(data, { base });
  assert.match(html, /\+2/);
  assert.match(html, /Could not be read: network down/);
  assert.match(html, /No report in the last 4 days/);
  // not cached: the next read asks again
  const seen = [];
  await ms.fetchMarketSignals({ base, now: now + 20 * 60_000, fetcher: site(answers, seen) });
  assert.ok(seen.length > 0);
});

test("a good read is kept for ten minutes", async () => {
  const answers = {
    "/api/oracle/compass?date=2026-11-28": { date: "2026-11-28", compass: 0, label: "Neutral" },
    "/api/oracle/radar?date=2026-11-28": { date: "2026-11-28", radar: -2, label: "Caution" },
    "/api/crypto-radar": { date: "2026-11-28", score: 1, summary: "Calm." },
  };
  await ms.fetchMarketSignals({ base, now, fresh: true, fetcher: site(answers) });
  const seen = [];
  await ms.fetchMarketSignals({ base, now: now + 9 * 60_000, fetcher: site(answers, seen) });
  assert.equal(seen.length, 0);
  await ms.fetchMarketSignals({ base, now: now + 11 * 60_000, fetcher: site(answers, seen) });
  assert.equal(seen.length, 3);
});
