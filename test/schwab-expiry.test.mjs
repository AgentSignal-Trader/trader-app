import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { resolve } from "path";

process.env.TRADER_HOME = mkdtempSync(resolve(tmpdir(), "schwab-exp-"));
const { checkSchwabSignIn } = await import("../schwab-expiry.mjs");
const { SchwabClient } = await import("../exchanges/schwab.mjs");

const DAY = 86_400_000;
const setup = () => {
  const raised = [], resolved = [];
  const db = { raiseAlert: a => raised.push(a.code), resolveAlert: (_, c) => resolved.push(c) };
  const opts = { dataDir: mkdtempSync(resolve(tmpdir(), "schwab-warn-")) };
  return { raised, resolved, check: s => checkSchwabSignIn(s, db, opts) };
};

test("each warning is raised once for a sign-in", () => {
  const { raised, check } = setup();
  check({ signedInAt: 1, msLeft: 3 * DAY });
  check({ signedInAt: 1, msLeft: DAY / 2 });
  check({ signedInAt: 1, msLeft: DAY / 3 });
  check({ signedInAt: 1, msLeft: 0 });
  check({ signedInAt: 1, msLeft: 0 });
  assert.deepEqual(raised, ["schwab_signin_expiring", "schwab_signin_expired"]);
});

test("signing in again clears both and warns afresh next week", () => {
  const { raised, resolved, check } = setup();
  check({ signedInAt: 1, msLeft: 0 });
  check({ signedInAt: 2, msLeft: 7 * DAY });
  assert.ok(resolved.includes("schwab_signin_expired") && resolved.includes("schwab_signin_expiring"));
  check({ signedInAt: 2, msLeft: 0 });
  assert.equal(raised.length, 2);
});

test("an unknown sign-in date raises nothing", () => {
  const { raised, check } = setup();
  check({ authorized: true, signedInAt: null, msLeft: null });
  assert.equal(raised.length, 0);
});

test("a token refresh does not move the sign-in date", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 1800 })));
  const client = new SchwabClient("id", "secret");
  await client.exchangeCode("code");
  client._tokens.authorized_at = Date.now() - 6 * DAY;
  await client._refresh();
  const status = new SchwabClient("id", "secret").tokenStatus();
  assert.equal(status.refreshDaysLeft, "1.0");
});
