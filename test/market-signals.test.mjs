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

// ── The site's newest report needs a plan (since 2026-12-02) ─────────────────

// A site that refuses the newest date without a key, as agentsignal.app does.
const gated = (seen = []) => async (url, init) => {
  const auth = init?.headers?.Authorization ?? null;
  seen.push({ url: url.replace(base, ""), auth });
  const path = url.replace(base, "");
  const ok = body => ({ ok: true, status: 200, json: async () => body });
  if (path === "/api/crypto-radar") {
    return auth ? ok({ date: "2026-11-28", score: -3, summary: "Ten hacks." }) : { ok: false, status: 402, json: async () => ({}) };
  }
  const date = path.split("date=")[1];
  const kind = path.includes("compass") ? "compass" : "radar";
  const row = d => (kind === "compass" ? { date: d, compass: d === "2026-11-28" ? -5 : -4, label: "Risk Off" } : { date: d, radar: d === "2026-11-28" ? -2 : -1, label: "Event Risk" });
  if (date === "2026-11-28") {
    return auth ? ok(row(date)) : { ok: false, status: 403, json: async () => ({ error: "The newest reading is not free.", newestFreeDate: "2026-11-27" }) };
  }
  return date === "2026-11-27" ? ok(row(date)) : { ok: false, status: 404, json: async () => ({}) };
};

test("with the API key: it is sent to the site and today's readings come back", async () => {
  const seen = [];
  const data = await ms.fetchMarketSignals({ base, now, fresh: true, apiKey: "a307_testkey", fetcher: gated(seen) });
  assert.ok(seen.length >= 3 && seen.every(s => s.auth === "Bearer a307_testkey"), "every request carries the key");
  assert.equal(data.compass.compass, -5);
  assert.equal(data.radar.radar, -2);
  assert.equal(data.crypto.score, -3);
  assert.ok(!ms.renderSignalCards(data, { base }).includes("needs a plan"));
});

test("without a plan: the reading one behind is shown and said to be, with no error", async () => {
  const seen = [];
  const data = await ms.fetchMarketSignals({ base, now, fresh: true, fetcher: gated(seen) });
  assert.ok(seen.every(s => s.auth === null), "no key, no header");
  assert.equal(data.compass.compass, -4, "the newest free report, not an error");
  assert.equal(data.compass.behind, true);
  assert.equal(data.crypto.locked, true);
  assert.ok(![data.compass, data.radar, data.crypto].some(x => x?.error));
  const html = ms.renderSignalCards(data, { base });
  assert.match(html, /Yesterday, Nov 27 · the newest needs a plan/);
  assert.match(html, /needs an AgentSignal plan/);
  assert.ok(!html.includes("Could not be read"));
});
