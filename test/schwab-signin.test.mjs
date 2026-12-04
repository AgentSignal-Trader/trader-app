import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { resolve } from "path";
import { get } from "https";
import { startSignIn, signInStatus, cancelSignIn } from "../schwab-signin.mjs";

const dataDir = mkdtempSync(resolve(tmpdir(), "schwab-"));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const codes = [];
const client = {
  redirectUri: `https://127.0.0.1:${PORT}/schwab/callback`,
  getAuthUrl: () => "https://schwab.invalid/authorize?client_id=x",
  exchangeCode: async code => { if (code === "bad") throw new Error("<refused>"); codes.push(code); },
};
const call = query => new Promise((ok, fail) => {
  get(`https://127.0.0.1:${PORT}/schwab/callback?${query}`, { rejectUnauthorized: false, agent: false }, res => {
    let body = ""; res.on("data", d => body += d); res.on("end", () => ok({ status: res.statusCode, body }));
  }).on("error", fail);
});
const start = () => startSignIn(client, { dataDir });
after(cancelSignIn);

test("the code Schwab sends back is exchanged and the server closes", async () => {
  const { url, state } = await start();
  assert.equal(state, "waiting");
  const nonce = new URL(url).searchParams.get("state");
  assert.equal((await call(`code=abc&state=${nonce}`)).status, 200);
  assert.deepEqual(codes, ["abc"]);
  assert.equal(signInStatus().state, "done");
  await assert.rejects(call("code=again"));
});

test("an answer meant for another sign-in is ignored", async () => {
  await start();
  assert.equal((await call("code=evil&state=nope")).status, 400);
  assert.equal(signInStatus().state, "waiting");
  assert.ok(!codes.includes("evil"));
  cancelSignIn();
});

test("a refused exchange is reported, and its text is escaped on the page", async () => {
  await start();
  const res = await call("code=bad");
  assert.equal(res.status, 400);
  assert.ok(!res.body.includes("<refused>"));
  assert.equal(signInStatus().error, "<refused>");
});

test("only an address on this computer is accepted", async () => {
  for (const redirectUri of ["https://example.com:4101/cb", "http://127.0.0.1:4101/cb", "https://127.0.0.1"]) {
    await assert.rejects(startSignIn({ ...client, redirectUri }, { dataDir }), /Redirect URI/);
  }
});
