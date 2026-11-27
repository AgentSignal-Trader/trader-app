/**
 * agent-wallet.mjs — switch Hyperliquid trading to a trading-only key.
 *
 * Hyperliquid lets an account approve an "API wallet": a separate key that can
 * place and cancel orders for the account but cannot withdraw its funds or send
 * them to another address. With that key in the app instead of the account's
 * own, a program that steals it cannot take the money. It could still trade
 * badly on purpose, so the account should hold only working capital.
 * See security-plan.md, "Revised order", step 1.
 *
 * Three separate, explicit steps, each started by the owner:
 *   1. createTradingOnlyKey  — make a new key here, have the account approve it,
 *                              check Hyperliquid lists it, trade with it from now on.
 *   2. (the owner checks trading still works)
 *   3. removeMainKey         — take the account's own key out of this app.
 * Nothing here runs on a timer.
 */

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  getWallet, listWallets, insertWallet, deleteWallet, setTradingWallet, getTradingWallet,
} from "./db.mjs";

/** The name Hyperliquid shows for this app's key. Approving the same name again replaces the old key. */
export const AGENT_NAME = "AgentSignal";   // Hyperliquid allows 1 to 16 characters

/** How long before the trading key's end date the app starts saying so. */
export const EXPIRY_WARNING_DAYS = 14;

const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function hl(deps) {
  return deps.hl ?? await import("./hyperliquid.mjs");
}

function mainWallet(walletId) {
  const w = getWallet(walletId);
  if (!w) throw new Error("Wallet not found");
  if (w.hl_account) throw new Error("That is already a trading-only key. Pick the wallet that owns the Hyperliquid account.");
  let account;
  try { account = privateKeyToAccount(w.key).address.toLowerCase(); }
  catch { throw new Error("That wallet's key could not be read"); }
  return { wallet: w, account };
}

/**
 * What switching would do. Changes nothing.
 * { account, wallet_name, approved_now: [{ address, name }], replaces, already: wallet id | null }
 */
export async function previewTradingOnlyKey(walletId, deps = {}) {
  const { wallet, account } = mainWallet(walletId);
  const api = await hl(deps);
  const agents = await api.getAgents(account);
  const mine = listWallets().find(w => w.hl_account === account) ?? null;
  return {
    account, wallet_id: wallet.id, wallet_name: wallet.name,
    approved_now: agents.map(a => ({ address: a.address, name: a.name })),
    // Approving the same name again deregisters the key that had it.
    replaces: agents.find(a => a.name === AGENT_NAME)?.address ?? null,
    already: mine ? mine.id : null,
    agent_name: AGENT_NAME,
  };
}

/**
 * Make a trading-only key, have the account approve it, confirm Hyperliquid
 * lists it, and make it the key this app trades with.
 * Returns { wallet_id, agent_address, account }. Throws, leaving the app as it
 * was, if the approval is refused or cannot be confirmed.
 */
export async function createTradingOnlyKey(walletId, deps = {}) {
  const { wallet, account } = mainWallet(walletId);
  const api = await hl(deps);

  const agentKey = (deps.generateKey ?? generatePrivateKey)();
  const agentAddress = privateKeyToAccount(agentKey).address.toLowerCase();

  // Signed by the account's own key: only the account can approve a key for itself.
  await api.approveAgent(wallet.key, agentAddress, AGENT_NAME);

  // Do not trust the reply alone. Ask Hyperliquid which keys the account has approved.
  let listed = false;
  for (let attempt = 0; attempt < (deps.attempts ?? 6) && !listed; attempt++) {
    if (attempt) await sleep(deps.waitMs ?? 1500);
    try { listed = (await api.getAgents(account)).some(a => a.address === agentAddress); } catch {}
  }
  if (!listed) {
    throw new Error("Hyperliquid accepted the request but does not list the new key as approved. Nothing in this app was changed. Check app.hyperliquid.xyz → More → API, then try again.");
  }

  // Replace this app's earlier trading-only key for the same account, if any: it has just been deregistered.
  for (const old of listWallets().filter(w => w.hl_account === account)) deleteWallet(old.id);

  const id = `hl-agent-${Date.now()}`;
  insertWallet({ id, name: `Hyperliquid trading key for ${short(account)}`, key: agentKey, hl_account: account });
  setTradingWallet(id);
  return { wallet_id: id, agent_address: agentAddress, account, replaced_main_as_trader: wallet.id };
}

/**
 * Is the trading-only key this app trades with still approved?
 * { applies: false } when the app is not using one.
 * { applies: true, ok, account, agent_address, reason? }
 */
export async function checkTradingKey(deps = {}) {
  const tw = getTradingWallet();
  if (!tw?.hl_account) return { applies: false };
  const api = await hl(deps);
  const agent = privateKeyToAccount(tw.key).address.toLowerCase();
  const agents = await api.getAgents(tw.hl_account);
  const mine = agents.find(a => a.address === agent) ?? null;
  const ok = !!mine;
  // Hyperliquid gives an approval an end date (about 90 days when this was
  // written). Renewing needs the account's own key, so say so well ahead.
  const now = deps.now ?? Date.now();
  const expiresAt = mine?.validUntil ? Number(mine.validUntil) : null;
  const daysLeft = expiresAt ? Math.floor((expiresAt - now) / 86_400_000) : null;
  const expiry = expiresAt == null ? {} : {
    expires_on: new Date(expiresAt).toISOString().slice(0, 10),
    days_left: daysLeft,
    ...(daysLeft <= EXPIRY_WARNING_DAYS ? {
      expiring: `The Hyperliquid trading key expires on ${new Date(expiresAt).toISOString().slice(0, 10)} (${daysLeft <= 0 ? "today" : `${daysLeft} day${daysLeft === 1 ? "" : "s"} left`}). After that trades are refused. Renew it in Settings → Wallets with "Use a trading-only key for Hyperliquid…"; that needs your main wallet key in the app, or approve a new key on app.hyperliquid.xyz.`,
    } : {}),
  };
  return {
    applies: true, ok, account: tw.hl_account, agent_address: agent, ...(ok ? expiry : {}),
    ...(ok ? {} : { reason: "Hyperliquid no longer lists this app's trading key as approved. It may have been replaced, or removed because the account ran out of funds. Trades will be refused until a new key is approved (Settings → Wallets)." }),
  };
}

/**
 * Take the account's own key out of this app. Refused unless a trading-only key
 * for that account is in place, approved, and is what the app trades with, so
 * removing the key cannot stop trading. The key is not recoverable from the app
 * afterwards: the owner must hold it somewhere else.
 * Returns { removed: wallet id, account, still_needed_for: [...] }.
 */
export async function removeMainKey(walletId, deps = {}) {
  const { wallet, account } = mainWallet(walletId);
  const tw = getTradingWallet();
  if (!tw || tw.hl_account !== account) {
    throw new Error("This app is not trading with a trading-only key for that account yet. Create one first, and check a trade works.");
  }
  const status = await checkTradingKey(deps);
  if (!status.ok) throw new Error("The trading-only key is not approved on Hyperliquid right now, so the main key was left in place.");
  deleteWallet(wallet.id);
  return { removed: wallet.id, account };
}

/** What stops working from this app once the account's own key is gone. Shown before removal. */
export const WITHOUT_MAIN_KEY = [
  "Depositing to and withdrawing from Hyperliquid from this app. Do that on app.hyperliquid.xyz.",
  "Moving USDC between spot and perp from this app.",
  "Paying for signals with x402 from that wallet. An AgentSignal API key, or a separate small payment wallet, covers this.",
  "Collecting Uniswap fees for positions that wallet owns.",
  "Approving a new trading-only key later: you will need to add the main key again, or approve one on Hyperliquid's site.",
];
