import { test } from "node:test";
import assert from "node:assert/strict";
import { accessDecision, newAccessToken, ACCESS_COOKIE } from "../dashboard-access.mjs";

const port = 4100;
const token = newAccessToken();
const cookie = `${ACCESS_COOKIE}=${token}`;
const ask = (over = {}) => accessDecision({ url: "/positions", port, token, ...over, headers: { host: "127.0.0.1:4100", cookie, ...(over.headers ?? {}) } });

test("the app's own window is let in", () => {
  assert.deepEqual(ask(), { allow: true });
  assert.deepEqual(ask({ headers: { host: "localhost:4100" } }), { allow: true });
  assert.deepEqual(ask({ headers: { origin: "http://127.0.0.1:4100", "sec-fetch-site": "same-origin" } }), { allow: true });
  assert.deepEqual(ask({ headers: { cookie: `theme=dark; ${cookie}; other=1` } }), { allow: true });
  assert.equal(token.length, 64);
  assert.notEqual(newAccessToken(), token);
});

test("a program that only knows the port is refused", () => {
  const curl = accessDecision({ url: "/api/open", port, token, headers: { host: "127.0.0.1:4100" } });
  assert.equal(curl.allow, false);
  assert.equal(curl.status, 401);
  assert.equal(ask({ headers: { cookie: `${ACCESS_COOKIE}=${"0".repeat(64)}` } }).status, 401);
  assert.equal(ask({ headers: { cookie: `${ACCESS_COOKIE}=` } }).status, 401);
  assert.equal(accessDecision({ url: "/", port, token: "", headers: { host: "127.0.0.1:4100", cookie: `${ACCESS_COOKIE}=` } }).status, 401);   // an empty secret matches nothing
});

test("a web page is refused even if the browser holds the cookie", () => {
  assert.equal(ask({ headers: { origin: "https://evil.example" } }).status, 403);
  assert.equal(ask({ headers: { "sec-fetch-site": "cross-site" } }).status, 403);
  assert.equal(ask({ headers: { "sec-fetch-site": "same-site" } }).status, 403);       // another port on localhost is another site
  assert.equal(ask({ headers: { origin: "http://localhost:3000" } }).status, 403);
});

test("a request addressed to another name is refused (DNS rebinding)", () => {
  assert.equal(ask({ headers: { host: "attacker.example:4100" } }).status, 403);
  assert.equal(ask({ headers: { host: "127.0.0.1:9999" } }).status, 403);
  assert.equal(ask({ headers: { host: "" } }).status, 403);
});

test("a link carrying the token sets the cookie and drops the token from the address", () => {
  const first = accessDecision({ url: `/review?id=abc&t=${token}`, port, token, headers: { host: "127.0.0.1:4100" } });
  assert.equal(first.allow, false);
  assert.equal(first.redirect, "/review?id=abc");
  assert.match(first.setCookie, new RegExp(`^${ACCESS_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict$`));
  assert.equal(accessDecision({ url: "/?t=wrong", port, token, headers: { host: "127.0.0.1:4100" } }).status, 401);
});

test("a link carrying the token is cleaned even when the cookie is already held", () => {
  // The desktop app sets the cookie and also puts the token on its first address.
  const d = ask({ url: `/portfolio?t=${token}` });
  assert.equal(d.allow, false);
  assert.equal(d.redirect, "/portfolio");                       // the pages match on the exact path
  assert.deepEqual(ask({ url: "/portfolio" }), { allow: true });
  assert.deepEqual(ask({ url: "/review?id=abc&t=stale" }), { allow: true });   // someone else's or an old token: the cookie still decides
});
