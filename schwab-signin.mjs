/**
 * schwab-signin.mjs — Schwab's sign-in (OAuth), from the app or the command line.
 *
 * Schwab sends the owner's browser back to an https address on this computer. A
 * temporary server answers there with a self-signed certificate, exchanges the
 * code for tokens (exchanges/schwab.mjs saves them) and closes. It listens on
 * 127.0.0.1 only, for ten minutes at most, one sign-in at a time.
 */

import { createServer } from "https";
import { execFileSync } from "child_process";
import { X509Certificate, randomBytes } from "crypto";
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "fs";
import { resolve } from "path";
import { DATA_DIR } from "./paths.mjs";

// The system's own openssl: an app opened from the Finder has no Homebrew in its PATH.
const OPENSSL = process.platform === "darwin" ? "/usr/bin/openssl" : "openssl";
const TIMEOUT_MS = 10 * 60_000;

let current = null;   // { state: "waiting" | "done" | "failed", url, error, server, timer }

function certificate(dir) {
  const certPath = resolve(dir, "schwab-cert.pem"), keyPath = resolve(dir, "schwab-key.pem");
  try {
    const cert = readFileSync(certPath), key = readFileSync(keyPath);
    if (Date.parse(new X509Certificate(cert).validTo) > Date.now() + 86_400_000) return { cert, key };
  } catch { /* none yet, or unreadable: make one */ }
  mkdirSync(dir, { recursive: true });
  const conf = resolve(dir, "schwab-san.cnf");
  writeFileSync(conf, [
    "[req]", "distinguished_name = dn", "x509_extensions = ext", "prompt = no",
    "[dn]", "CN = 127.0.0.1",
    "[ext]", "subjectAltName = IP:127.0.0.1",
  ].join("\n"));
  execFileSync(OPENSSL, ["req", "-x509", "-newkey", "rsa:2048", "-sha256", "-days", "365", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-config", conf], { stdio: "pipe" });
  chmodSync(keyPath, 0o600);
  return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

function callbackAddress(redirectUri) {
  let u;
  try { u = new URL(redirectUri); } catch { u = null; }
  if (!u || u.protocol !== "https:" || u.hostname !== "127.0.0.1" || !(Number(u.port) >= 1024)) {
    throw new Error("The Redirect URI must be an https://127.0.0.1:<port>/… address, for example https://127.0.0.1:4101/schwab/callback");
  }
  return { port: Number(u.port), path: u.pathname };
}

const escape = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const page = (title, text) => `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${title}</title>
<style>body{background:#09090b;color:#fafafa;font-family:system-ui,sans-serif;text-align:center;padding-top:20vh}</style></head>
<body><h2>${title}</h2><p>${escape(text)}</p></body></html>`;

function finish(job, state, error = null) {
  if (job.state !== "waiting") return;
  job.state = state;
  job.error = error;
  clearTimeout(job.timer);
  job.server.close();
}

export function signInStatus() {
  return current ? { state: current.state, url: current.url, error: current.error } : { state: "idle" };
}

export function cancelSignIn() {
  if (current) finish(current, "failed", "Cancelled");
}

/** Start listening for Schwab's answer. Resolves with the address to open in a browser. */
export async function startSignIn(client, { dataDir = DATA_DIR, timeoutMs = TIMEOUT_MS } = {}) {
  if (current?.state === "waiting") return signInStatus();
  const { port, path } = callbackAddress(client.redirectUri);
  const nonce = randomBytes(16).toString("hex");
  const url = `${client.getAuthUrl()}&state=${nonce}`;
  const job = { state: "waiting", url, error: null };
  let used = false;

  job.server = createServer(certificate(dataDir), async (req, res) => {
    const asked = new URL(req.url, `https://127.0.0.1:${port}`);
    const answer = (status, title, text) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(page(title, text));
    };
    if (asked.pathname !== path || used || job.state !== "waiting") return answer(404, "Not found", "");
    const code = asked.searchParams.get("code");
    const refused = asked.searchParams.get("error_description") ?? asked.searchParams.get("error");
    const state = asked.searchParams.get("state");
    if (state && state !== nonce) return answer(400, "Not this sign-in", "Start again from the app.");
    if (!code && !refused) return answer(400, "No code", "Schwab sent no authorization code.");
    used = true;
    try {
      if (refused) throw new Error(refused);
      await client.exchangeCode(code);
      answer(200, "Schwab connected", "You can close this tab and go back to the app.");
      finish(job, "done");
    } catch (e) {
      answer(400, "Schwab sign-in failed", e.message);
      finish(job, "failed", e.message);
    }
  });

  await new Promise((ok, fail) => {
    job.server.once("error", e => fail(e.code === "EADDRINUSE"
      ? new Error(`Port ${port} is already in use. Close whatever is using it and try again.`) : e));
    job.server.listen(port, "127.0.0.1", ok);
  });
  job.timer = setTimeout(() => finish(job, "failed", "No answer from Schwab within ten minutes"), timeoutMs);
  job.timer.unref();
  current = job;
  return signInStatus();
}
