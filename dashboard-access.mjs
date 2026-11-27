/**
 * dashboard-access.mjs — who may talk to the dashboard.
 *
 * The dashboard is a web server on 127.0.0.1. Until 2026-11-27 it answered
 * anything that could reach that port: any program on the Mac, and any web page
 * open in a browser (a page can send requests to localhost, and with DNS
 * rebinding it can read the answers too). It can open and close positions, so
 * that is the app's remote control left on the table.
 *
 * Three checks, all of which must pass (security-plan.md, revised order, step 3):
 *
 *   1. Host     — the request must be addressed to 127.0.0.1 or localhost on
 *                 this port. A rebinding attack arrives with the attacker's
 *                 domain in the Host header.
 *   2. Origin   — a request sent by a web page carries where the page came from.
 *                 Only the dashboard's own pages are accepted.
 *   3. Token    — a secret made at launch and held in memory. The app's own
 *                 window is given it as a cookie. A program that merely knows
 *                 the port does not have it.
 *
 * This does not stop a program that can read this app's memory or drive its
 * window. It stops the easy routes: curl, a script, a web page.
 */

import { randomBytes, timingSafeEqual } from "crypto";

export const ACCESS_COOKIE = "trader_access";

export const newAccessToken = () => randomBytes(32).toString("hex");

const same = (a, b) => {
  const x = Buffer.from(String(a ?? "")), y = Buffer.from(String(b ?? ""));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

function cookieValue(header, name) {
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * Pure. Decide what to do with a request.
 *   { allow: true }
 *   { allow: false, status, message }
 *   { allow: false, redirect, setCookie }   — a first visit carrying the token in the address
 */
export function accessDecision({ url = "/", headers = {}, port, token }) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  if (!hosts.has(String(headers.host ?? "").toLowerCase())) {
    return { allow: false, status: 403, message: "This address is not the dashboard's." };
  }
  // A browser sends Origin on anything a page scripts, and Sec-Fetch-Site on every request.
  const origin = headers.origin;
  if (origin && !origins.has(String(origin).toLowerCase())) {
    return { allow: false, status: 403, message: "Requests from other sites are not accepted." };
  }
  const site = headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") {
    return { allow: false, status: 403, message: "Requests from other sites are not accepted." };
  }

  const u = new URL(url, `http://127.0.0.1:${port}`);
  const carried = u.searchParams.get("t");
  // The cookie is enough. A link that ALSO carries the token is still sent on
  // without it: the pages match on the exact path, so "/portfolio?t=…" would
  // otherwise open the wrong page, and the token should not sit in the address.
  if (same(cookieValue(headers.cookie, ACCESS_COOKIE), token) && !same(carried, token)) return { allow: true };

  // A link that carries the token (the app's first load, or the link the standalone
  // dashboard prints): keep it as a cookie and drop it from the address.
  if (same(carried, token)) {
    u.searchParams.delete("t");
    return {
      allow: false,
      redirect: u.pathname + (u.search || ""),
      setCookie: `${ACCESS_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`,
    };
  }
  return { allow: false, status: 401, message: "Open the dashboard from the AgentSignal Trader app." };
}
