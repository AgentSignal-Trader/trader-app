#!/usr/bin/env node
/**
 * dashboard.mjs — AgentSignal Trader local dashboard
 * Open: http://localhost:4100
 */

import { createServer } from "http";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

import { APP_DIR, ENV_PATH, loadEnv } from "./paths.mjs";

// Code and static files live in APP_DIR; .env and data/ live in TRADER_HOME.
const __dirname = APP_DIR;
const PORT = parseInt(process.env.DASHBOARD_PORT ?? "4100");

loadEnv();

// Live binding (not a startup snapshot): reassigned whenever the trading wallet
// switches, so every signing path follows the selector without a restart.
let PRIVATE_KEY = process.env.AGENT_PRIVATE_KEY;
function getSignalUrl() { return process.env.AGENT_SIGNAL_URL ?? "https://agentsignal.app"; }

async function getAgentSignalUser() {
  const key = process.env.AGENT_API_KEY?.trim();
  if (!key) return null;
  try {
    const res = await fetch(`${getSignalUrl()}/api/auth/me`, {
      headers: { "Authorization": "Bearer " + key },
    });
    if (!res.ok) return null;
    return await res.json(); // { valid, email, tier }
  } catch { return null; }
}

function getSchwabClient() {
  const key = process.env.SCHWAB_API_KEY?.trim();
  const sec = process.env.SCHWAB_APP_SECRET?.trim();
  if (!key || !sec) return null;
  return new SchwabClient(key, sec);
}

// ── Schedule ──────────────────────────────────────────────────────────────────

function parseCron(cron) {
  try {
    const [minute, hour, , , days] = cron.split(" ");
    const utcH = parseInt(hour);
    if (isNaN(utcH)) {
      // e.g. "0 * * * *" — hourly
      return { label: "every hour", detail: `Cron: ${cron} — runs at the top of every hour, 24/7` };
    }
    const utcM = parseInt(minute);
    const edtH = utcH - 4;
    const fmt = (h, m) => `${((h + 24) % 24) % 12 || 12}:${String(m).padStart(2,"0")} ${((h + 24) % 24) >= 12 ? "PM" : "AM"}`;
    const daysLabel = days === "1-5" ? "weekdays" : days === "*" ? "every day" : `days ${days}`;
    return {
      label: `${fmt(edtH, utcM)} ET on ${daysLabel}`,
      detail: `Cron: ${cron} — runs at ${hour}:${String(utcM).padStart(2,"0")} UTC on ${daysLabel}`,
    };
  } catch {
    return { label: "on schedule", detail: `Cron: ${cron}` };
  }
}

function parseSchedules() {
  try {
    const content = readFileSync(resolve(__dirname, "ecosystem.config.cjs"), "utf8");
    const matches = [...content.matchAll(/cron_restart:\s*["']([^"']+)["']/g)];
    const stocksCron = matches[0]?.[1] ?? "31 13 * * 1-5";
    const cryptoCron = matches[1]?.[1] ?? "0 * * * *";
    return { stocks: parseCron(stocksCron), crypto: parseCron(cryptoCron) };
  } catch {
    return {
      stocks: { label: "9:31 AM ET on weekdays", detail: "Stocks run at market open" },
      crypto: { label: "every hour", detail: "Crypto runs hourly — 24/7 markets" },
    };
  }
}

const SCHEDULES = parseSchedules();

import { accessDecision, newAccessToken } from "./dashboard-access.mjs";
import { rangeGauge, RANGE_GAUGE_CSS } from "./range-gauge.mjs";
import { VAULT_DIALOG_CSS, vaultDialogScript } from "./vault-dialog.mjs";
import { LP_PAGE_CSS, lpPageScript } from "./lp-page.mjs";
import { SWAP_CSS, renderSwapPage } from "./swap-page.mjs";
import { STAKING_CSS, stakingScript } from "./staking-page.mjs";
import { TOKEN_ICON_CSS, tokenIconScript, tokenIcon } from "./token-icons.mjs";
import { poolsScript } from "./pools-page.mjs";
import { RAYDIUM_CSS, raydiumScript } from "./raydium-page.mjs";
import { osmosisScript } from "./osmosis-page.mjs";
import { COSMOS_ACTIONS_CSS, cosmosActionsScript } from "./cosmos-page.mjs";
import { vaultPassword, saveVaultPassword, removeEnvLines, migrationStatus, moveKeysToKeychain, SECRET_ENV_NAMES, fingerprintStatus, turnOnFingerprint, turnOffFingerprint, unlockWalletKeys } from "./key-migration.mjs";
import {
  getStrategies, getStrategy, upsertStrategy, setStrategyVenue, setStrategyActive, setSubscriptionPeriod, setSubscriptionExpiry,
  deleteStrategy, getSignalHistory, getAllRecentTrades, getLatestSignal,
  countSignals, countFetchesToday, countFetchesTotal, getRecentSignalEvents, getYtdPnl,
  getSnapshots, insertSnapshot, hasSnapshots, backfillSnapshotsFromTrades, insertTrade,
  insertLiquidationTrade, getTradeHistory, insertPastTrade, lastStrategyForAsset,
  maybeCreateDefaultWallet, listWallets, insertWallet, deleteWallet, updateWalletFlags, setTradingWallet,
  getTradingWallet, clearTradingWallet, keysGoToKeychain,
  listStakingContracts, insertStakingContract, deleteStakingContract,
  getVaultWatchlist, addVaultToken, removeVaultToken,
  getOpenAlerts, resolveAlertById, resolveAlert, clearTpState, setStrategyAdaptiveSl,
} from "./db.mjs";

try { if (PRIVATE_KEY) maybeCreateDefaultWallet(PRIVATE_KEY); } catch (e) { console.error("[dashboard] could not store the first wallet:", e.message); }

// db trading wallet is the source of truth — reconcile env/binding to it at boot
// so the dashboard signs as whatever wallet is flagged use_for_trading, even if
// .env drifted. (Vault active = no db wallet flagged, so this is skipped.)
try {
  const _tw = getTradingWallet();
  if (_tw?.key && _tw.key !== PRIVATE_KEY) PRIVATE_KEY = _tw.key;
} catch (e) {
  // The Keychain could not be read just now (locked, for one). Start anyway:
  // the key is asked for again when it is next needed.
  console.error("[dashboard] could not read the trading wallet's key at start:", e.message);
}

import { tradeVenue, triggerCloses } from "./trade-history.mjs";
import { getV3Positions, getV4Positions, getPnl, collectAndSwap, getV3PositionsForChain } from "./uniswap-api.mjs";
import { SchwabClient } from "./exchanges/schwab.mjs";
import { walletBook } from "./wallet-book.mjs";
import { fetchThorAssetSide } from "./thorchain/portfolio.mjs";

// ── x402 network config ───────────────────────────────────────────────────────

const X402_NETWORKS = {
  "eip155:8453":  { label: "Base",               viemChain: "base",        rpc: "https://mainnet.base.org" },
};

function getPaymentNetwork() {
  return process.env.X402_PAYMENT_NETWORK || "eip155:8453";
}

// ── Network-aware USDC balance ────────────────────────────────────────────────

const X402_PRICE_USD = 0.01;

// USDC contract addresses per network
const USDC_ADDRESSES = {
  "eip155:8453":  "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Base
  "eip155:1":     "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // Ethereum
  "eip155:42161": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", // Arbitrum
  "eip155:137":   "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", // Polygon
  "eip155:43114": "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", // Avalanche
  "eip155:84532": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Base Sepolia
};

async function getNetworkUsdcBalance(address) {
  const network = getPaymentNetwork();
  const networkCfg = X402_NETWORKS[network];
  const usdcAddress = USDC_ADDRESSES[network];
  if (!networkCfg || !usdcAddress) return null;
  try {
    const padded = address.toLowerCase().replace("0x", "").padStart(64, "0");
    const res = await fetch(networkCfg.rpc, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "eth_call",
        params: [{ to: usdcAddress, data: "0x70a08231" + padded }, "latest"],
      }),
    });
    const { result } = await res.json();
    return parseInt(result, 16) / 1e6; // USDC has 6 decimals
  } catch {
    return null;
  }
}

// ── Vault multi-chain balance helpers ────────────────────────────────────────

const VAULT_NATIVE_WRAP = {
  ethereum: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  base:     "0x4200000000000000000000000000000000000006",
  arbitrum: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
  bsc:      "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
};
const VAULT_NATIVE_SYMBOL = { ethereum: "ETH", base: "ETH", arbitrum: "ETH", bsc: "BNB" };
const VAULT_CHAINS = ["ethereum", "base", "arbitrum", "bsc"];
const COSMOS_CHAINS = [
  { key: "cosmos", envKey: "VAULT_COSMOS_ADDRESS", symbol: "ATOM", denom: "uatom",
    rest: "https://cosmos-rest.publicnode.com", cgId: "cosmos" },
  { key: "akash",  envKey: "VAULT_AKASH_ADDRESS",  symbol: "AKT",  denom: "uakt",
    rest: "https://akash-rest.publicnode.com",  cgId: "akash-network" },
];

function vaultRpc(chain) {
  const key = process.env.ALCHEMY_API_KEY;
  if (chain === "ethereum") return key ? `https://eth-mainnet.g.alchemy.com/v2/${key}` : "https://cloudflare-eth.com";
  if (chain === "base")     return key ? `https://base-mainnet.g.alchemy.com/v2/${key}` : "https://mainnet.base.org";
  if (chain === "arbitrum") return key ? `https://arb-mainnet.g.alchemy.com/v2/${key}` : "https://arb1.arbitrum.io/rpc";
  if (chain === "bsc")      return "https://bsc-dataseed.binance.org/";
  return null;
}

async function rpcCall(rpc, method, params) {
  const res = await fetch(rpc, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const { result } = await res.json();
  return result;
}

async function getNativeBalance(address, rpc) {
  try {
    const hex = await rpcCall(rpc, "eth_getBalance", [address, "latest"]);
    return parseInt(hex, 16) / 1e18;
  } catch { return 0; }
}

async function getErc20Balance(address, contract, rpc, decimals = 18) {
  try {
    const padded = address.toLowerCase().replace("0x", "").padStart(64, "0");
    const hex = await rpcCall(rpc, "eth_call", [{ to: contract, data: "0x70a08231" + padded }, "latest"]);
    return parseInt(hex, 16) / Math.pow(10, decimals);
  } catch { return 0; }
}

async function resolveTokenMeta(contract, rpc) {
  try {
    const symHex = await rpcCall(rpc, "eth_call", [{ to: contract, data: "0x95d89b41" }, "latest"]);
    const decHex = await rpcCall(rpc, "eth_call", [{ to: contract, data: "0x313ce567" }, "latest"]);
    const decimals = parseInt(decHex, 16) || 18;
    // ABI-decode string: 32-byte offset (ignored) | 32-byte length | UTF-8 data
    const symData = symHex?.slice(2) ?? "";
    let symbol = "?";
    if (symData.length >= 128) {
      const len = parseInt(symData.slice(64, 128), 16);
      symbol = Buffer.from(symData.slice(128, 128 + len * 2), "hex").toString("utf8").replace(/\0/g, "");
    } else if (symData.length >= 64) {
      // Some tokens return symbol as bytes32
      symbol = Buffer.from(symData.slice(0, 64), "hex").toString("utf8").replace(/\0/g, "").trim();
    }
    return { symbol: symbol || "?", decimals };
  } catch { return { symbol: "?", decimals: 18 }; }
}

async function getVaultTokenPrices(items) {
  if (!items.length) return {};
  try {
    const keys = items.map(t => `${t.chain}:${t.address.toLowerCase()}`).join(",");
    const res = await fetch(`https://coins.llama.fi/prices/current/${keys}`);
    if (!res.ok) return {};
    const data = await res.json();
    const out = {};
    for (const [k, v] of Object.entries(data.coins ?? {})) out[k] = v.price ?? 0;
    return out;
  } catch { return {}; }
}

async function fetchCosmosBalance(restUrl, address, denom) {
  try {
    const r = await fetch(`${restUrl}/cosmos/bank/v1beta1/balances/${address}`);
    const d = await r.json();
    const coin = (d.balances ?? []).find(b => b.denom === denom);
    return Number(coin?.amount ?? "0") / 1e6;
  } catch { return 0; }
}

async function fetchVaultBalances(vaultAddress) {
  const watchlist = getVaultWatchlist();
  const addr = vaultAddress.toLowerCase();

  // Build price lookup items: native wraps + watchlist tokens
  const priceItems = [];
  for (const chain of VAULT_CHAINS) priceItems.push({ chain, address: VAULT_NATIVE_WRAP[chain] });
  for (const t of watchlist) priceItems.push({ chain: t.chain, address: t.contract_address });
  const prices = await getVaultTokenPrices(priceItems);

  const chains = {};
  for (const chain of VAULT_CHAINS) {
    const rpc = vaultRpc(chain);
    const native = await getNativeBalance(addr, rpc);
    const nativePrice = prices[`${chain}:${VAULT_NATIVE_WRAP[chain].toLowerCase()}`] ?? 0;
    const tokens = [];
    for (const t of watchlist.filter(w => w.chain === chain)) {
      const bal = await getErc20Balance(addr, t.contract_address, rpc, t.decimals);
      const price = prices[`${chain}:${t.contract_address.toLowerCase()}`] ?? 0;
      tokens.push({ id: t.id, symbol: t.symbol ?? "?", balance: bal, usd: bal * price, contract: t.contract_address });
    }
    chains[chain] = { native, nativeUsd: native * nativePrice, tokens };
  }

  // Cosmos chains (ATOM, AKT)
  const cosmosWithAddr = COSMOS_CHAINS.filter(c => getEnvValue(c.envKey));
  if (cosmosWithAddr.length) {
    const cgIds = cosmosWithAddr.map(c => c.cgId).join(",");
    try {
      const cgKey = process.env.COINGECKO_API_KEY;
      const cgUrl = cgKey
        ? `https://pro-api.coingecko.com/api/v3/simple/price?ids=${cgIds}&vs_currencies=usd&x_cg_pro_api_key=${cgKey}`
        : `https://api.coingecko.com/api/v3/simple/price?ids=${cgIds}&vs_currencies=usd`;
      const priceRes = await fetch(cgUrl);
      const priceData = priceRes.ok ? await priceRes.json() : {};
      for (const c of cosmosWithAddr) {
        const addr = getEnvValue(c.envKey);
        const balance = await fetchCosmosBalance(c.rest, addr, c.denom);
        const price = priceData[c.cgId]?.usd ?? 0;
        chains[c.key] = { symbol: c.symbol, address: addr, native: balance, nativeUsd: balance * price, tokens: [] };
      }
    } catch {}
  }

  return chains;
}

// ── Hyperliquid funding (Arbitrum) ────────────────────────────────────────────

const ARB_CHAIN_ID  = 42161;
const ARB_USDC      = USDC_ADDRESSES["eip155:42161"];
const HL_BRIDGE     = "0x2Df1c51E09aECF9cacB7bc98cB1742757f163dF7"; // HL bridge2 (mainnet)
const HL_MIN_DEPOSIT_USD = 5;

function arbRpc() {
  // Public Arbitrum RPC by default — reliable for reads + broadcasts, no key
  // needed. Alchemy is NOT assumed (many apps don't enable ARB_MAINNET). Set
  // ARBITRUM_RPC_URL to override with a private endpoint.
  return getEnvValue("ARBITRUM_RPC_URL") || process.env.ARBITRUM_RPC_URL || "https://arb1.arbitrum.io/rpc";
}

// USDC balance on Arbitrum (where the trading wallet must hold funds to deposit).
async function getArbUsdcBalance(address) {
  try {
    const padded = address.toLowerCase().replace("0x", "").padStart(64, "0");
    const res = await fetch(arbRpc(), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call",
        params: [{ to: ARB_USDC, data: "0x70a08231" + padded }, "latest"] }),
    });
    const { result } = await res.json();
    return parseInt(result, 16) / 1e6;
  } catch { return null; }
}

// ── CSS ───────────────────────────────────────────────────────────────────────

const CSS = `
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; background: #09090b; color: #e4e4e7; min-height: 100vh; }
a { color: #A8F1F7; text-decoration: none; }
a:hover { color: #a8f1f7; }
header { background: #09090b; border-bottom: 1px solid rgba(255,255,255,0.07); padding: 0.9rem 2rem; display: flex; align-items: center; gap: 1.5rem; position: sticky; top: 0; z-index: 10; }
.logo { display: flex; align-items: center; gap: 0.6rem; font-size: 1rem; font-weight: 700; color: #fafafa; letter-spacing: -0.03em; }
.logo img { width: 24px; height: 24px; border-radius: 4px; }
.nav-links { display: flex; align-items: center; gap: 0.25rem; margin-left: auto; }
.nav-link { font-size: 0.8rem; color: rgba(255,255,255,0.5); padding: 0.3rem 0.75rem; border-radius: 6px; border: 1px solid transparent; transition: all 0.15s; cursor: pointer; background: none; }
.nav-link:hover, .nav-link.active { color: #A8F1F7; border-color: rgba(168,241,247,0.2); background: rgba(168,241,247,0.05); }
.nav-menu { position: relative; margin-left: 0.4rem; }
.nav-gear { display: flex; align-items: center; justify-content: center; padding: 0.35rem 0.5rem; line-height: 0; }
.nav-gear.open { color: #A8F1F7; border-color: rgba(168,241,247,0.2); background: rgba(168,241,247,0.05); }
.nav-drop { position: absolute; right: 0; top: calc(100% + 0.45rem); min-width: 11.5rem; background: #161618; border: 1px solid rgba(255,255,255,0.12); border-radius: 10px; padding: 0.35rem; box-shadow: 0 12px 32px rgba(0,0,0,0.55); z-index: 200; }
.nav-drop[hidden] { display: none; }
.nav-drop a { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.45rem 0.7rem; border-radius: 6px; font-size: 0.8rem; color: rgba(255,255,255,0.75); text-decoration: none; white-space: nowrap; }
.nav-drop a:hover, .nav-drop a:focus-visible { background: rgba(255,255,255,0.07); color: #fff; outline: none; }
.nav-drop a.active { color: #A8F1F7; background: rgba(168,241,247,0.07); }
.nav-drop .ext { color: rgba(255,255,255,0.35); font-size: 0.72rem; }
.nav-drop-sep { height: 1px; background: rgba(255,255,255,0.08); margin: 0.3rem 0.3rem; }
.container { max-width: 1200px; margin: 0 auto; padding: 2rem; }
.section-label { font-size: 0.7rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.1em; color: rgba(255,255,255,0.5); margin-bottom: 0.85rem; }
details.accordion { margin-bottom: 1.5rem; }
details.accordion > summary { list-style: none; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; font-size: 0.7rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.1em; color: rgba(255,255,255,0.5); margin-bottom: 0; padding: 0.4rem 0.75rem; border-radius: 6px; background: rgba(255,255,255,0.06); user-select: none; }
details.accordion > summary::-webkit-details-marker { display: none; }
details.accordion > summary::before { content: "▶"; font-size: 0.55rem; transition: transform 0.15s; display: inline-block; }
details.accordion[open] > summary::before { transform: rotate(90deg); }
details.accordion > summary:hover { color: rgba(255,255,255,0.75); }
details.accordion[open] > summary { margin-bottom: 0.85rem; }
.card { background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.12); border-radius: 12px; padding: 1.5rem; margin-bottom: 1.5rem; }
.card h2 { font-size: 1rem; font-weight: 600; color: #fafafa; letter-spacing: -0.02em; margin-bottom: 1.25rem; }
/* Tables, everywhere: rows separated by one faint line, no boxes around cells,
   no filled header. Figures line up (tabular numerals); add class "num" to a
   cell or header to set it to the right. */
table { width: 100%; border-collapse: collapse; font-size: 0.8rem; font-variant-numeric: tabular-nums; }
th { background: transparent; color: rgba(255,255,255,0.42); text-align: left; padding: 0.45rem 0.85rem 0.55rem; border: 0; border-bottom: 1px solid rgba(255,255,255,0.12); font-weight: 600; font-size: 0.66rem; text-transform: uppercase; letter-spacing: 0.07em; white-space: nowrap; }
td { padding: 0.62rem 0.85rem; border: 0; border-bottom: 1px solid rgba(255,255,255,0.055); color: rgba(255,255,255,0.85); vertical-align: middle; }
tbody tr:last-child td { border-bottom: 0; }
tr:hover td { background: rgba(255,255,255,0.03); }
th:first-child, td:first-child { padding-left: 0.25rem; }
th:last-child, td:last-child { padding-right: 0.25rem; }
/* The Premium Fade table fills its card edge to edge, so its outer cells bring their own space */
#fadeTableWrap th:first-child, #fadeTableWrap td:first-child { padding-left: 1.25rem; }
#fadeTableWrap th:last-child, #fadeTableWrap td:last-child { padding-right: 1.25rem; }
th.num, td.num { text-align: right; }
td.dim { color: rgba(255,255,255,0.5); }

strong { color: #fafafa; }
.stat-row { display: flex; gap: 0.85rem; flex-wrap: wrap; margin-bottom: 1.5rem; }
.stat { background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.12); border-radius: 10px; padding: 0.85rem 1.25rem; min-width: 130px; }
/* Portfolio's top row: every card on one line, equal widths; wraps again on a narrow window */
.stat-line { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); }
.stat-line .stat { min-width: 0; padding: 0.85rem 1rem; }
.stat-line .stat .value { white-space: nowrap; font-size: clamp(0.85rem, 1.45vw, 1.15rem); }
.stat-line .stat .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stat-line .stat .sub { font-size: 0.66rem; color: rgba(255,255,255,0.35); margin-top: 0.2rem; line-height: 1.35; }
@media (max-width: 900px) { .stat-line { display: flex; } .stat-line .stat { min-width: 130px; } }
.stat .label { font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(255,255,255,0.45); margin-bottom: 0.35rem; }
.stat .value { font-size: 1.15rem; font-weight: 700; color: #fafafa; letter-spacing: -0.02em; }
.green { color: #4ade80; } .red { color: #f87171; } .cyan { color: #A8F1F7; }
.stat .value.green { color: #4ade80; } .stat .value.red { color: #f87171; }
.badge-long { background: rgba(74,222,128,0.1); color: #4ade80; border: 1px solid rgba(74,222,128,0.25); padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.7rem; font-weight: 600; }
.badge-short { background: rgba(248,113,113,0.1); color: #f87171; border: 1px solid rgba(248,113,113,0.25); padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.7rem; font-weight: 600; }
.badge-flat { background: rgba(255,255,255,0.05); color: rgba(255,255,255,0.4); border: 1px solid rgba(255,255,255,0.1); padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.7rem; font-weight: 600; }
.badge-active { background: rgba(74,222,128,0.1); color: #4ade80; border: 1px solid rgba(74,222,128,0.25); padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.7rem; font-weight: 600; }
.badge-inactive { background: rgba(255,255,255,0.03); color: rgba(255,255,255,0.3); border: 1px solid rgba(255,255,255,0.08); padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.7rem; }
.btn { font-size: 0.7rem; padding: 0.25rem 0.65rem; border-radius: 6px; cursor: pointer; background: transparent; transition: all 0.15s; }
.btn-icon { padding: 0.33rem; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; }
.btn-green { border: 1px solid rgba(74,222,128,0.4); color: #4ade80; }
.btn-green:hover { background: rgba(74,222,128,0.1); }
.btn-red { border: 1px solid rgba(248,113,113,0.4); color: #f87171; }
.btn-red:hover { background: rgba(248,113,113,0.1); }
.btn-cyan { border: 1px solid rgba(168,241,247,0.3); color: #A8F1F7; }
.btn-cyan:hover { background: rgba(168,241,247,0.08); }
.hint { font-size: 0.78rem; color: rgba(255,255,255,0.4); margin-top: 1.5rem; }
.modal-overlay { display:none; position:fixed; inset:0; background:rgba(0,0,0,0.7); z-index:100; align-items:center; justify-content:center; }
.modal-overlay.open { display:flex; }
.modal { background:#111113; border:1px solid rgba(255,255,255,0.12); border-radius:14px; padding:1.75rem; max-width:420px; width:90%; }
.modal-title { font-size:1rem; font-weight:700; color:#fafafa; letter-spacing:-0.02em; margin-bottom:0.5rem; }
.modal-body { font-size:0.82rem; color:rgba(255,255,255,0.6); line-height:1.6; }
.modal-body strong { color:#fafafa; }
.modal-body .flow { margin:1rem 0; padding:1rem; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); border-radius:8px; display:flex; flex-direction:column; gap:0.4rem; }
.modal-body .flow-step { display:flex; align-items:flex-start; gap:0.5rem; font-size:0.78rem; }
.modal-body .flow-step .num { color:#A8F1F7; font-weight:700; min-width:1rem; }
.modal-schedule { margin-top:0.75rem; padding:0.6rem 0.85rem; background:rgba(168,241,247,0.05); border:1px solid rgba(168,241,247,0.15); border-radius:6px; font-size:0.75rem; color:#A8F1F7; }
.modal-actions { display:flex; gap:0.65rem; margin-top:1.25rem; justify-content:flex-end; }
.modal-cancel { background:transparent; border:1px solid rgba(255,255,255,0.12); color:rgba(255,255,255,0.5); border-radius:7px; padding:0.45rem 1rem; font-size:0.82rem; cursor:pointer; }
.modal-cancel:hover { background:rgba(255,255,255,0.05); }
.modal-confirm-green { background:rgba(74,222,128,0.12); border:1px solid rgba(74,222,128,0.35); color:#4ade80; border-radius:7px; padding:0.45rem 1rem; font-size:0.82rem; font-weight:600; cursor:pointer; }
.modal-confirm-green:hover { background:rgba(74,222,128,0.2); }
.modal-confirm-red { background:rgba(248,113,113,0.12); border:1px solid rgba(248,113,113,0.35); color:#f87171; border-radius:7px; padding:0.45rem 1rem; font-size:0.82rem; font-weight:600; cursor:pointer; }
.modal-confirm-red:hover { background:rgba(248,113,113,0.2); }
.modal-confirm-amber { background:rgba(217,251,253,0.12); border:1px solid rgba(217,251,253,0.35); color:#d9fbfd; border-radius:7px; padding:0.45rem 1rem; font-size:0.82rem; font-weight:600; cursor:pointer; }
.modal-confirm-amber:hover { background:rgba(217,251,253,0.2); }
.modal-cancel:disabled, .modal-confirm-green:disabled, .modal-confirm-red:disabled, .modal-confirm-amber:disabled { opacity:0.5; cursor:default; }
/* The same modal for a dialog with free-form content (a heading, text, a form, a QR code): wider, and it scrolls. Every dialog in the app is .modal; see CLAUDE.md "Dialogs". */
.modal.modal-flow { max-width:560px; max-height:90vh; overflow:auto; font-size:0.82rem; color:rgba(255,255,255,0.6); line-height:1.6; text-align:left; }
.modal.modal-flow h3 { font-size:1rem; font-weight:700; color:#fafafa; letter-spacing:-0.02em; margin:0 0 0.5rem; }
.modal.modal-flow strong { color:#fafafa; }
.network-card { display:flex; align-items:center; justify-content:space-between; padding:0.65rem 0.9rem; border:1px solid rgba(255,255,255,0.08); border-radius:8px; cursor:pointer; font-size:0.82rem; color:rgba(255,255,255,0.6); transition:border-color 0.15s,background 0.15s; }
.network-card:hover { border-color:rgba(255,255,255,0.18); background:rgba(255,255,255,0.03); }
.network-card.selected { border-color:rgba(168,241,247,0.5); background:rgba(168,241,247,0.06); color:#fafafa; }
.network-card.selected::after { content:"✓"; color:#A8F1F7; font-weight:700; font-size:0.85rem; }
.info-btn { background:none; border:none; color:#A8F1F7; cursor:pointer; padding:0 0.35rem; vertical-align:middle; transition:opacity 0.15s; line-height:1; }
.info-btn:hover { opacity:0.7; }
.info-btn svg { display:inline-block; vertical-align:middle; }
.info-popover { display:none; position:fixed; z-index:90; background:#111113; border:1px solid rgba(255,255,255,0.12); border-radius:10px; padding:1rem 1.1rem; max-width:320px; font-size:0.78rem; color:rgba(255,255,255,0.65); line-height:1.6; box-shadow:0 8px 32px rgba(0,0,0,0.5); }
.info-popover.open { display:block; }
.info-popover strong { color:#fafafa; }
.info-popover .sched { color:#A8F1F7; font-size:0.72rem; margin-top:0.5rem; }
.pos-long { background: rgba(74,222,128,0.1); color: #4ade80; border: 1px solid rgba(74,222,128,0.25); padding: 0.2rem 0.6rem; border-radius: 999px; font-size: 0.75rem; font-weight: 700; }
.pos-short { background: rgba(248,113,113,0.1); color: #f87171; border: 1px solid rgba(248,113,113,0.25); padding: 0.2rem 0.6rem; border-radius: 999px; font-size: 0.75rem; font-weight: 700; }
input, select { background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); border-radius: 6px; color: #e4e4e7; padding: 0.4rem 0.6rem; font-size: 0.8rem; outline: none; }
input:focus, select:focus { border-color: rgba(168,241,247,0.4); }
.acc-item { border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; margin-bottom: 0.75rem; overflow: hidden; }
.acc-header { padding: 0.9rem 1.1rem; cursor: pointer; display: flex; align-items: center; gap: 0.75rem; background: rgba(255,255,255,0.03); user-select: none; }
.acc-header:hover { background: rgba(255,255,255,0.06); }
.acc-item.open { border-color: rgba(168,241,247,0.2); }
.acc-item.open .acc-header { background: rgba(168,241,247,0.04); }
.acc-chevron { color: rgba(255,255,255,0.3); transition: transform 0.2s; flex-shrink: 0; }
.acc-item.open .acc-chevron { transform: rotate(180deg); }
.acc-body { border-top: 1px solid rgba(255,255,255,0.08); display: none; }
.acc-item.open .acc-body { display: block; }
.notif-feed { display: flex; flex-direction: column; gap: 0.5rem; }
.notif { display: flex; align-items: center; gap: 0.85rem; padding: 0.75rem 1rem; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; }
.notif-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.notif-dot.long  { background: #4ade80; box-shadow: 0 0 6px rgba(74,222,128,0.5); }
.notif-dot.flat  { background: rgba(255,255,255,0.25); }
.notif-dot.short { background: #f87171; box-shadow: 0 0 6px rgba(248,113,113,0.5); }
.notif-body { flex: 1; min-width: 0; }
.notif-top { display: flex; align-items: baseline; gap: 0.5rem; }
.notif-name { font-size: 0.82rem; font-weight: 600; color: #fafafa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.notif-sig { font-size: 0.72rem; font-weight: 700; letter-spacing: 0.05em; padding: 0.1rem 0.45rem; border-radius: 4px; }
.notif-sig.long  { background: rgba(74,222,128,0.12); color: #4ade80; border: 1px solid rgba(74,222,128,0.25); }
.notif-sig.flat  { background: rgba(255,255,255,0.06); color: rgba(255,255,255,0.4); border: 1px solid rgba(255,255,255,0.1); }
.notif-sig.short { background: rgba(248,113,113,0.12); color: #f87171; border: 1px solid rgba(248,113,113,0.25); }
.notif-meta { font-size: 0.72rem; color: rgba(255,255,255,0.35); margin-top: 0.2rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.notif-price { font-size: 0.82rem; color: rgba(255,255,255,0.5); flex-shrink: 0; text-align: right; }
.notif-time { font-size: 0.68rem; color: rgba(255,255,255,0.25); }
#toast { position:fixed; bottom:1.5rem; left:50%; transform:translateX(-50%) translateY(2rem); background:#111113; border:1px solid rgba(255,255,255,0.12); border-radius:10px; padding:0.7rem 1.25rem; font-size:0.82rem; color:#fafafa; z-index:200; box-shadow:0 8px 32px rgba(0,0,0,0.5); opacity:0; transition:opacity 0.2s, transform 0.2s; pointer-events:none; white-space:nowrap; }
#toast.show { opacity:1; transform:translateX(-50%) translateY(0); }
#toast.toast-ok { border-color:rgba(74,222,128,0.35); color:#4ade80; }
#toast.toast-err { border-color:rgba(248,113,113,0.35); color:#f87171; }
`;

// Role badges, shared by Settings and the Wallets tab (wallets-page.mjs has its own copy for the page it renders).
const ROLE_BADGE = { watch: ["Watch", "rgba(255,255,255,0.45)"], manual: ["Manual", "#d9fbfd"], automated: ["Automated", "#4ade80"] };

/**
 * The wallets a Uniswap strategy can be given, as <option>s. Only wallets whose key the app holds and that
 * sign alone (not a vault, not a Hyperliquid trading-only key). One that is not set to Automated is listed
 * and says so: saving a strategy to it is refused with the reason, which tells the owner what to change.
 * The first choice is the trading wallet, which is what a strategy uses when none is named.
 */
function uniswapWalletOptions() {
  let rows = [];
  // Key wallets, and Fast Vaults (which can sign unattended once the owner allows it). Never a Secure Vault: it needs the phone.
  try { rows = walletBook().filter(e => e.source === "wallets" && e.can_sign && !e.key_missing && (e.kind === "eoa" || e.kind === "fast_vault")); } catch { /* the first choice still works */ }
  const short = a => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
  return `<option value="">The trading wallet</option>` + rows.map(e =>
    `<option value="${escHtml(e.id)}">${escHtml(e.name)} ${short(e.address)}${e.kind === "fast_vault" ? " (Fast Vault)" : ""}${e.is_trading ? " (the trading wallet)" : ""}${e.role === "automated" ? "" : e.kind === "fast_vault" ? " — unattended signing not allowed yet" : " — not set to Automated"}</option>`).join("");
}

function escHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

// Open alerts (position without a stop, failed run, …) shown on every page.
function alertBanner() {
  let alerts = [];
  try { alerts = getOpenAlerts(); } catch {}
  if (!alerts.length) return "";
  const analystOn = process.env.CLAUDE_ANALYST === "true";
  const rows = alerts.map(a => {
    const critical = a.level === "critical";
    const color = critical ? "#f87171" : "#d9fbfd";
    const note = a.analysis
      ? `<div style="margin-top:0.5rem;padding:0.55rem 0.7rem;border-left:2px solid #A8F1F7;background:rgba(168,241,247,0.05);border-radius:0 6px 6px 0;font-size:0.8rem;line-height:1.5;color:rgba(255,255,255,0.8);white-space:pre-wrap"><span style="font-size:0.68rem;letter-spacing:0.04em;text-transform:uppercase;color:#A8F1F7">Claude's read</span>\n${escHtml(a.analysis)}</div>`
      : "";
    const explainBtn = analystOn && !a.analysis
      ? `<button onclick="explainAlert(this, ${Number(a.id)})" style="font-size:0.72rem;padding:0.2rem 0.6rem;border-radius:6px;border:1px solid rgba(168,241,247,0.35);background:none;color:#A8F1F7;cursor:pointer;white-space:nowrap">Explain</button>`
      : "";
    return `<div style="display:flex;gap:0.75rem;align-items:flex-start;padding:0.6rem 0.9rem;border:1px solid ${color}55;background:${color}14;border-radius:8px;margin-bottom:0.4rem">
      <span style="color:${color};font-weight:600;white-space:nowrap">${critical ? "Action needed" : "Notice"}</span>
      <span style="flex:1;font-size:0.85rem;color:rgba(255,255,255,0.85)">${escHtml(a.message)}<br><span style="font-size:0.72rem;color:rgba(255,255,255,0.4)">${escHtml(a.created_at)} UTC</span>${note}</span>
      ${explainBtn}
      <button onclick="fetch('/api/alerts/dismiss',{method:'POST',body:JSON.stringify({id:${Number(a.id)}})}).then(()=>location.reload())" style="font-size:0.72rem;padding:0.2rem 0.6rem;border-radius:6px;border:1px solid rgba(255,255,255,0.15);background:none;color:rgba(255,255,255,0.6);cursor:pointer">Dismiss</button>
    </div>`;
  }).join("");
  const script = analystOn ? `<script>
    async function explainAlert(btn, id) {
      btn.disabled = true; btn.textContent = 'Asking Claude…';
      try {
        const r = await fetch('/api/alerts/explain', { method: 'POST', body: JSON.stringify({ id }) });
        const d = await r.json();
        if (d.ok) { location.reload(); return; }
        btn.textContent = 'Failed'; btn.title = d.error || '';
        alertExplainError(btn, d.error);
      } catch (e) { btn.textContent = 'Failed'; btn.title = e.message; }
    }
    function alertExplainError(btn, msg) {
      const el = document.createElement('div');
      el.style.cssText = 'font-size:0.72rem;color:#f87171;margin-top:0.3rem';
      el.textContent = msg || 'Could not get an explanation';
      btn.parentElement.querySelector('span[style*="flex:1"]').appendChild(el);
    }
  </script>` : "";
  return `<div class="container" style="padding-bottom:0;margin-bottom:-0.5rem">${rows}</div>${script}`;
}

function shell(title, body, active = "") {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — AgentSignal Trader</title>
  <link rel="icon" href="${getSignalUrl()}/icon.png" type="image/png" />
  <style>${CSS}</style>
</head>
<body>
  <header>
    <div class="logo">
      <img src="/public/logo.png" alt="AgentSignal" style="width:28px;height:28px;border-radius:6px" />
      AgentSignal Trader
    </div>
    <div class="nav-links">
      <a class="nav-link ${active === "portfolio" ? "active" : ""}" href="/portfolio">Dashboard</a>
      <a class="nav-link ${active === "strategies" ? "active" : ""}" href="/strategies">Strategies</a>
      ${process.env.AGENT_API_KEY ? `<a class="nav-link ${active === "premium-fade" ? "active" : ""}" href="/premium-fade">Premium Fade</a>` : ""}
      <a class="nav-link ${active === "uniswap" ? "active" : ""}" href="/uniswap">Yield</a>
      <a class="nav-link ${active === "swap" ? "active" : ""}" href="/swap">Swap</a>
      <span id="traderStatus" style="font-size:0.75rem;padding:0.25rem 0.75rem;border-radius:999px;border:1px solid rgba(255,255,255,0.1);color:rgba(255,255,255,0.4);margin-left:0.5rem">checking…</span>
      <button id="traderStartBtn" onclick="startTrader()" style="display:none;font-size:0.75rem;padding:0.25rem 0.75rem;border-radius:6px;border:1px solid rgba(168,241,247,0.3);background:rgba(168,241,247,0.08);color:#A8F1F7;cursor:pointer">▶ Start Trader</button>
      <div class="nav-menu">
        <button type="button" id="navGear" class="nav-link nav-gear ${["settings", "history", "signals", "cash"].includes(active) ? "active" : ""}" aria-haspopup="true" aria-expanded="false" aria-label="More" title="Settings and more">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </button>
        <div class="nav-drop" id="navDrop" role="menu" hidden>
          <a role="menuitem" class="${active === "settings" ? "active" : ""}" href="/settings">Settings</a>
          <a role="menuitem" class="${active === "history" ? "active" : ""}" href="/history">History</a>
          <a role="menuitem" class="${active === "signals" ? "active" : ""}" href="/signals">Signals</a>
          <a role="menuitem" class="${active === "cash" ? "active" : ""}" href="/cash" title="What it would take to move everything to cash">To cash</a>
          <div class="nav-drop-sep"></div>
          <a role="menuitem" href="${getSignalUrl()}/navigator" target="_blank" rel="noopener">Navigator <span class="ext">↗</span></a>
          <a role="menuitem" href="${getSignalUrl()}/scalper" target="_blank" rel="noopener">Scalper <span class="ext">↗</span></a>
        </div>
      </div>
    </div>
  </header>
  <script>
  // The gear menu: opens on click, closes on a click elsewhere, on Escape, and when an item is chosen.
  (function () {
    const gear = document.getElementById('navGear'), drop = document.getElementById('navDrop');
    if (!gear || !drop) return;
    const set = open => { drop.hidden = !open; gear.setAttribute('aria-expanded', open ? 'true' : 'false'); gear.classList.toggle('open', open); };
    gear.addEventListener('click', e => { e.stopPropagation(); set(drop.hidden); if (!drop.hidden) { const first = drop.querySelector('a'); if (first) first.focus(); } });
    document.addEventListener('click', e => { if (!drop.hidden && !drop.contains(e.target)) set(false); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !drop.hidden) { set(false); gear.focus(); } });
    drop.addEventListener('click', e => { if (e.target.closest('a')) set(false); });
  })();
  </script>
  <script>
  async function checkTraderStatus() {
    try {
      const r = await fetch('/api/pm2-status');
      const d = await r.json();
      const pill = document.getElementById('traderStatus');
      const btn = document.getElementById('traderStartBtn');
      if (d.running) {
        pill.textContent = '● Running';
        pill.style.color = '#4ade80';
        pill.style.borderColor = 'rgba(74,222,128,0.3)';
        btn.style.display = 'none';
      } else if (d.scheduled) {
        pill.textContent = '● Scheduled';
        pill.style.color = '#A8F1F7';
        pill.style.borderColor = 'rgba(168,241,247,0.3)';
        btn.style.display = 'none';
      } else {
        pill.textContent = '○ Not started';
        pill.style.color = 'rgba(255,255,255,0.4)';
        pill.style.borderColor = 'rgba(255,255,255,0.1)';
        btn.style.display = 'inline-block';
      }
    } catch { }
  }
  async function startTrader() {
    const btn = document.getElementById('traderStartBtn');
    btn.textContent = 'Starting…';
    btn.disabled = true;
    try {
      const r = await fetch('/api/pm2-start', { method: 'POST' });
      const d = await r.json();
      if (d.ok) {
        btn.textContent = '✓ Started';
        btn.style.color = '#4ade80';
        setTimeout(() => { btn.textContent = '▶ Start Trader'; btn.style.color = '#A8F1F7'; checkTraderStatus(); }, 3000);
      } else {
        btn.textContent = '✗ Failed';
        setTimeout(() => { btn.textContent = '▶ Start Trader'; }, 3000);
      }
    } catch {
      btn.textContent = '✗ Error';
      setTimeout(() => { btn.textContent = '▶ Start Trader'; }, 3000);
    }
    finally { btn.disabled = false; }
  }
  checkTraderStatus();
  setInterval(checkTraderStatus, 30000);
  </script>
  ${alertBanner()}
  <div class="container">${body}</div>

  <!-- Activate/Deactivate modal -->
  <div class="modal-overlay" id="toggleModal">
    <div class="modal">
      <div class="modal-title" id="modalTitle"></div>
      <div class="modal-body" id="modalBody"></div>
      <div class="modal-actions">
        <button class="modal-cancel" onclick="closeModal()">Cancel</button>
        <button id="modalConfirm" class="modal-confirm-green">Confirm</button>
      </div>
    </div>
  </div>

  <!-- Run strategy modal -->
  <div class="modal-overlay" id="runModal">
    <div class="modal">
      <div class="modal-title" id="runModalTitle"></div>
      <div class="modal-body" id="runModalBody"></div>
      <div class="modal-actions">
        <button class="modal-cancel" onclick="document.getElementById('runModal').classList.remove('open')">Cancel</button>
        <button id="runModalConfirm" class="modal-confirm-green">▶ Run Now</button>
      </div>
    </div>
  </div>

  <!-- Open position modal -->
  <div class="modal-overlay" id="openModal">
    <div class="modal">
      <div class="modal-title" id="openModalTitle"></div>
      <div class="modal-body" id="openModalBody"></div>
      <div class="modal-actions">
        <button class="modal-cancel" onclick="document.getElementById('openModal').classList.remove('open')">Cancel</button>
        <button id="openModalConfirm" class="modal-confirm-green">Place Order</button>
      </div>
    </div>
  </div>

  <!-- Delete strategy modal -->
  <div class="modal-overlay" id="deleteModal">
    <div class="modal">
      <div class="modal-title" id="deleteModalTitle">Remove Strategy</div>
      <div class="modal-body" id="deleteModalBody"></div>
      <div class="modal-actions">
        <button class="modal-cancel" onclick="document.getElementById('deleteModal').classList.remove('open')">Cancel</button>
        <button id="deleteModalConfirm" class="modal-confirm-red">Remove</button>
      </div>
    </div>
  </div>

  <!-- Edit strategy modal -->
  <div class="modal-overlay" id="editModal">
    <div class="modal" style="max-width:500px;max-height:90vh;overflow-y:auto">
      <div class="modal-title" id="editModalTitle">Edit Strategy</div>
      <div class="modal-body" style="display:flex;flex-direction:column;gap:0.75rem;margin-top:1rem">
        <input type="hidden" id="em_id" />
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.65rem">
          <div style="grid-column:1/-1">
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Name</label>
            <input id="em_name" style="width:100%" />
          </div>
          <div style="grid-column:1/-1">
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Symbol</label>
            <input id="em_symbol" style="width:100%" />
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Margin (USD)</label>
            <input id="em_position_size_usd" type="number" placeholder="default" style="width:100%" />
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Leverage</label>
            <select id="em_leverage" style="width:100%">
              <option value="1">1x</option><option value="2">2x</option><option value="3">3x</option>
              <option value="5">5x</option><option value="10">10x</option><option value="20">20x</option><option value="50">50x</option>
            </select>
            <div id="em_leverage_note" style="font-size:0.67rem;color:#d9fbfd;margin-top:0.2rem"></div>
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Exchange</label>
            <select id="em_exchange" style="width:100%">
              <option value="hyperliquid">Hyperliquid</option>
              <option value="kraken">Kraken</option>
              <option value="alpaca">Alpaca</option>
              <option value="coinbase">Coinbase</option>
              <option value="cryptocom">Crypto.com (spot)</option>
              <option value="uniswap">Uniswap on Base (spot)</option>
              <option value="schwab">Schwab</option>
            </select>
          </div>
          <div id="em_token_wrap" style="display:none;grid-column:1/-1">
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Token contract on Base</label>
            <input id="em_token_address" type="text" placeholder="0x… (leave empty for ETH or BTC)" style="width:100%" />
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin:0.6rem 0 0.25rem">Wallet that buys and sells</label>
            <select id="em_wallet_id" style="width:100%">${uniswapWalletOptions()}</select>
            <div style="font-size:0.67rem;color:rgba(255,255,255,0.4);margin-top:0.25rem">LONG buys the token with USDC from the wallet chosen here; FLAT sells what this strategy bought. SHORT is treated as FLAT. No leverage, no resting stop order. The wallet chosen below must be set to Automated in Settings → Wallets and hold USDC and a little ETH on Base. Empty: ETH is bought as WETH, BTC as cbBTC.</div>
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Check Every</label>
            <select id="em_interval_minutes" style="width:100%">
              <option value="5">5 min</option><option value="15">15 min</option><option value="30">30 min</option>
              <option value="60">1 hour</option><option value="120">2 hours</option><option value="240">4 hours</option><option value="1440">Daily</option>
            </select>
            <div id="em_candle_hint" style="font-size:0.67rem;color:rgba(255,255,255,0.3);margin-top:0.25rem;display:none"></div>
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Take Profit %</label>
            <input id="em_tp_pct" type="number" step="0.5" placeholder="optional" style="width:100%" />
            <div style="font-size:0.67rem;color:rgba(255,255,255,0.25);margin-top:0.2rem">Asset price move, not P&L. 5% @ 5x = 25% profit.</div>
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Trail Stop %</label>
            <input id="em_trail_pct" type="number" step="0.1" placeholder="optional" style="width:100%" />
            <div style="font-size:0.67rem;color:rgba(255,255,255,0.25);margin-top:0.2rem">% drop from peak before closing.</div>
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Stop Loss %</label>
            <input id="em_sl_pct" type="number" step="0.5" placeholder="optional" style="width:100%" />
            <div style="font-size:0.67rem;color:rgba(255,255,255,0.25);margin-top:0.2rem">% drop from entry before closing.</div>
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Max Size (USD)</label>
            <input id="em_max_size_usd" type="number" placeholder="optional" style="width:100%" />
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Cooldown (min)</label>
            <input id="em_cooldown_minutes" type="number" placeholder="optional" style="width:100%" />
          </div>
        </div>
      </div>
      <div class="modal-actions">
        <button class="modal-cancel" onclick="document.getElementById('editModal').classList.remove('open')">Cancel</button>
        <button id="editModalSave" class="modal-confirm-green">Save</button>
      </div>
    </div>
  </div>

  <!-- Network picker modal -->
  <div class="modal-overlay" id="networkModal" onclick="if(event.target===this)document.getElementById('networkModal').classList.remove('open')">
    <div class="modal" style="max-width:380px">
      <div class="modal-title">Payment Network</div>
      <div class="modal-body">
        Select the chain your wallet holds USDC on.
        <div style="display:flex;flex-direction:column;gap:0.5rem;margin-top:1rem">
          ${Object.entries(X402_NETWORKS).map(([id, n]) =>
            `<div class="network-card" data-network-id="${id}" onclick="selectNetwork('${id}')">${n.label}</div>`
          ).join("")}
        </div>
      </div>
      <div class="modal-actions">
        <button class="modal-cancel" onclick="document.getElementById('networkModal').classList.remove('open')">Cancel</button>
        <button class="modal-confirm-green" onclick="confirmNetwork()">Confirm</button>
      </div>
    </div>
  </div>

  <!-- Hyperliquid funding confirm modal -->
  <div class="modal-overlay" id="fundModal" onclick="if(event.target===this)document.getElementById('fundModal').classList.remove('open')">
    <div class="modal" style="max-width:420px">
      <div class="modal-title" id="fundModalTitle">Confirm</div>
      <div class="modal-body" id="fundModalBody"></div>
      <div class="modal-actions">
        <button class="modal-cancel" onclick="document.getElementById('fundModal').classList.remove('open')">Cancel</button>
        <button id="fundModalConfirm" class="modal-confirm-green">Confirm</button>
      </div>
    </div>
  </div>

  <!-- Strategy info popover -->
  <div class="info-popover" id="infoPopover"></div>

  <!-- Toast -->
  <div id="toast"></div>

  <script>
    const SCHEDULES = ${JSON.stringify(SCHEDULES)};
    let _toastTimer;
    function showToast(msg, type) {
      const t = document.getElementById('toast');
      t.textContent = msg;
      t.className = 'show ' + (type === 'ok' ? 'toast-ok' : 'toast-err');
      clearTimeout(_toastTimer);
      _toastTimer = setTimeout(() => { t.className = ''; }, 3000);
    }
    const CRYPTO_TICKERS = new Set(["BTC","ETH","SOL","BNB","XRP","ADA","AVAX","DOT","MATIC","POL","LINK","UNI","ATOM","LTC","DOGE","SHIB","TRX","TON","SUI","APT","OP","ARB","INJ","SEI","TIA","JUP","WIF","BONK","PEPE","NEAR","FIL","ICP","HBAR","VET","ALGO","XLM","XMR","ETC","BCH","AAVE","CRV","MKR","SNX","LDO","RETH","STETH","WBTC","VVV","VULT","ZEC"]);
    function isCrypto(symbol) { return CRYPTO_TICKERS.has(symbol.toUpperCase().replace(/-USD$/, "").replace(/\\/USD$/, "")); }

    function closeModal() {
      document.getElementById('toggleModal').classList.remove('open');
    }

    // Network picker
    const NETWORK_LABELS = ${JSON.stringify(Object.fromEntries(Object.entries(X402_NETWORKS).map(([id, n]) => [id, n.label])))};
    let _pendingNetwork = document.getElementById('x402NetworkInput')?.value || 'eip155:8453';
    function selectNetwork(id) {
      _pendingNetwork = id;
      document.querySelectorAll('.network-card').forEach(c => c.classList.toggle('selected', c.dataset.networkId === id));
    }
    function confirmNetwork() {
      document.getElementById('x402NetworkInput').value = _pendingNetwork;
      document.getElementById('x402NetworkDisplay').textContent = NETWORK_LABELS[_pendingNetwork] || _pendingNetwork;
      document.getElementById('networkModal').classList.remove('open');
    }
    // Mark current selection when modal opens
    document.getElementById('networkModal').addEventListener('click', function() {
      const current = document.getElementById('x402NetworkInput')?.value;
      if (current) document.querySelectorAll('.network-card').forEach(c => c.classList.toggle('selected', c.dataset.networkId === current));
    }, true);
    document.getElementById('toggleModal').addEventListener('click', function(e) {
      if (e.target === this) closeModal();
    });

    let _pendingToggle = null;

    function subPrice(intervalMinutes, period) {
      const days = { day: 1, week: 7, month: 30, year: 365 }[period];
      const calls = Math.round((60 / intervalMinutes) * 24 * days);
      return (Math.round(calls * 0.01 * 100) / 100).toFixed(2);
    }

    function showToggleModal(btn, id, active, symbol, intervalMinutes) {
      const iv = intervalMinutes || 60;
      const sched = isCrypto(symbol) ? SCHEDULES.crypto : SCHEDULES.stocks;
      const title = active ? 'Activate Strategy' : 'Deactivate Strategy';
      const confirmClass = active ? 'modal-confirm-green' : 'modal-confirm-red';
      const confirmLabel = active ? 'Activate' : 'Deactivate';
      document.getElementById('modalTitle').textContent = title;
      document.getElementById('modalBody').innerHTML = active ? \`
        <p>The trader will automatically execute trades on Hyperliquid when the signal flips.</p>
        <div class="flow">
          <div class="flow-step"><span class="num">1</span><span>No order is placed now — activation just enables auto-trading.</span></div>
          <div class="flow-step"><span class="num">2</span><span>At the scheduled time, the trader fetches the latest signal.</span></div>
          <div class="flow-step"><span class="num">3</span><span>If the signal has flipped (e.g. FLAT → LONG), it places a market order.</span></div>
          <div class="flow-step"><span class="num">4</span><span>If the signal hasn't changed, it holds — no order is placed.</span></div>
        </div>
        <div class="modal-schedule">Runs: \${sched.label}<br><span style="opacity:0.6;font-size:0.7rem">\${sched.detail}</span></div>
        \${IS_ALPHA
          ? \`<div style="margin-top:1rem;padding:0.6rem 0.85rem;background:rgba(217,251,253,0.06);border:1px solid rgba(217,251,253,0.2);border-radius:8px;font-size:0.78rem;color:rgba(217,251,253,0.85)">Alpha — signals included in your subscription</div>\`
          : \`<div style="margin-top:1rem;padding:0.85rem;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:8px">
          <div style="font-size:0.78rem;font-weight:600;color:#fafafa;margin-bottom:0.6rem">Signal subscription</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.35rem">
            \${['day','week','month','year'].map((p, i) => \`
              <label style="display:flex;align-items:center;gap:0.4rem;padding:0.4rem 0.5rem;border:1px solid rgba(255,255,255,0.08);border-radius:6px;cursor:pointer;font-size:0.75rem;color:rgba(255,255,255,0.7)">
                <input type="radio" name="subPeriod" value="\${p}" \${i === 2 ? 'checked' : ''} style="accent-color:#A8F1F7">
                1 \${p.charAt(0).toUpperCase()+p.slice(1)} — <strong style="color:#A8F1F7">$\${subPrice(iv, p)}</strong>
              </label>\`).join('')}
          </div>
        </div>\`}
      \` : \`
        <p>The trader will <strong>stop executing trades</strong> for this strategy. Any open positions on Hyperliquid will remain open until you close them manually.</p>
      \`;
      const confirmBtn = document.getElementById('modalConfirm');
      confirmBtn.className = confirmClass;
      confirmBtn.textContent = active ? (IS_ALPHA ? 'Activate' : 'Subscribe & Activate') : 'Deactivate';
      _pendingToggle = { btn, id, active, intervalMinutes: iv };

      document.getElementById('toggleModal').classList.add('open');
    }

    document.getElementById('modalConfirm').addEventListener('click', async () => {
      if (!_pendingToggle) return;
      const { btn, id, active, intervalMinutes } = _pendingToggle;
      const selectedPeriod = active
        ? (document.querySelector('input[name="subPeriod"]:checked')?.value ?? 'month')
        : '';
      closeModal();
      btn.disabled = true;
      btn.textContent = active ? (IS_ALPHA ? 'Activating...' : 'Subscribing...') : 'Saving...';

      if (active && !IS_ALPHA) {
        const subRes = await fetch('/api/subscribe-strategy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ strategy_id: id, interval_minutes: intervalMinutes, period: selectedPeriod }),
        });
        const subData = await subRes.json();
        if (!subData.ok) {
          btn.disabled = false; btn.textContent = 'Activate';
          alert('Subscription failed: ' + (subData.error ?? 'Unknown error'));
          return;
        }
        console.log('[subscribe] Subscribed until', subData.expires_at);
        await fetch('/api/set-subscription-period', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ strategy_id: id, period: selectedPeriod, expires_at: subData.expires_at }),
        });
      }

      const res = await fetch('/api/toggle', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({id, active}) });
      const d = await res.json();
      if (d.ok) setTimeout(() => location.reload(), 300);
      else { btn.disabled = false; btn.textContent = active ? 'Activate' : 'Deactivate'; alert(d.error); }
    });

    function renderCond(c) {
      const FIELD_LABELS = { pct_above_entry: '% Above Entry', pct_below_entry: '% Below Entry' };
      const OP_LABELS    = { gte: '≥', lte: '≤', gt: '>', lt: '<' };
      const field = c.field || '';
      const label = FIELD_LABELS[field] || field;
      const op    = OP_LABELS[c.op] || c.op || '';
      const isPctField = field === 'pct_above_entry' || field === 'pct_below_entry';
      const valStr = c.value !== undefined ? c.value + (isPctField ? '%' : '') : '';
      const sourceTag = (c.source && !isPctField) ? '<span style="color:#A8F1F7">' + c.source + '</span> ' : '';
      const periodTag = (c.period && !isPctField) ? '<span style="color:rgba(255,255,255,0.3)">('+c.period+')</span> ' : '';
      return sourceTag + label + ' ' + periodTag + op + ' ' + valStr;
    }
    function renderRules(rs) {
      if (!rs || !Array.isArray(rs.conditions) || !rs.conditions.length) return '<span style="color:rgba(255,255,255,0.3)">—</span>';
      return rs.conditions.map(renderCond).join(' <span style="opacity:0.4">' + rs.operator + '</span> ');
    }
    document.addEventListener('click', function(e) {
      const btn = e.target.closest('.strategy-info-btn');
      if (btn) showStrategyInfo(btn);
    });
    async function showStrategyInfo(btn) {
      const s = JSON.parse(btn.dataset.strategy);
      const iv = s.interval_minutes ?? 60;
      const schedLabel = isCrypto(s.symbol)
        ? (iv >= 1440 ? 'every day' : 'every ' + iv + 'min')
        : SCHEDULES.stocks.label;
      const size = s.position_size_usd ? '$' + s.position_size_usd : 'default';
      const AGENT_SIGNAL_URL = '${getSignalUrl()}';
      const pop = document.getElementById('infoPopover');

      // Position and show with loading state
      if (pop.classList.contains('open') && pop._stratId === s.id) { pop.classList.remove('open'); return; }
      pop._stratId = s.id;
      const rect = btn.getBoundingClientRect();
      pop.style.top = (rect.bottom + 8 + window.scrollY) + 'px';
      pop.style.left = Math.min(rect.left, window.innerWidth - 340) + 'px';
      pop.innerHTML = '<span style="color:rgba(255,255,255,0.3);font-size:0.75rem">Loading…</span>';
      pop.classList.add('open');

      // Fetch full strategy via local proxy (avoids CORS)
      let longEntry = null, longExit = null, shortEntry = null, shortExit = null;
      try {
        const res = await fetch('/api/strategy-details/' + s.id);
        if (res.ok) {
          const full = await res.json();
          const parse = v => typeof v === 'string' ? JSON.parse(v) : v;
          const hasConditions = r => r?.conditions?.length > 0;
          longEntry  = hasConditions(parse(full.long_entry))  ? parse(full.long_entry)  : (hasConditions(parse(full.entry)) ? parse(full.entry) : null);
          longExit   = hasConditions(parse(full.long_exit))   ? parse(full.long_exit)   : (hasConditions(parse(full.exit))  ? parse(full.exit)  : null);
          shortEntry = hasConditions(parse(full.short_entry)) ? parse(full.short_entry) : null;
          shortExit  = hasConditions(parse(full.short_exit))  ? parse(full.short_exit)  : null;
        }
      } catch {}

      const hasShort = shortEntry || shortExit;
      const sectionLabel = (label, color) => '<span style="color:' + color + ';font-size:0.7rem;text-transform:uppercase;letter-spacing:0.05em">' + label + '</span>';
      pop.innerHTML = '<strong>' + s.name + '</strong>'
        + '<div style="margin:0.4rem 0 0;font-family:monospace;font-size:0.7rem;color:rgba(255,255,255,0.35);word-break:break-all">' + s.id + '</div>'
        + '<div style="margin-top:0.75rem;display:flex;flex-direction:column;gap:0.5rem">'
        + '<div><span style="color:rgba(255,255,255,0.4);font-size:0.7rem;text-transform:uppercase;letter-spacing:0.05em">Symbol</span><br>' + s.symbol + ' · ' + s.leverage + 'x · ' + size + '</div>'
        + (longEntry  ? '<div>' + sectionLabel(hasShort ? 'Long Entry' : 'Entry', 'rgba(255,255,255,0.4)') + '<br><span style="font-size:0.75rem">' + renderRules(longEntry)  + '</span></div>' : '')
        + (longExit   ? '<div>' + sectionLabel(hasShort ? 'Long Exit'  : 'Exit',  'rgba(255,255,255,0.4)') + '<br><span style="font-size:0.75rem">' + renderRules(longExit)   + '</span></div>' : '')
        + (shortEntry ? '<div>' + sectionLabel('Short Entry', 'rgba(248,113,113,0.7)') + '<br><span style="font-size:0.75rem">' + renderRules(shortEntry) + '</span></div>' : '')
        + (shortExit  ? '<div>' + sectionLabel('Short Exit',  'rgba(248,113,113,0.7)') + '<br><span style="font-size:0.75rem">' + renderRules(shortExit)  + '</span></div>' : '')
        + '</div>'
        + '<div class="sched">' + schedLabel + '</div>';
    }
    document.addEventListener('click', function(e) {
      const pop = document.getElementById('infoPopover');
      if (pop.classList.contains('open') && !pop.contains(e.target) && !e.target.closest('.info-btn')) {
        pop.classList.remove('open');
      }
    });

    async function copyId(id, btn) {
      await navigator.clipboard.writeText(id);
      const orig = btn.textContent;
      btn.textContent = '✓';
      btn.style.color = '#4ade80';
      btn.style.borderColor = 'rgba(74,222,128,0.3)';
      setTimeout(() => { btn.textContent = orig; btn.style.color = ''; btn.style.borderColor = ''; }, 1500);
    }
  </script>
    <div class="modal-overlay" id="editOrderModal" onclick="if(event.target===this)document.getElementById('editOrderModal').style.display='none'">
      <div class="modal" style="max-width:360px">
        <div class="modal-title" id="editOrderTitle">Edit Order</div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:1rem;margin-top:1rem">
          <input type="hidden" id="editOrderExchange">
          <input type="hidden" id="editOrderOrderId">
          <input type="hidden" id="editOrderAsset">
          <input type="hidden" id="editOrderSide">
          <input type="hidden" id="editOrderDuration">
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Size</label>
            <input id="editOrderSize" type="number" step="any" style="width:100%" />
          </div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Limit Price</label>
            <input id="editOrderPrice" type="number" step="any" style="width:100%" />
          </div>
          <div style="display:flex;gap:0.5rem;margin-top:0.5rem">
            <button id="editOrderSubmitBtn" onclick="submitEditOrder()" style="flex:1;padding:0.6rem;border-radius:8px;background:#A8F1F7;color:#000;font-size:0.8rem;font-weight:600;border:none;cursor:pointer">Update Order</button>
            <button onclick="document.getElementById('editOrderModal').style.display='none'" style="flex:1;padding:0.6rem;border-radius:8px;background:rgba(255,255,255,0.05);color:#fff;font-size:0.8rem;border:1px solid rgba(255,255,255,0.1);cursor:pointer">Cancel</button>
          </div>
        </div>
      </div>
    </div>
</body>
</html>`;
}

// ── Env helpers ───────────────────────────────────────────────────────────────


function readEnv() {
  try { return readFileSync(ENV_PATH, "utf8"); } catch { return ""; }
}

// Resolve the active trading wallet at REQUEST time (not the PRIVATE_KEY const
// captured at startup — that goes stale after a wallet switch). Precedence:
// Vultisig vault (VAULT_ACTIVE) → db wallet flagged use_for_trading=1 → env
// AGENT_PRIVATE_KEY (legacy fallback). Returns { isVault, key, address }.
// For a vault, key is null and signing must route through the MPC account.
async function resolveTradingSigner() {
  if (getEnvValue("VAULT_ACTIVE") === "true") {
    const addr = getEnvValue("VAULT_ADDRESS");
    return { isVault: true, key: null, address: addr ? addr.toLowerCase() : null };
  }
  const tw = getTradingWallet();
  // A trading-only key: it signs, but the account it trades for is the address to read.
  if (tw?.hl_account) return { isVault: false, isAgent: true, key: tw.key, address: tw.hl_account };
  const key = tw?.key || getEnvValue("AGENT_PRIVATE_KEY") || process.env.AGENT_PRIVATE_KEY || null;
  if (!key) return { isVault: false, key: null, address: null };
  const { privateKeyToAccount } = await import("viem/accounts");
  return { isVault: false, key, address: privateKeyToAccount(key).address.toLowerCase() };
}

// The Hyperliquid account this app trades: the account a trading-only key trades
// for, else the trading key's own address. Use this for anything READ from
// Hyperliquid; a trading-only key's own address is an empty account.
async function tradingHlAddress() {
  return (await resolveTradingSigner()).address;
}

const TRADING_ONLY_FUNDS = "This app holds a trading-only key for Hyperliquid. It can place and close trades but cannot move funds. Deposit, withdraw or transfer on app.hyperliquid.xyz with your main wallet.";

// Load a signer usable by hyperliquid.mjs / @nktkas (raw key string or a
// viem-style MPC account). Throws if no wallet is configured.
async function loadTradingHlSigner() {
  const t = await resolveTradingSigner();
  if (t.isVault) {
    const { loadVultisigAccount } = await import("./vultisig-account.mjs");
    return await loadVultisigAccount({ vultPath: getEnvValue("VULT_FILE_PATH"), password: vaultPassword() });
  }
  if (!t.key) throw new Error("No trading wallet set — pick one in Settings");
  if (t.isAgent) return (await import("./hyperliquid.mjs")).agentSigner(t.key, t.address);
  return t.key;
}

function getEnvValue(key) {
  const m = readEnv().match(new RegExp(`^${key}=(.*)$`, "m"));
  return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
}

function writeEnvValues(updates) {
  let src = readEnv();
  for (const [key, val] of Object.entries(updates)) {
    if (!val && val !== "false") continue; // skip blanks (don't clear existing)
    if (SECRET_ENV_NAMES.includes(key) && keysGoToKeychain()) { delete updates[key]; continue; }   // keys and the vault password live in the Keychain
    const line = `${key}=${val}`;
    if (new RegExp(`^${key}=`, "m").test(src)) {
      src = src.replace(new RegExp(`^${key}=.*$`, "m"), line);
    } else {
      src = src.trimEnd() + "\n" + line + "\n";
    }
  }
  writeFileSync(ENV_PATH, src, "utf8");
  // Reload into process.env immediately
  for (const [key, val] of Object.entries(updates)) {
    if (val) process.env[key] = val;
  }
}

// ── Pages ─────────────────────────────────────────────────────────────────────

async function portfolioPage() {
  let coinbaseAccounts = [], coinbaseUsdValues = {}, krakenBalances = {}, krakenUsdValues = {}, openOrders = [];
  let hlAddress = null;
  let cryptocomBalances = [], cryptocomError = null;     // Crypto.com Exchange, read only (exchanges/cryptocom.mjs)
  let krakenError = null;      // shown on the Kraken tab: a failed request is not "no balances"
  let coinbaseError = null, vaultError = null;

  try {
    // Prefer the Vultisig vault address when it's the active signer or toggled on.
    const _vaultAddr = getEnvValue("VAULT_ADDRESS");
    const _useVault  = _vaultAddr && (getEnvValue("VAULT_ACTIVE") === "true" || getEnvValue("VAULT_SHOW_ON_PORTFOLIO") === "true");
    hlAddress = _useVault
      ? _vaultAddr
      : await tradingHlAddress();
    // Hyperliquid open orders: for the account that TRADES as well as the one
    // displayed above. With the vault shown on this page, only the vault's orders
    // were listed, so an order placed from the Strategies page could not be seen
    // or cancelled here.
    try {
      const { getOpenOrders: hlGetOO } = await import("./hyperliquid.mjs");
      const accounts = [...new Set([await tradingHlAddress(), hlAddress].filter(Boolean).map(a => a.toLowerCase()))];
      const seen = new Set();
      for (const account of accounts) {
        for (const o of await hlGetOO(account)) {
          if (seen.has(String(o.id))) continue;
          seen.add(String(o.id));
          openOrders.push({ ...o, exchange: "Hyperliquid" });
        }
      }
    } catch (e) { console.error("[dashboard] HL open orders:", e.message); }
  } catch {}

  // Fetch Kraken balances + USD values
  if (process.env.KRAKEN_API_KEY && process.env.KRAKEN_API_SECRET) {
    try {
      const { KrakenExchange } = await import("./exchanges/kraken.mjs");
      const kr = new KrakenExchange(process.env.KRAKEN_API_KEY, process.env.KRAKEN_API_SECRET);
      const raw = await kr._balance();
      krakenBalances = Object.fromEntries(
        Object.entries(raw ?? {}).filter(([, v]) => parseFloat(v) > 0.00001)
      );
      const krakenKeyToDisplay = key =>
        key === "XXBT" ? "BTC" : key === "XETH" ? "ETH" : key === "ZUSD" ? "USD" : key.replace(/^[XZ]/, "");
      await Promise.all(Object.entries(krakenBalances).map(async ([key, val]) => {
        const display = krakenKeyToDisplay(key);
        const amount = parseFloat(val);
        if (display === "USD" || display === "USDC" || display === "USDT" || display === "USDG") {
          krakenUsdValues[key] = amount;
        } else {
          try {
            krakenUsdValues[key] = amount * await kr.getMidPrice(display);
          } catch { krakenUsdValues[key] = null; }
        }
      }));
      // Kraken open orders
      try {
        const krOrders = await kr.getOpenOrders();
        openOrders.push(...krOrders.map(o => ({ ...o, exchange: "Kraken" })));
      } catch (e) { console.error("[dashboard] Kraken open orders:", e.message); }
    } catch (e) {
      console.error("[dashboard] Kraken balance fetch error:", e.message);
      krakenError = e.message;
    }
  }

  // Crypto.com Exchange: balances only. Under one cent is dust; a row with no value given stays.
  if (process.env.CRYPTOCOM_API_KEY && process.env.CRYPTOCOM_API_SECRET) {
    try {
      const { CryptoComExchange } = await import("./exchanges/cryptocom.mjs");
      cryptocomBalances = (await new CryptoComExchange(process.env.CRYPTOCOM_API_KEY, process.env.CRYPTOCOM_API_SECRET).listBalances()).filter(b => b.usd == null || Math.abs(b.usd) >= 0.01);
    } catch (e) {
      console.error("[dashboard] Crypto.com balance fetch error:", e.message);
      cryptocomError = e.message;
    }
  }

  // Fetch Coinbase accounts + USD values
  if (process.env.COINBASE_API_KEY && process.env.COINBASE_API_SECRET) {
    try {
      const { CoinbaseExchange } = await import("./exchanges/coinbase.mjs");
      const cb = new CoinbaseExchange(process.env.COINBASE_API_KEY, process.env.COINBASE_API_SECRET, process.env.COINBASE_API_PASSPHRASE);
      // Shown: every account with an available or held balance (all pages), plus
      // staked holdings, which only the portfolio summary reports.
      const balanceOf = a => parseFloat(a.available_balance?.value ?? "0") + parseFloat(a.hold?.value ?? "0");
      const [allAccounts, holdings] = await Promise.all([
        cb.listAccounts(),
        cb.listPortfolioHoldings().catch(e => { console.error("[dashboard] Coinbase portfolio summary:", e.message); return []; }),
      ]);
      coinbaseAccounts = allAccounts.filter(a => balanceOf(a) > 0.00001);
      // USD price per coin from Coinbase's own summary; order book only as a fallback
      const summaryPrice = {};
      for (const h of holdings) if (h.usd > 0 && h.amount > 0) summaryPrice[h.currency] = h.usd / h.amount;
      await Promise.all(coinbaseAccounts.map(async a => {
        const total = balanceOf(a);
        if (a.currency === "USD" || a.currency === "USDC" || a.currency === "USDT") {
          coinbaseUsdValues[a.currency] = (coinbaseUsdValues[a.currency] ?? 0) + total;
        } else if (summaryPrice[a.currency] != null) {
          coinbaseUsdValues[a.uuid] = total * summaryPrice[a.currency];
        } else {
          try {
            coinbaseUsdValues[a.uuid] = total * await cb.getMidPrice(a.currency);
          } catch { coinbaseUsdValues[a.uuid] = null; }
        }
      }));
      for (const h of holdings.filter(h => h.staked)) {
        const uuid = `staked-${h.currency}`;
        coinbaseAccounts.push({ uuid, currency: h.currency, staked: true, stakedAmount: h.amount,
          available_balance: { value: "0" }, hold: { value: "0" } });
        coinbaseUsdValues[uuid] = h.usd;
      }
      // Dust: drop rows Coinbase values under one cent (rows with no known price stay)
      coinbaseAccounts = coinbaseAccounts.filter(a => {
        const isUsd = !a.staked && (a.currency === "USD" || a.currency === "USDC" || a.currency === "USDT");
        const usd = isUsd ? balanceOf(a) : coinbaseUsdValues[a.uuid];
        return usd == null || usd >= 0.01;
      });
      coinbaseAccounts.sort((a, b) => {
        const v = x => (x.currency === "USD" || x.currency === "USDC" || x.currency === "USDT") ? balanceOf(x) : (coinbaseUsdValues[x.uuid] ?? 0);
        return v(b) - v(a);
      });
      // Coinbase open orders
      try {
        const cbOrders = await cb.getOpenOrders();
        openOrders.push(...cbOrders.map(o => ({ ...o, exchange: "Coinbase" })));
      } catch (e) { console.error("[dashboard] Coinbase open orders:", e.message); }
    } catch (e) {
      console.error("[dashboard] Coinbase accounts fetch error:", e.message);
      coinbaseError = e.message;
    }
  }

  // Fetch Alpaca open orders
  if (process.env.ALPACA_API_KEY && process.env.ALPACA_API_SECRET) {
    try {
      const { AlpacaExchange } = await import("./exchanges/alpaca.mjs");
      const alp = new AlpacaExchange(process.env.ALPACA_API_KEY, process.env.ALPACA_API_SECRET, process.env.ALPACA_PAPER === "true");
      const alpOrders = await alp.getOpenOrders();
      openOrders.push(...alpOrders.map(o => ({ ...o, exchange: "Alpaca" })));
    } catch (e) { console.error("[dashboard] Alpaca open orders:", e.message); }
  }

  // ── Hyperliquid accounts ────────────────────────────────────────────────────
  // The account that TRADES is always read. Until 2026-11-28 this page read only
  // the address "shown on the portfolio", which is the vault whenever that box is
  // ticked: the trading account's balance and open positions were then missing
  // from this tab, and its value chart stopped. The shown vault is read as well.
  const hlAccounts = [];
  try {
    const hla = await import("./hl-account.mjs");
    const trading = await tradingHlAddress().catch(() => null);
    const tradingName = (await resolveTradingSigner().catch(() => ({}))).isVault ? "Vultisig vault" : (getTradingWallet()?.name ?? "Trading wallet");
    const want = [];
    if (trading) want.push({ name: tradingName, address: trading, trading: true });
    if (hlAddress && (!trading || hlAddress.toLowerCase() !== trading.toLowerCase())) want.push({ name: "Vultisig vault", address: hlAddress, trading: false });
    hlAccounts.push(...await Promise.all(want.map(w => hla.readHlAccount(w.address).then(r => ({ ...w, ...r }), e => ({ ...w, error: e.message })))));
  } catch (e) { console.error("[dashboard] Hyperliquid accounts:", e.message); }
  const hlRead = hlAccounts.filter(a => !a.error);
  const hlEquity = hlRead.reduce((s, a) => s + a.equity, 0);
  const hlAvailable = hlRead.reduce((s, a) => s + a.available, 0);

  // ── Schwab account data ─────────────────────────────────────────────────────
  const schwab = getSchwabClient();
  let schwabAccounts = [], schwabTotalUsd = 0, schwabError = null;
  if (schwab?.isAuthorized()) {
    try {
      const raw = await schwab.getAccounts(true);
      schwabAccounts = Array.isArray(raw) ? raw : [];
      schwabTotalUsd = schwabAccounts.reduce((s, a) => {
        const eq = parseFloat(a.securitiesAccount?.currentBalances?.liquidationValue ?? a.securitiesAccount?.currentBalances?.totalCash ?? 0);
        return s + eq;
      }, 0);
    } catch (e) {
      console.error("[dashboard] Schwab accounts:", e.message);
      schwabError = e.message;       // a failed read is not "no accounts"
    }
    // Schwab open orders
    try {
      const nums = await schwab.getAccountNumbers();
      const hash = process.env.SCHWAB_ACCOUNT_HASH || nums?.[0]?.hashValue;
      if (hash) {
        const SCHWAB_TERMINAL = new Set(["REJECTED","CANCELED","FILLED","EXPIRED","REPLACED"]);
        const schwabOrders = (await schwab.getOrders(hash) ?? [])
          .filter(o => !SCHWAB_TERMINAL.has(o.status));
        openOrders.push(...schwabOrders.map(o => {
          const leg   = o.orderLegCollection?.[0] ?? {};
          const instr = (leg.instruction ?? "").toUpperCase();
          const side  = instr.startsWith("BUY") ? "buy" : "sell";
          return {
            exchange:   "Schwab",
            id:         String(o.orderId),
            asset:      leg.instrument?.symbol ?? "—",
            side,
            size:       parseFloat(leg.quantity ?? "0"),
            limitPrice: parseFloat(o.price ?? "0"),
            duration:   o.duration ?? "GOOD_TILL_CANCEL",
          };
        }));
      }
    } catch (e) { console.error("[dashboard] Schwab open orders:", e.message); }
  }

  // ── Uniswap positions ───────────────────────────────────────────────────────
  // The address shown above is read here only when it is not one of the listed wallets (the older
  // vault, for one). A listed wallet's positions come with the rest of its holdings below, on every
  // chain, so reading them here too would count them twice or only on Base. V3 and V4: until
  // 2026-11-27 this read V3 alone, so V4 liquidity was missing from Total Value.
  let hlListed = false;
  try { hlListed = !!hlAddress && (await import("./wallet-book.mjs")).walletBook().some(e => (e.source === "vault" || (e.source === "wallets" && e.show_on_portfolio)) && e.address === hlAddress.toLowerCase()); } catch {}
  const uniOpen = [];
  if (hlAddress && !hlListed) {
    const [v3, v4] = await Promise.all([
      getV3Positions(hlAddress).catch(() => ({ positions: [] })),
      getV4Positions(hlAddress).catch(() => ({ positions: [] })),
    ]);
    uniOpen.push(...(v3.positions ?? []).map(p => ({ ...p, version: "v3" })), ...(v4.positions ?? []).map(p => ({ ...p, version: "v4" })));
  }
  for (let i = uniOpen.length - 1; i >= 0; i--) if (!uniOpen[i].hasLiquidity) uniOpen.splice(i, 1);

  // ── Vultisig vault balances ──────────────────────────────────────────────────
  const vaultDisplayAddr = getEnvValue("VAULT_ADDRESS");
  let vaultChainBalances = null;
  if (vaultDisplayAddr) {
    try { vaultChainBalances = await fetchVaultBalances(vaultDisplayAddr); }
    catch (e) { vaultError = e.message; }
  }
  const uniswapLiqUsd  = uniOpen.reduce((s, p) => s + (p.totalLiquidityUsd ?? 0), 0);
  const uniswapFeesUsd = uniOpen.reduce((s, p) => s + (p.totalFeesUsd ?? 0), 0);

  // ── Every wallet in the list, on chain (wallet-book.mjs, evm/) ───────────────
  // Before 2026-11-27 only the one address shown above was read, so tokens and
  // liquidity in the other wallets were missing from Total Value. Watched
  // addresses (no key in the app) are read the same way.
  let walletCards = [], walletsUsd = 0, walletsError = null;
  try {
    const { walletBook, portfolioEntries, readEntries, countedUsd } = await import("./wallet-book.mjs");
    await (await import("./vaults.mjs")).fillCosmosAddresses();   // shares added before the app read their Cosmos account
    await fillVaultThorAddress();
    const book = walletBook();
    // The Vultisig vault is a wallet like the others (until 2026-11-28 it had a tab of its own that
    // listed only tokens typed in by hand). It leads the list.
    const shown = portfolioEntries(book);
    if (shown.length) {
      // EVM addresses, Cosmos addresses, and for the vault both plus the networks neither reader
      // covers (Arbitrum, BNB Chain), in one portfolio per entry
      const got = await readEntries(shown, { vaultBalances: vaultChainBalances, thorSide: fetchThorAssetSide });
      walletCards = shown.map(e => {
        const h = got.get(e.id);
        // A listed wallet's liquidity is counted here, with the rest of what it holds (see above).
        const lpElsewhere = false;
        return { e, h, lpElsewhere, counted: countedUsd(h?.data, { lpCountedElsewhere: lpElsewhere }) };
      });
      // The cards here are for viewing. Claiming, moving and swapping on Cosmos are on the Yield page (staking-page.mjs).
      walletsUsd = walletCards.reduce((sum, c) => sum + c.counted, 0);
    }
  } catch (e) {
    console.error("[dashboard] wallets on chain:", e.message);
    walletsError = e.message;
  }
  // Pools tab: every liquidity position, V2, V3 and V4, in every listed wallet and for the address shown above
  let poolsHtml = "", poolCount = 0, poolsUsd = uniswapLiqUsd;
  try {
    const wp = await import("./wallets-page.mjs");
    const shownName = hlAddress && getEnvValue("VAULT_ADDRESS")?.toLowerCase() === hlAddress.toLowerCase() ? "Vultisig vault" : hlAddress ? hlAddress.slice(0, 6) + "…" + hlAddress.slice(-4) : "";
    const extra = uniOpen.map(p => ({
      pool: `${p.token0.symbol}/${p.token1.symbol}`, version: String(p.version).toUpperCase(), chain: "Base", wallet: shownName, value: p.totalLiquidityUsd,
      title: `${p.feeDisplay} #${p.tokenId}`,
      range: p.hasLiquidity === false ? null : { tickLower: p.tickLower, tickUpper: p.tickUpper, currentTick: p.currentTick, inRange: p.inRange },
      note: [p.inRange === null ? "" : p.inRange ? "In range" : "Out of range", p.totalFeesUsd > 0.005 ? `$${p.totalFeesUsd.toFixed(2)} uncollected fees` : ""].filter(Boolean).join(" · "),
      parts: [[p.amount0, p.token0.symbol], [p.amount1, p.token1.symbol]].filter(x => x[0] > 0).map(x => `${+Number(x[0]).toPrecision(4)} ${x[1]}`).join(" + "),
    }));
    const rows = wp.poolRows(walletCards, extra);
    poolCount = rows.length;
    poolsUsd = rows.reduce((s, r) => s + (r.value ?? 0), 0);
    poolsHtml = `<style>${wp.WALLETS_CSS}${RANGE_GAUGE_CSS}</style>${wp.renderPoolsTable(rows)}`;
  } catch (e) {
    console.error("[dashboard] pools tab:", e.message);
    poolsHtml = `<p class="hint" style="color:#f87171">Pools could not be listed: ${escHtml(e.message)}</p>`;
  }
  const cosmosUi = await import("./cosmos-page.mjs");
  let walletsPane = { html: "", script: "" }, walletsCss = "";
  if (walletCards.length || walletsError) {
    try {
      const wp = await import("./wallets-page.mjs");
      walletsPane = wp.renderWalletsPane({ cards: walletCards, error: walletsError });
      walletsCss = wp.WALLETS_CSS;
    } catch (e) {
      console.error("[dashboard] wallets tab:", e.message);
      walletsPane = { html: `<p class="hint" style="color:#f87171">The Wallets tab could not be drawn: ${escHtml(e.message)}</p>`, script: "" };
    }
  }

  // ── Summary calculations ────────────────────────────────────────────────────
  const cbTotalUsd = Object.values(coinbaseUsdValues).reduce((s, v) => s + (v ?? 0), 0);
  const krTotalUsd = Object.values(krakenUsdValues).reduce((s, v) => s + (v ?? 0), 0);
  const cdcTotalUsd = cryptocomBalances.reduce((s, b) => s + (b.usd ?? 0), 0);
  const totalValue = hlEquity + cbTotalUsd + krTotalUsd + cdcTotalUsd + uniswapLiqUsd + schwabTotalUsd + walletsUsd;

  // YTD P&L
  // Hyperliquid's own records where they can be read: the app's trade log misses
  // closes made by a stop order on the exchange and does not include fees, so it
  // reads better than the account really did. Other exchanges still use the log.
  let ytdPnl = getYtdPnl();
  let hlResult = null;               // Hyperliquid's own figure, for the YTD card
  // Every address that may have traded: the trading wallet, the other saved
  // wallets and the vault. (`hlAddress` above is only the one account this page
  // displays, which is the vault whenever "show on portfolio" is on, and the
  // vault may never have traded: reading that alone reported a flat $0.00.)
  try {
    const { privateKeyToAccount } = await import("viem/accounts");
    const addresses = new Set();
    const add = a => { if (a) addresses.add(String(a).toLowerCase()); };
    add(await tradingHlAddress());      // the account, not a trading-only key's own (empty) address
    for (const w of listWallets()) { try { add(w.hl_account ?? privateKeyToAccount(w.key).address); } catch {} }
    add(getEnvValue("VAULT_ADDRESS"));
    if (addresses.size) {
      const { getRealizedPnl } = await import("./hyperliquid.mjs");
      const { getYtdPnlExcept } = await import("./db.mjs");
      const yearStart = Date.UTC(new Date().getUTCFullYear(), 0, 1);
      const parts = await Promise.all([...addresses].map(a => getRealizedPnl(a, yearStart)));
      const hl = parts.reduce((s, p) => ({ net: s.net + p.net, fees: s.fees + p.fees, closes: s.closes + p.closes, complete: s.complete && p.complete }),
        { net: 0, fees: 0, closes: 0, complete: true });
      // No closing fill found anywhere while the log has results: something was
      // not read (wrong account, exchange unreachable). Keep the log's figure.
      if (hl.complete && (hl.closes > 0 || ytdPnl === 0)) {
        const { getFundingPaid } = await import("./hyperliquid.mjs");
        const funding = await Promise.all([...addresses].map(a => getFundingPaid(a, yearStart))).then(x => x.reduce((s, v) => s + v, 0)).catch(() => null);
        hlResult = { net: hl.net, fees: hl.fees, funding };
        const other = getYtdPnlExcept("hyperliquid");
        ytdPnl = hl.net + other;
      }
    }
  } catch (e) { console.error("[dashboard] realised P&L from exchange:", e.message); }

  const hlTotalValue = hlEquity;
  // One point an hour for the account that trades, and none when it could not be read
  const hlTrading = hlAccounts.find(a => a.trading);
  if (hlTrading && !hlTrading.error) {
    insertSnapshot({ net_liq: hlTrading.equity, unrealized_pnl: hlTrading.unrealizedPnl, realized_pnl: ytdPnl, total_value: hlTrading.equity, account: hlTrading.address });
  }
  let hlTabHtml = "";
  try {
    const hla = await import("./hl-account.mjs");
    const po = await import("./portfolio-overview.mjs");
    const { getAccountValuePoints } = await import("./db.mjs");
    hlTabHtml = `<style>${po.OVERVIEW_CSS}</style>
      ${hlTrading ? `<div style="margin-bottom:1.5rem">${po.renderValueHistory(getAccountValuePoints(hlTrading.address), {
        id: "hl", title: `${hlTrading.name}: account value`, label: "Hyperliquid account value over time",
        note: "One point is saved each hour while the app is open. Where nothing was saved for more than three days the line stops and starts again.",
        skipped: hlTrading.error ? "Not saved this time: the account could not be read." : "",
      })}</div>` : ""}
      ${hla.renderHlAccounts(hlAccounts)}`;
  } catch (e) {
    console.error("[dashboard] Hyperliquid tab:", e.message);
    hlTabHtml = `<p class="hint" style="color:#f87171">The Hyperliquid tab could not be drawn: ${escHtml(e.message)}</p>`;
  }

  // ── All tab: the split by venue, and the whole over time ────────────────────
  // The parts add up to Total Value above. A point is saved for the chart only
  // when every venue was read: a venue that failed would draw a fall that never happened.
  let overviewHtml = "", charts = {};
  try {
    const po = await import("./portfolio-overview.mjs");
    const { insertPortfolioValue, getPortfolioValues, getPortfolioHistory } = await import("./db.mjs");
    const shortAddr = a => a.slice(0, 6) + "…" + a.slice(-4);
    const venues = [
      { name: "Hyperliquid", usd: hlTotalValue },
      { name: "Coinbase", usd: cbTotalUsd },
      { name: "Kraken", usd: krTotalUsd },
      { name: "Crypto.com", usd: cdcTotalUsd },
      { name: "Schwab", usd: schwabTotalUsd },
      { name: hlAddress ? `Pools, ${shortAddr(hlAddress)}` : "Pools", usd: uniswapLiqUsd },
      ...walletCards.map(c => ({ name: c.e.name, usd: c.counted })),
    ];
    const failed = [
      hlAccounts.some(a => a.error) ? "Hyperliquid" : "",
      coinbaseError ? "Coinbase" : "",
      krakenError ? "Kraken" : "",
      cryptocomError ? "Crypto.com" : "",
      schwabError ? "Schwab" : "",
      vaultError ? "Vultisig vault" : "",
      walletsError ? "Wallets on chain" : "",
      ...walletCards.filter(c => !c.h?.data || (c.h.data.chains ?? []).some(x => x.error)).map(c => c.e.name),
    ].filter(Boolean);
    if (!failed.length) insertPortfolioValue({ total: totalValue, venues: venues.filter(v => v.usd >= 0.01), pools: poolsUsd });
    charts = po.tabCharts(getPortfolioHistory());

    // The same money, asset by asset (the By asset tab).
    const held = [];
    const add = (symbol, usd, venue) => held.push({ symbol, usd, venue });
    add("USDC", hlTotalValue, "Hyperliquid");        // the account's value is its USDC, margin included
    const cash = new Set(["USD", "USDC", "USDT"]);
    for (const [key, usd] of Object.entries(coinbaseUsdValues)) add(cash.has(key) ? key : coinbaseAccounts.find(a => a.uuid === key)?.currency ?? "Other Coinbase", usd, "Coinbase");
    for (const [key, usd] of Object.entries(krakenUsdValues)) add(key === "XXBT" ? "BTC" : key === "XETH" ? "ETH" : key === "ZUSD" ? "USD" : key.replace(/^[XZ](?=[A-Z]{3})/, ""), usd, "Kraken");
    for (const b of cryptocomBalances) add(b.currency, b.usd, "Crypto.com");
    for (const account of schwabAccounts) {
      const sa = account.securitiesAccount ?? {};
      let rest = parseFloat(sa.currentBalances?.liquidationValue ?? sa.currentBalances?.totalCash ?? 0);
      for (const p of sa.positions ?? []) {
        const usd = parseFloat(p.marketValue ?? 0);
        if (usd > 0) { add(p.instrument?.symbol ?? "Other Schwab", usd, "Schwab"); rest -= usd; }
      }
      add("USD", rest, "Schwab");
    }
    for (const p of uniOpen) {
      for (const [token, usd] of [[p.token0, p.amount0Usd], [p.token1, p.amount1Usd]]) add(token.symbol, usd, "Pools");
    }
    for (const c of walletCards) held.push(...po.walletAssetRows(c.h?.data, c.e.name));
    const off = [...new Set(walletCards.flatMap(c => (c.h?.data?.chains ?? []).filter(x => x.notEnabled).flatMap(x => x.warnings)))];
    overviewHtml = po.renderOverview({ venues, assets: po.assetTotals(held), failed, points: getPortfolioValues() })
      + off.map(w => `<p class="hint" style="color:#d9fbfd">${escHtml(w)}.</p>`).join("");
  } catch (e) {
    console.error("[dashboard] all tab:", e.message);
    overviewHtml = `<p class="hint" style="color:#f87171">The overview could not be drawn: ${escHtml(e.message)}</p>`;
  }

  // ── The YTD P&L and Rewards & fees cards (money-summary.mjs) ──
  const ms = await import("./money-summary.mjs");
  let money = { cards: "", dialogs: "" };
  try {
    const { listResultRows } = await import("./db.mjs");
    const { importedResults } = await import("./import-settings.mjs");
    money = ms.renderMoney(ms.summarise({
      hl: hlResult, trades: listResultRows(), fills: importedResults(), paper: process.env.ALPACA_PAPER === "true",
      strategyExchange: Object.fromEntries(getStrategies().map(s => [s.id, s.exchange ?? "hyperliquid"])),
    }));
  } catch (e) {
    console.error("[dashboard] P&L and income cards:", e.message);
    money.cards = `<div class="stat"><div class="label">YTD P&amp;L</div><div class="sub">Could not be worked out: ${escHtml(e.message)}</div></div>`;
  }

  const sp = await import("./schwab-page.mjs");

  // ── Open P&L for the exchange tabs (holdings-pnl.mjs) ──
  const hp = await import("./holdings-pnl.mjs");
  const krName = key => (key === "XXBT" || key === "XBT" ? "BTC" : key === "XETH" ? "ETH" : key.replace(/^X(?=[A-Z]{3}$)/, "")).replace(/\.[A-Z]$/, "");
  const cbQty = a => a.staked ? a.stakedAmount : parseFloat(a.available_balance?.value ?? "0") + parseFloat(a.hold?.value ?? "0");
  const held = {};
  const hold = (asset, qty) => { if (!["USD", "USDC", "USDT", "ZUSD", "USDG", "PYUSD"].includes(asset) && qty > 0) held[asset] = (held[asset] ?? 0) + qty; };
  for (const a of coinbaseAccounts) hold(a.currency, cbQty(a));
  for (const [key, v] of Object.entries(krakenBalances)) hold(krName(key), parseFloat(v));
  for (const b of cryptocomBalances) hold(b.currency, b.amount);
  let basis = {}, basisNote = "Cost is not known: import exchange history on the History page.";
  try {
    const { importedLots } = await import("./import-settings.mjs");
    const { lots, to } = importedLots();
    basis = hp.costBasis(lots, held);
    if (to) basisNote = `Cost comes from imported history up to ${to} (fees included). Import again on the History page after trading.`;
  } catch (e) { console.error("[dashboard] open P&L:", e.message); }

  // ── Setup steps (onboarding.mjs) ──
  const ob = await import("./onboarding.mjs");
  let onboarding = "";
  try {
    const { listWalletBookRows } = await import("./db.mjs");
    onboarding = ob.renderOnboarding(ob.steps({
      wallets: listWalletBookRows().length + (getEnvValue("VAULT_ADDRESS") ? 1 : 0) + (PRIVATE_KEY ? 1 : 0),
      exchanges: ["COINBASE_API_KEY", "KRAKEN_API_KEY", "CRYPTOCOM_API_KEY", "SCHWAB_CLIENT_ID", "ALPACA_API_KEY"].filter(k => getEnvValue(k)).length,
      agentKey: !!getEnvValue("AGENT_API_KEY"), alchemyKey: !!getEnvValue("ALCHEMY_API_KEY"), strategies: getStrategies().length,
    }));
  } catch (e) { console.error("[dashboard] setup steps:", e.message); }

  return shell("Dashboard", `
    ${onboarding}
    ${!PRIVATE_KEY && !onboarding ? '<p style="color:#f87171;margin-bottom:1rem">No trading wallet yet. Add one and choose it in <a href="/settings#hl">Settings → DeFi Wallet</a>.</p>' : ""}
    <div class="stat-row stat-line" style="margin-bottom:2rem">
      <div class="stat">
        <div class="label">Total Value</div>
        <div class="value">$${totalValue.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2})}</div>
      </div>
      ${money.cards}
      ${poolsUsd > 0.01 ? `<div class="stat">
        <div class="label">Liquidity pools</div>
        <div class="value" style="color:#6fdbe6">$${poolsUsd.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2})}</div>
        <div class="sub" title="V3 and V4. Part of the figures beside it, not added again.">${poolCount} position${poolCount === 1 ? "" : "s"} <span style="cursor:help">ⓘ</span></div>
      </div>` : ""}
      ${walletsUsd > 0.01 ? `<div class="stat">
        <div class="label">Wallets</div>
        <div class="value" style="color:#A8F1F7">$${walletsUsd.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2})}</div>
        <div class="sub">${walletCards.length} wallet${walletCards.length === 1 ? "" : "s"}</div>
      </div>` : ""}
      ${schwabTotalUsd > 0.01 ? `<div class="stat">
        <div class="label">Schwab</div>
        <div class="value" style="color:#d9fbfd">$${schwabTotalUsd.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2})}</div>
      </div>` : ""}
    </div>
    <div style="display:flex;gap:0.25rem;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:0.2rem;margin-bottom:1.25rem">
      <button id="ptab-all"    onclick="switchPTab('all')"    style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:#A8F1F7;color:#000">All</button>
      <button id="ptab-hl"     onclick="switchPTab('hl')"     style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:transparent;color:rgba(255,255,255,0.5)">Hyperliquid</button>
      ${process.env.COINBASE_API_KEY ? `<button id="ptab-cb" onclick="switchPTab('cb')" style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:transparent;color:rgba(255,255,255,0.5)">Coinbase</button>` : ""}
      ${process.env.KRAKEN_API_KEY   ? `<button id="ptab-kr" onclick="switchPTab('kr')" style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:transparent;color:rgba(255,255,255,0.5)">Kraken</button>` : ""}
      ${process.env.CRYPTOCOM_API_KEY ? `<button id="ptab-cdc" onclick="switchPTab('cdc')" style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:transparent;color:rgba(255,255,255,0.5)">Crypto.com</button>` : ""}
      ${schwab ? `<button id="ptab-schwab" onclick="switchPTab('schwab')" style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:transparent;color:rgba(255,255,255,0.5)">Schwab</button>` : ""}
      ${poolCount > 0 ? `<button id="ptab-uni" onclick="switchPTab('uni')" style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:transparent;color:rgba(255,255,255,0.5)">Pools (${poolCount})</button>` : ""}
      ${walletCards.length || walletsError ? `<button id="ptab-wal" onclick="switchPTab('wal')" style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:transparent;color:rgba(255,255,255,0.5)">Wallets (${walletCards.length})</button>` : ""}
      <button id="ptab-orders" onclick="switchPTab('orders')" style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;background:transparent;color:rgba(255,255,255,0.5)">Orders${openOrders.length > 0 ? ` (${openOrders.length})` : ""}</button>
    </div>

    <div id="ppane-all">
      ${overviewHtml}
    </div>

    <div id="ppane-hl" style="display:none">
      ${hlTabHtml}

      <!-- Fund / withdraw card -->
      <div class="card" id="fundCard" style="margin-top:1.25rem">
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:0.75rem">
          <div style="font-weight:600">Fund Hyperliquid</div>
          <div id="fundWallet" style="font-size:0.7rem;color:rgba(255,255,255,0.4)">Loading…</div>
        </div>
        <div style="display:flex;gap:1.5rem;margin-bottom:0.9rem;flex-wrap:wrap">
          <div><div style="font-size:0.62rem;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.4)">Arbitrum USDC</div>
            <div id="fundArbUsdc" style="font-size:0.95rem;font-weight:600;color:#38c0cf">—</div></div>
          <div><div id="fundLbl1" style="font-size:0.62rem;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.4)">HL Balance</div>
            <div id="fundBalance" style="font-size:0.95rem;font-weight:600;color:rgba(255,255,255,0.6)">—</div></div>
          <div><div id="fundLbl2" style="font-size:0.62rem;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.4)">In Positions</div>
            <div id="fundLocked" style="font-size:0.95rem;font-weight:600;color:rgba(255,255,255,0.6)">—</div></div>
          <div><div style="font-size:0.62rem;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.4)">Available</div>
            <div id="fundAvailable" style="font-size:0.95rem;font-weight:600;color:#A8F1F7" title="Balance minus margin locked in open positions">—</div></div>
        </div>
        <div style="display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap">
          <input id="fundAmount" type="number" min="0" step="1" placeholder="Amount (USDC)" style="width:160px" />
          <button class="btn btn-cyan" onclick="openFund('deposit')">Deposit →</button>
          <button class="btn" onclick="openFund('withdraw')" style="border:1px solid rgba(255,255,255,0.25);color:rgba(255,255,255,0.75)">← Withdraw</button>
          <button id="fundSweepBtn" class="btn btn-green" onclick="moveToPerp()" title="Move spot USDC into the perp account so the bot can trade with it">Spot → Perp</button>
        </div>
        <div id="fundUnifiedNote" style="display:none;font-size:0.66rem;color:#4ade80;margin-top:0.5rem">Unified account — spot USDC already trades as perp margin and withdraws directly. No transfer needed.</div>
        <div style="font-size:0.66rem;color:rgba(255,255,255,0.32);margin-top:0.6rem">Deposit: Arbitrum USDC → HL (you pay Arbitrum gas). Withdraw: HL → this wallet on Arbitrum (flat $1 HL fee, ~5 min).</div>
      </div>
    </div>

    <div id="ppane-cb" style="display:none">
      ${charts.cb ?? ""}
      <div style="display:flex;justify-content:flex-end;margin:0 0 0.8rem"><button class="btn btn-cyan" onclick="limitOrder('coinbase','')">New limit order</button></div>
      ${coinbaseAccounts.length > 0 ? `<div class="card"><table>
        <thead><tr><th>Currency</th><th>Available</th><th>Hold / Staked</th><th>Value (USD)</th><th>Avg cost</th><th>Open P&L</th><th></th></tr></thead>
        <tbody>${coinbaseAccounts.map(a => {
          const avail = parseFloat(a.available_balance?.value ?? "0");
          const hold  = a.staked ? a.stakedAmount : parseFloat(a.hold?.value ?? "0");
          const isUsd = !a.staked && (a.currency === "USD" || a.currency === "USDC" || a.currency === "USDT");
          const usdVal = isUsd ? coinbaseUsdValues[a.currency] : coinbaseUsdValues[a.uuid];
          const stakedTag = a.staked ? ` <span title="Staked on Coinbase — cannot be traded until unstaked" style="font-size:0.65rem;font-weight:600;padding:0.1rem 0.4rem;border-radius:4px;background:rgba(255,255,255,0.08);color:rgba(255,255,255,0.6)">Staked</span>` : "";
          const sellBtn = (!isUsd && avail > 0 ? `<button class="btn btn-cyan" onclick="sellForUsdc('coinbase','${a.currency}',${avail},this)">→ USDC</button> ` : "")
            + (!isUsd && !a.staked ? `<button class="btn" style="border:1px solid rgba(255,255,255,0.18);color:rgba(255,255,255,0.75)" title="Buy or sell ${a.currency} at a price you name" onclick="limitOrder('coinbase','${a.currency}')">Limit</button>` : "");
          return `<tr>
            <td style="font-weight:600">${a.currency}${stakedTag}</td>
            <td>${a.staked ? "—" : avail.toFixed(3)}</td>
            <td style="color:rgba(255,255,255,0.35)">${hold > 0 ? hold.toFixed(3) : "—"}</td>
            <td>${usdVal != null ? "$" + usdVal.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2}) : "—"}</td>
            ${hp.pnlCells(isUsd ? null : basis[a.currency], cbQty(a), usdVal)}
            <td>${sellBtn}</td>
          </tr>`;
        }).join("")}</tbody>
      </table></div>
      <p class="hint">${basisNote}</p>` : `<p class="hint">No Coinbase balances found.</p>`}
    </div>

    <div id="ppane-kr" style="display:none">
      ${charts.kr ?? ""}
      <div style="display:flex;justify-content:flex-end;margin:0 0 0.8rem"><button class="btn btn-cyan" onclick="limitOrder('kraken','')">New limit order</button></div>
      ${Object.keys(krakenBalances).length > 0 ? `<div class="card"><table>
        <thead><tr><th>Asset</th><th>Balance</th><th>Value (USD)</th><th>Avg cost</th><th>Open P&L</th><th></th></tr></thead>
        <tbody>${Object.entries(krakenBalances).map(([key, val]) => {
          const display = key === "XXBT" ? "BTC" : key === "XETH" ? "ETH" : key === "ZUSD" ? "USD" : key.replace(/^[XZ]/, "");
          const isUsd = ["ZUSD","USDC","USDT"].includes(key);
          const usdVal = krakenUsdValues[key];
          const amount = parseFloat(val);
          const sellBtn = (!isUsd && amount > 0 ? `<button class="btn btn-cyan" onclick="sellForUsdc('kraken','${display}',${amount},this)">→ USDC</button> ` : "")
            + (!isUsd && /^[A-Z0-9]{2,12}$/.test(display) ? `<button class="btn" style="border:1px solid rgba(255,255,255,0.18);color:rgba(255,255,255,0.75)" title="Buy or sell ${display} at a price you name" onclick="limitOrder('kraken','${display}')">Limit</button>` : "");
          return `<tr>
            <td style="font-weight:600">${display}</td>
            <td>${amount.toFixed(3)}</td>
            <td>${usdVal != null ? "$" + usdVal.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2}) : "—"}</td>
            ${hp.pnlCells(isUsd ? null : basis[krName(key)], amount, usdVal)}
            <td>${sellBtn}</td>
          </tr>`;
        }).join("")}</tbody>
      </table></div>
      <p class="hint">${basisNote}</p>` : krakenError
        ? `<p class="hint" style="color:#f87171">Kraken could not be read: ${escHtml(krakenError)}. The balances here are missing from Total Value until this is fixed.</p>`
        : `<p class="hint">No Kraken balances found.</p>`}
    </div>

    <div id="ppane-cdc" style="display:none">
      ${charts.cdc ?? ""}
      ${cryptocomBalances.length > 0 ? `<div class="card"><table>
        <thead><tr><th>Asset</th><th>Balance</th><th>In open orders</th><th>Value (USD)</th><th>Avg cost</th><th>Open P&L</th></tr></thead>
        <tbody>${cryptocomBalances.map(b => `<tr>
            <td style="font-weight:600">${escHtml(b.currency)}</td>
            <td>${(+b.amount.toPrecision(8)).toLocaleString(undefined, {maximumFractionDigits:8})}</td>
            <td>${b.reserved > 0 ? (+b.reserved.toPrecision(8)).toLocaleString(undefined, {maximumFractionDigits:8}) : "—"}</td>
            <td>${b.usd != null ? "$" + b.usd.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2}) : "—"}</td>
            ${hp.pnlCells(basis[b.currency], b.amount, b.usd)}
          </tr>`).join("")}</tbody>
      </table></div>
      <p class="hint">A strategy set to Crypto.com trades this account's USD spot markets. Nothing here is moved or withdrawn by the app. ${basisNote}</p>` : cryptocomError
        ? `<p class="hint" style="color:#f87171">Crypto.com could not be read: ${escHtml(cryptocomError)}. The balances here are missing from Total Value until this is fixed.</p>`
        : `<p class="hint">No Crypto.com balances found.</p>`}
    </div>

    <div id="ppane-schwab" style="display:none">
      ${charts.schwab ?? ""}
      ${schwab?.isAuthorized() ? sp.schwabButtons() : ""}
      ${schwab && !schwab.isAuthorized() ? `
        <div class="card" style="text-align:center;padding:2.5rem">
          <p style="color:rgba(255,255,255,0.5);margin-bottom:1rem">Schwab not yet authorized.</p>
          <a href="/settings" style="color:#A8F1F7;font-size:0.82rem">Go to Settings to connect →</a>
        </div>` :
      schwabAccounts.length > 0 ? schwabAccounts.map(a => {
        const sa = a.securitiesAccount;
        const bal = sa?.currentBalances;
        const positions = sa?.positions ?? [];
        const liqValue  = parseFloat(bal?.liquidationValue ?? bal?.totalCash ?? 0);
        const cashBal   = parseFloat(bal?.cashBalance ?? 0);
        const posRows   = positions.map(p => {
          const sym    = p.instrument?.symbol ?? "—";
          const under  = p.instrument?.underlyingSymbol ?? sym;
          const qty    = p.longQuantity || p.shortQuantity || 0;
          const side   = p.shortQuantity > 0 ? "SHORT" : "LONG";
          const mv     = parseFloat(p.marketValue ?? 0);
          const avgPx  = parseFloat(p.averagePrice ?? 0);
          const dayPnl = parseFloat(p.currentDayProfitLoss ?? 0);
          const type   = p.instrument?.assetType ?? "";
          return "<tr>" +
            "<td style='font-weight:600'>" + sym + (type === "OPTION" ? " <span style='font-size:0.65rem;color:rgba(255,255,255,0.4)'>OPT</span>" : "") + "</td>" +
            "<td><span class='" + (side === "LONG" ? "pos-long" : "pos-short") + "'>" + side + "</span></td>" +
            "<td>" + qty + "</td>" +
            "<td>$" + avgPx.toFixed(2) + "</td>" +
            "<td>$" + mv.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2}) + "</td>" +
            "<td style='color:" + (dayPnl >= 0 ? "#4ade80" : "#f87171") + "'>" + (dayPnl >= 0 ? "+" : "") + "$" + Math.abs(dayPnl).toFixed(2) + "</td>" +
            "<td>" + hp.schwabOpenPnl(p) + "</td>" +
            "<td style='white-space:nowrap'>" + sp.schwabButtons(p) + "</td>" +
            "</tr>";
        }).join("") || "<tr><td colspan='8' style='color:rgba(255,255,255,0.25);text-align:center;padding:1rem'>No open positions</td></tr>";
        return "<div class='card'><table>" +
          "<thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Avg Price</th><th>Mkt Value</th><th>Day P&L</th><th>Open P&L</th><th></th></tr></thead>" +
          "<tbody>" + posRows + "</tbody></table>" +
          "<div style='display:flex;gap:1.5rem;margin-top:0.75rem;font-size:0.78rem;color:rgba(255,255,255,0.45)'>" +
          "<span>Account: <strong style='color:#fafafa'>" + (sa?.accountNumber ?? "—") + "</strong></span>" +
          "<span>Cash: <strong style='color:#fafafa'>$" + cashBal.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2}) + "</strong></span>" +
          "<span>Total: <strong style='color:#d9fbfd'>$" + liqValue.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2}) + "</strong></span>" +
          "</div></div>";
      }).join("") : schwabError
        ? `<p class="hint" style="color:#f87171">Schwab could not be read: ${escHtml(schwabError)}. Its balances are missing from Total Value until this is fixed.</p>`
        : `<p class="hint">No Schwab accounts found or credentials not configured.</p>`}
    </div>

    <div id="ppane-uni" style="display:none">
      ${charts.uni ?? ""}
      ${poolsHtml}
      <p style="margin-top:0.75rem"><a href="/uniswap" style="font-size:0.78rem;color:#A8F1F7">Fees, returns and collecting are on the Yield page →</a></p>
    </div>

    <div id="ppane-wal" style="display:none">
      ${charts.wal ?? ""}
      <style>${walletsCss}</style>
      ${walletsPane.html}
    </div>
    ${walletsPane.script ? `<script>${walletsPane.script}</script>` : ""}
    ${walletCards.some(c => c.actionsHtml) ? `<style>${cosmosUi.COSMOS_ACTIONS_CSS}</style><script>${cosmosUi.cosmosActionsScript()}</script>` : ""}

    <div id="ppane-orders" style="display:none">
      ${openOrders.length > 0 ? `<div class="card"><table>
        <thead><tr><th>Exchange</th><th>Asset</th><th>Side</th><th>Size</th><th>Limit Price</th><th></th></tr></thead>
        <tbody>${openOrders.map(o => `<tr>
          <td style="color:rgba(255,255,255,0.4);font-size:0.78rem">${o.exchange}</td>
          <td style="font-weight:600">${o.asset}</td>
          <td><span class="${o.side === "buy" ? "pos-long" : "pos-short"}">${o.side === "buy" ? "▲ BUY" : "▼ SELL"}</span></td>
          <td>${+Number(o.size).toFixed(8)}</td>
          <td>$${o.limitPrice.toLocaleString(undefined, {minimumFractionDigits:2,maximumFractionDigits:2})}</td>
          <td style="text-align:right">
            <button class="btn btn-cyan" style="margin-right:0.4rem;padding:0.2rem 0.6rem;font-size:0.7rem" onclick="showEditOrderModal('${o.exchange}','${o.id}','${o.asset}','${o.side}',${o.size},${o.limitPrice},'${o.duration||''}')">Edit</button>
            <button class="btn btn-red" style="padding:0.2rem 0.6rem;font-size:0.7rem" onclick="cancelOrder('${o.exchange}','${o.id}','${o.asset}',this)">Cancel</button>
          </td>
        </tr>`).join("")}</tbody>
      </table></div>` : `<p class="hint">No open limit orders.</p>`}
    </div>
    <p class="hint"><a href="/portfolio">Refresh</a></p>
    <script>
      function switchPTab(tab) {
        ['all','hl','cb','kr','cdc','schwab','uni','wal','orders'].forEach(t => {
          const pane = document.getElementById('ppane-' + t);
          const btn  = document.getElementById('ptab-' + t);
          if (pane) pane.style.display = t === tab ? '' : 'none';
          if (btn)  { btn.style.background = t === tab ? '#A8F1F7' : 'transparent'; btn.style.color = t === tab ? '#000' : 'rgba(255,255,255,0.5)'; }
        });
      }

      // ── Hyperliquid funding ──────────────────────────────────────────────────
      let _fundInfo = null;
      function fmtUsd(n) { return n == null ? '—' : '$' + Number(n).toLocaleString(undefined, {minimumFractionDigits:2, maximumFractionDigits:2}); }
      async function loadFundingInfo() {
        try {
          const d = await fetch('/api/hl/funding-info').then(r => r.json());
          if (!d.ok) { document.getElementById('fundWallet').textContent = d.error || 'unavailable'; return; }
          _fundInfo = d;
          const short = d.address.slice(0,6) + '…' + d.address.slice(-4);
          document.getElementById('fundWallet').textContent = d.label + ' · ' + short + (d.isVault ? ' (vault)' : '');
          document.getElementById('fundArbUsdc').textContent = fmtUsd(d.arbUsdc);
          document.getElementById('fundBalance').textContent = fmtUsd(d.hlBalance);
          document.getElementById('fundAvailable').textContent = fmtUsd(d.available);
          if (d.unified) {
            // One unified balance; available = balance − margin locked in positions.
            document.getElementById('fundLbl1').textContent = 'HL Balance';
            document.getElementById('fundLbl2').textContent = 'In Positions';
            document.getElementById('fundLocked').textContent = fmtUsd(d.marginUsed);
          } else {
            // Separate ledgers: perp free margin + spot USDC.
            document.getElementById('fundLbl1').textContent = 'Free Margin';
            document.getElementById('fundBalance').textContent = fmtUsd(d.withdrawable);
            document.getElementById('fundLbl2').textContent = 'Spot USDC';
            document.getElementById('fundLocked').textContent = fmtUsd(d.spotUsdc);
          }
          // Unified account: spot already usable + withdraws directly — no sweep button.
          document.getElementById('fundSweepBtn').style.display = d.unified ? 'none' : '';
          document.getElementById('fundUnifiedNote').style.display = d.unified ? '' : 'none';
        } catch (e) { document.getElementById('fundWallet').textContent = 'error'; }
      }
      function openFund(dir) {
        const amt = parseFloat(document.getElementById('fundAmount').value);
        if (!_fundInfo) { showToast('Funding info not loaded', 'err'); return; }
        if (!Number.isFinite(amt) || amt <= 0) { showToast('Enter an amount', 'err'); return; }
        const isDep = dir === 'deposit';
        if (isDep && amt < _fundInfo.minDeposit) { showToast('Minimum deposit $' + _fundInfo.minDeposit, 'err'); return; }
        if (!isDep && amt <= _fundInfo.withdrawFee) { showToast('Must exceed $' + _fundInfo.withdrawFee + ' fee', 'err'); return; }
        if (!isDep && amt > (_fundInfo.available ?? 0) + 1e-6) { showToast('Only ' + fmtUsd(_fundInfo.available) + ' available', 'err'); return; }
        document.getElementById('fundModalTitle').textContent = isDep ? 'Confirm deposit' : 'Confirm withdrawal';
        const short = _fundInfo.address.slice(0,6) + '…' + _fundInfo.address.slice(-4);
        const free = _fundInfo.withdrawable ?? 0;
        const sweepNote = (!isDep && !_fundInfo.unified && amt > free)
          ? '<br><br><span style="color:#d9fbfd">Note: ' + fmtUsd(Math.min(_fundInfo.spotUsdc ?? 0, amt - free)) + ' will be swept spot→perp first (extra signature).</span>'
          : '';
        document.getElementById('fundModalBody').innerHTML = isDep
          ? 'Transfer <strong>' + fmtUsd(amt) + ' USDC</strong> from ' + short + ' on Arbitrum to the Hyperliquid bridge.<br><br>This signs a real on-chain transaction and is irreversible. You pay Arbitrum gas.'
          : 'Withdraw <strong>' + fmtUsd(amt) + ' USDC</strong> from Hyperliquid to ' + short + ' on Arbitrum.<br><br>HL deducts a flat $1 fee — you receive <strong>' + fmtUsd(amt - _fundInfo.withdrawFee) + '</strong>. Irreversible, ~5 min to arrive.' + sweepNote;
        const btn = document.getElementById('fundModalConfirm');
        btn.textContent = isDep ? 'Deposit' : 'Withdraw';
        btn.onclick = () => confirmFund(dir, amt);
        document.getElementById('fundModal').classList.add('open');
      }
      function moveToPerp() {
        if (!_fundInfo) { showToast('Funding info not loaded', 'err'); return; }
        const spot = _fundInfo.spotUsdc ?? 0;
        let amt = parseFloat(document.getElementById('fundAmount').value);
        if (!Number.isFinite(amt) || amt <= 0) amt = spot; // blank = move all spot
        if (spot <= 0) { showToast('No spot USDC to move', 'err'); return; }
        if (amt > spot + 1e-6) { showToast('Only ' + fmtUsd(spot) + ' in spot', 'err'); return; }
        document.getElementById('fundModalTitle').textContent = 'Move spot → perp';
        document.getElementById('fundModalBody').innerHTML =
          'Move <strong>' + fmtUsd(amt) + ' USDC</strong> from spot into the perp account.<br><br>This makes it usable as trading margin for the bot. Stays on Hyperliquid (not a withdrawal).';
        const btn = document.getElementById('fundModalConfirm');
        btn.textContent = 'Move to Perp';
        btn.onclick = () => confirmSweep(amt);
        document.getElementById('fundModal').classList.add('open');
      }
      async function confirmSweep(amt) {
        const btn = document.getElementById('fundModalConfirm');
        btn.disabled = true; btn.textContent = 'Moving…';
        try {
          const d = await fetch('/api/hl/sweep', {
            method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ amount: amt, toPerp: true }),
          }).then(r => r.json());
          if (d.ok) {
            showToast('Moved ' + fmtUsd(amt) + ' to perp', 'ok');
            document.getElementById('fundModal').classList.remove('open');
            document.getElementById('fundAmount').value = '';
            setTimeout(loadFundingInfo, 1500);
          } else { showToast(d.error || 'Failed', 'err'); }
        } catch (e) { showToast(e.message || 'Failed', 'err'); }
        btn.disabled = false; btn.textContent = 'Move to Perp';
      }
      async function confirmFund(dir, amt) {
        const btn = document.getElementById('fundModalConfirm');
        btn.disabled = true; btn.textContent = 'Submitting…';
        try {
          const d = await fetch('/api/hl/' + dir, {
            method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ amount: amt }),
          }).then(r => r.json());
          if (d.ok) {
            showToast((dir === 'deposit' ? 'Deposit' : 'Withdrawal') + ' submitted' + (d.txHash ? ' · ' + d.txHash.slice(0,10) + '…' : ''), 'ok');
            document.getElementById('fundModal').classList.remove('open');
            document.getElementById('fundAmount').value = '';
            setTimeout(loadFundingInfo, 1500);
          } else {
            showToast(d.error || 'Failed', 'err');
          }
        } catch (e) { showToast(e.message || 'Failed', 'err'); }
        btn.disabled = false; btn.textContent = dir === 'deposit' ? 'Deposit' : 'Withdraw';
      }
      loadFundingInfo();
      // ── A limit order by hand on Kraken or Coinbase (exchange-orders.mjs). It then shows on the Orders tab. ──
      function limitOrder(exchange, asset) {
        const exchLabel = exchange === 'kraken' ? 'Kraken' : 'Coinbase';
        const lbl = 'font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.35rem;text-transform:uppercase;letter-spacing:0.05em';
        const inp = 'flex:1;min-width:0;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:6px;padding:0.5rem 0.75rem;color:#fafafa;font-size:0.9rem;outline:none';
        const mini = 'background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);border-radius:6px;color:rgba(255,255,255,0.6);padding:0.45rem 0.7rem;font-size:0.72rem;cursor:pointer;white-space:nowrap';
        const tab = 'flex:1;padding:0.4rem;border-radius:6px;border:1px solid;cursor:pointer;font-size:0.78rem';
        const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        const usd = n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 6 : 2 });
        const num = n => String(+Number(n).toFixed(8));
        let side = 'sell', info = null, seq = 0;
        const el = id => document.getElementById(id);
        const confirmBtn = el('openModalConfirm');
        el('openModalTitle').textContent = 'Limit order on ' + exchLabel;
        el('openModalBody').innerHTML =
          '<div style="display:flex;gap:0.5rem;margin-bottom:1rem"><button type="button" id="loSell" style="' + tab + '">Sell</button><button type="button" id="loBuy" style="' + tab + '">Buy</button></div>'
          + '<div style="margin-bottom:0.9rem"><label style="' + lbl + '">Asset</label><div style="display:flex;gap:0.5rem"><input id="loAsset" type="text" autocomplete="off" spellcheck="false" placeholder="e.g. BTC" value="' + esc(asset) + '" style="' + inp + ';text-transform:uppercase"' + (asset ? ' readonly' : '') + '></div></div>'
          + '<div style="margin-bottom:0.9rem"><label style="' + lbl + '">Amount <span id="loAmtUnit"></span></label><div style="display:flex;gap:0.5rem"><input id="loAmount" type="number" step="any" min="0" placeholder="0" style="' + inp + '"><button type="button" id="loMax" style="' + mini + '">Max</button></div><div id="loFree" style="font-size:0.68rem;color:rgba(255,255,255,0.35);margin-top:0.3rem">&nbsp;</div></div>'
          + '<div style="margin-bottom:0.9rem"><label style="' + lbl + '">Limit price (USD)</label><div style="display:flex;gap:0.5rem"><input id="loPrice" type="number" step="any" min="0" placeholder="0.00" style="' + inp + '"><button type="button" id="loMid" style="' + mini + '">Market</button></div><div id="loMarket" style="font-size:0.68rem;color:rgba(255,255,255,0.35);margin-top:0.3rem">&nbsp;</div></div>'
          + '<div id="loSum" style="font-size:0.82rem;color:rgba(255,255,255,0.6);min-height:2.6em"></div>'
          + '<p style="font-size:0.72rem;color:rgba(255,255,255,0.35);margin:0.6rem 0 0">The order rests on ' + exchLabel + ' until it fills or you cancel it. Edit or cancel it on the Orders tab. Nothing is borrowed.</p>';
        const paint = () => {
          const on = side === 'sell' ? 'loSell' : 'loBuy', off = side === 'sell' ? 'loBuy' : 'loSell', col = side === 'sell' ? '248,113,113' : '74,222,128';
          el(on).style.cssText = tab + ';background:rgba(' + col + ',0.12);color:rgb(' + col + ');border-color:rgba(' + col + ',0.35)';
          el(off).style.cssText = tab + ';background:none;color:rgba(255,255,255,0.4);border-color:rgba(255,255,255,0.1)';
          confirmBtn.className = side === 'sell' ? 'modal-confirm-red' : 'modal-confirm-green';
          const a = el('loAsset').value.trim().toUpperCase(), amt = parseFloat(el('loAmount').value), px = parseFloat(el('loPrice').value);
          el('loAmtUnit').textContent = a ? '(' + a + ')' : '';
          confirmBtn.textContent = 'Place ' + side + ' order';
          let why = '', sum = '', warn = '';
          if (!info) why = a ? 'Reading ' + exchLabel + '…' : 'Name the asset';
          else {
            el('loFree').textContent = side === 'sell' ? 'Free to sell: ' + num(info.base_free) + ' ' + info.asset : 'Free to spend: ' + usd(info.quote_free) + ' (' + info.quote_words + ')';
            el('loMarket').textContent = 'Market now: ' + usd(info.mid);
            if (!(amt > 0)) why = 'Enter an amount';
            else if (!(px > 0)) why = 'Enter a price';
            else {
              const total = amt * px, through = (side === 'buy' ? px / info.mid - 1 : 1 - px / info.mid) * 100;
              sum = (side === 'sell' ? 'You receive about ' : 'You pay about ') + '<strong>' + usd(total) + '</strong> before ' + exchLabel + "'s fee, if all of it fills.";
              if (side === 'sell' && amt > info.base_free * 1.000000001) why = 'More than is free';
              else if (side === 'buy' && total > info.quote_free * 1.000000001) why = 'More than the free dollars';
              else if (through > info.max_through_pct) { why = 'Price too far through the market'; warn = usd(px) + ' is ' + through.toFixed(1) + '% ' + (side === 'buy' ? 'above' : 'below') + ' the market. Refused: that fills at once at a bad price.'; }
              else if (through >= 0) warn = 'This price is at or through the market: the order fills at once, like a market order.';
              else sum += ' <span style="color:rgba(255,255,255,0.4)">' + (-through).toFixed(1) + '% ' + (side === 'buy' ? 'below' : 'above') + ' the market.</span>';
            }
            if (info.dry_run) why = 'Dry-run mode: nothing is placed';
          }
          el('loSum').innerHTML = sum + (warn ? '<div style="color:#d9fbfd;margin-top:0.3rem">' + warn + '</div>' : '');
          confirmBtn.disabled = !!why;
          if (why) confirmBtn.textContent = why;
        };
        const load = async () => {
          const a = el('loAsset').value.trim().toUpperCase(), mine = ++seq;
          info = null; el('loFree').innerHTML = '&nbsp;'; el('loMarket').innerHTML = '&nbsp;'; paint();
          if (!/^[A-Z0-9]{2,12}$/.test(a)) return;
          const d = await fetch('/api/limit-order/info?exchange=' + exchange + '&asset=' + encodeURIComponent(a)).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
          if (mine !== seq || !el('loAsset')) return;
          if (!d.ok) { el('loSum').innerHTML = '<span style="color:#f87171">' + esc(d.error || 'Could not read ' + exchLabel) + '</span>'; confirmBtn.disabled = true; confirmBtn.textContent = 'Not available'; return; }
          info = d; paint();
        };
        el('loSell').onclick = () => { side = 'sell'; paint(); };
        el('loBuy').onclick = () => { side = 'buy'; paint(); };
        el('loAmount').oninput = paint; el('loPrice').oninput = paint;
        let t = null;
        el('loAsset').oninput = () => { clearTimeout(t); t = setTimeout(load, 400); };
        el('loMid').onclick = () => { if (info) { el('loPrice').value = info.mid; paint(); } };
        el('loMax').onclick = () => {
          if (!info) return;
          const px = parseFloat(el('loPrice').value);
          // A purchase leaves a little for the exchange's fee, which is taken from the dollars.
          el('loAmount').value = side === 'sell' ? num(info.base_free) : px > 0 ? num(Math.floor(info.quote_free * 0.99 / px * 1e8) / 1e8) : '';
          paint();
        };
        confirmBtn.onclick = async () => {
          const body = { exchange, asset: info.asset, side, amount: parseFloat(el('loAmount').value), price: parseFloat(el('loPrice').value), confirm: 'PLACE' };
          confirmBtn.disabled = true; confirmBtn.textContent = 'Placing…';
          const d = await fetch('/api/limit-order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
          if (!d.ok) { el('loSum').innerHTML = '<span style="color:#f87171">' + esc(d.error || 'Failed') + '</span>'; confirmBtn.disabled = false; confirmBtn.textContent = 'Place ' + side + ' order'; return; }
          el('openModal').classList.remove('open');
          showToast(d.immediate ? 'Order placed. It was at the market, so it should fill at once.' : 'Order placed. It is on the Orders tab.', 'ok');
          try { sessionStorage.setItem('ptab', 'orders'); } catch (e) {}
          setTimeout(() => location.reload(), 1200);
        };
        paint();
        el('openModal').classList.add('open');
        if (asset) load(); else el('loAsset').focus();
      }
      // After placing an order the page reloads on the Orders tab, once.
      try { if (sessionStorage.getItem('ptab')) { const t = sessionStorage.getItem('ptab'); sessionStorage.removeItem('ptab'); setTimeout(() => switchPTab(t), 0); } } catch (e) {}

      function sellForUsdc(exchange, asset, maxAmount, btn) {
        const exchLabel = exchange === 'kraken' ? 'Kraken' : 'Coinbase';
        document.getElementById('openModalTitle').textContent = 'Sell ' + asset + ' → USDC';
        document.getElementById('openModalBody').innerHTML =
          '<div style="margin-bottom:1rem">' +
            '<label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.35rem;text-transform:uppercase;letter-spacing:0.05em">Amount (' + asset + ')</label>' +
            '<div style="display:flex;gap:0.5rem;align-items:center">' +
              '<input id="sellAmount" type="number" step="any" min="0" max="' + maxAmount + '" value="' + maxAmount.toFixed(6) + '" style="flex:1;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:6px;padding:0.5rem 0.75rem;color:#fafafa;font-size:0.9rem;outline:none" />' +
              '<button type="button" onclick="this.previousElementSibling.value=this.dataset.max" data-max="' + maxAmount.toFixed(6) + '" style="background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);border-radius:6px;color:rgba(255,255,255,0.45);font-size:0.72rem;padding:0.4rem 0.65rem;cursor:pointer;white-space:nowrap">Max</button>' +
            '</div>' +
            '<div style="font-size:0.68rem;color:rgba(255,255,255,0.3);margin-top:0.3rem">Available: ' + maxAmount.toFixed(6) + ' ' + asset + ' on ' + exchLabel + '</div>' +
          '</div>' +
          '<p style="font-size:0.78rem;color:rgba(255,255,255,0.4)">Market order — fills at current bid price.</p>';
        const confirmBtn = document.getElementById('openModalConfirm');
        confirmBtn.textContent = 'Sell ' + asset;
        confirmBtn.className = 'modal-confirm-red';
        confirmBtn.onclick = async () => {
          const sellAmt = parseFloat(document.getElementById('sellAmount')?.value);
          if (!sellAmt || sellAmt <= 0) { alert('Enter a valid amount.'); return; }
          if (sellAmt > maxAmount) { alert('Amount exceeds available balance.'); return; }
          confirmBtn.textContent = 'Selling…'; confirmBtn.disabled = true;
          document.getElementById('openModal').classList.remove('open');
          btn.textContent = 'Selling…'; btn.disabled = true;
          const res = await fetch('/api/sell-for-usdc', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ exchange, asset, amount: sellAmt }) });
          const d = await res.json();
          if (d.ok) { btn.textContent = '✓'; btn.style.color = '#4ade80'; setTimeout(() => location.reload(), 1500); }
          else { btn.disabled = false; btn.textContent = '→ USDC'; alert('Error: ' + d.error); }
          confirmBtn.disabled = false;
        };
        document.getElementById('openModal').classList.add('open');
      }
      function showEditOrderModal(exchange, orderId, asset, side, size, limitPrice, duration) {
        document.getElementById('editOrderTitle').textContent = 'Edit ' + asset + ' Order (' + exchange + ')';
        document.getElementById('editOrderExchange').value = exchange;
        document.getElementById('editOrderOrderId').value = orderId;
        document.getElementById('editOrderAsset').value = asset;
        document.getElementById('editOrderSide').value = side;
        document.getElementById('editOrderSize').value = size;
        document.getElementById('editOrderPrice').value = limitPrice;
        document.getElementById('editOrderDuration').value = duration || '';
        document.getElementById('editOrderModal').style.display = 'flex';
      }

      function cancelOrder(exchange, orderId, asset, btn) {
        const modal = document.getElementById('toggleModal');
        document.getElementById('modalTitle').textContent = 'Cancel Order';
        document.getElementById('modalBody').innerHTML = 'Cancel <strong>' + asset + '</strong> limit order on <strong>' + exchange + '</strong>?';
        const confirmBtn = document.getElementById('modalConfirm');
        confirmBtn.textContent = 'Cancel Order';
        confirmBtn.className = 'modal-confirm-red';
        confirmBtn.onclick = async () => {
          confirmBtn.textContent = 'Cancelling…'; confirmBtn.disabled = true;
          modal.classList.remove('open');
          btn.textContent = 'Cancelling…'; btn.disabled = true;
          try {
            const res = await fetch('/api/cancel-order', {
              method: 'POST',
              headers: {'Content-Type':'application/json'},
              body: JSON.stringify({ exchange, orderId, asset })
            });
            const d = await res.json();
            if (d.ok) { showToast('Order cancelled', 'ok'); setTimeout(() => location.reload(), 1000); }
            else { showToast(d.error || 'Cancel failed', 'err'); btn.textContent = 'Cancel'; btn.disabled = false; }
          } catch (e) {
            showToast(e.message, 'err'); btn.textContent = 'Cancel'; btn.disabled = false;
          }
          confirmBtn.disabled = false;
        };
        modal.classList.add('open');
      }
      async function submitEditOrder() {
        const btn = document.getElementById('editOrderSubmitBtn');
        const exchange = document.getElementById('editOrderExchange').value;
        const orderId = document.getElementById('editOrderOrderId').value;
        const asset = document.getElementById('editOrderAsset').value;
        const side = document.getElementById('editOrderSide').value;
        const size = parseFloat(document.getElementById('editOrderSize').value);
        const limitPrice = parseFloat(document.getElementById('editOrderPrice').value);
        const duration = document.getElementById('editOrderDuration').value || undefined;

        btn.textContent = 'Updating...'; btn.disabled = true;
        try {
          const res = await fetch('/api/edit-order', {
            method: 'POST',
            headers: {'Content-Type':'application/json'},
            body: JSON.stringify({ exchange, orderId, asset, side, size, limitPrice, duration })
          });
          const d = await res.json();
          if (d.ok) {
            document.getElementById('editOrderModal').style.display = 'none';
            showToast('Order updated', 'ok');
            setTimeout(() => location.reload(), 1000);
          } else {
            showToast(d.error || 'Update failed', 'err');
            btn.textContent = 'Update Order'; btn.disabled = false;
          }
        } catch (e) {
          showToast(e.message, 'err');
          btn.textContent = 'Update Order'; btn.disabled = false;
        }
      }
    </script>
    ${money.dialogs}
    ${schwab?.isAuthorized() ? sp.schwabDialog() : ""}
    ${ms.footer(hlAvailable)}
  `, "portfolio");
}

// Strategies and what they hold: two tabs of one page
function strategyTabs(active) {
  const tab = (key, label, href) => `<a href="${href}" style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;text-decoration:none;${key === active ? "background:#A8F1F7;color:#000" : "color:rgba(255,255,255,0.5)"}">${label}</a>`;
  return `<div style="display:inline-flex;gap:0.25rem;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:0.2rem;margin-bottom:1.25rem">
    ${tab("strategies", "Strategies", "/strategies")}${tab("positions", "Positions", "/strategies?tab=positions")}</div>`;
}

async function positionsPage() {
  let hlData = null, hlSpotData = null, alpacaPositions = [];

  try {
    // Only the address is used below. For a trading-only key it is the account's.
    const _hlAddr = await tradingHlAddress();
    const wallet = _hlAddr ? { address: _hlAddr } : null;
    if (wallet) {
      const hlFetch = (type) => fetch("https://api.hyperliquid.xyz/info", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, user: wallet.address }),
      }).then(r => r.json()).catch(() => null);
      [hlData, hlSpotData] = await Promise.all([
        hlFetch("clearinghouseState"),
        hlFetch("spotClearinghouseState"),
      ]);
    }
  } catch {}

  if (process.env.ALPACA_API_KEY && process.env.ALPACA_API_SECRET) {
    try {
      const { AlpacaExchange } = await import("./exchanges/alpaca.mjs");
      const alp = new AlpacaExchange(process.env.ALPACA_API_KEY, process.env.ALPACA_API_SECRET, process.env.ALPACA_PAPER === "true");
      alpacaPositions = await alp._request("GET", "/v2/positions") ?? [];
    } catch (e) {
      console.error("[dashboard] Alpaca positions fetch error:", e.message);
    }
  }

  const hlPositions = (hlData?.assetPositions ?? []).filter(p => parseFloat(p.position?.szi ?? "0") !== 0);

  // What strategies hold on chain (a Uniswap strategy, an Accumulate plan): the ledger of what each one bought.
  let uniHoldings = [];
  try { uniHoldings = await (await import("./exchanges/uniswap.mjs")).uniswapHoldings(); }
  catch (e) { console.error("[dashboard] Uniswap holdings:", e.message); }

  // Spot balances: exclude USDC and truly negligible amounts (<$0.01)
  const hlSpotBalances = (hlSpotData?.balances ?? []).filter(b =>
    b.coin !== "USDC" && parseFloat(b.total ?? "0") > 0 && parseFloat(b.entryNtl ?? "0") >= 0.01
  );
  // Fetch mid prices and entry prices for spot holdings
  const { getMidPrice: hlGetMid } = await import("./hyperliquid.mjs").catch(() => ({}));
  const { getLastEntry } = await import("./db.mjs");
  const spotEntries = {}, spotMids = {};
  await Promise.all(hlSpotBalances.map(async b => {
    try { spotMids[b.coin] = await hlGetMid(b.coin); } catch {}
    const entry = getLastEntry(b.coin);
    if (entry) spotEntries[b.coin] = entry;
  }));

  const allRows = [
    ...uniHoldings.map(h => {
      const money = (n, d = 2) => "$" + n.toLocaleString(undefined, { maximumFractionDigits: d });
      const pnlCell = h.pnl != null
        ? `<span class="${h.pnl >= 0 ? "green" : "red"}">${h.pnl >= 0 ? "+" : "−"}$${Math.abs(h.pnl).toFixed(2)}</span>`
        : `<span style="color:rgba(255,255,255,0.35)">—</span>`;
      return `<tr>
        <td style="color:rgba(255,255,255,0.4);font-size:0.78rem">Uniswap (${escHtml(h.chain)})<br>${escHtml(h.strategy_name ?? "a removed strategy")}</td>
        <td><strong>${escHtml(h.symbol)}</strong></td>
        <td><span class="pos-long">▲ LONG</span></td>
        <td>${+h.amount.toPrecision(6)}${h.moved ? ' <span style="color:rgba(255,255,255,0.3);font-size:0.7rem" title="The strategy bought more than the wallet now holds: some was moved away">(less than bought)</span>' : ""}${h.pending ? ' <span style="color:#d9fbfd;font-size:0.7rem">a swap is not yet seen</span>' : ""}</td>
        <td>${h.entry > 0 ? money(h.entry, h.entry < 10 ? 4 : 2) : "—"}</td>
        <td>${pnlCell}</td>
        <td>${h.value != null ? money(h.value) : '<span style="color:rgba(255,255,255,0.35)" title="The price could not be read">no price</span>'}</td>
        <td class="red">—</td>
        <td style="color:rgba(255,255,255,0.35);font-size:0.72rem">Bought and sold by its strategy</td>
      </tr>`;
    }),
    ...hlSpotBalances.map(b => {
      const size = parseFloat(b.total);
      const mid = spotMids[b.coin] ?? 0;
      const entry = spotEntries[b.coin];
      const entryPx = entry?.price ?? 0;
      const leverage = entry?.leverage ?? 1;
      const value = (size * mid).toFixed(2);
      const pnl = entryPx > 0 && mid > 0 ? ((mid - entryPx) * size * leverage) : null;
      const pnlCell = pnl !== null
        ? `<span class="${pnl >= 0 ? "green" : "red"}">${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}</span>`
        : `<span style="color:rgba(255,255,255,0.35)">—</span>`;
      const label = leverage > 1 ? `Hyperliquid Spot ${leverage}x` : "Hyperliquid Spot";
      const isDust = parseFloat(b.entryNtl ?? "0") < 1.0;
      const closeBtn = isDust
        ? `<span style="color:rgba(255,255,255,0.25);font-size:0.75rem">dust</span>`
        : `<div style="display:flex;gap:0.4rem"><button class="btn btn-green" onclick="addToPos(this, '${b.coin}', 'hyperliquid', 'buy')" title="Add to position">+</button><button class="btn btn-red" onclick="closePos(this, '${b.coin}', 'hyperliquid')">Force Exit</button></div>`;
      return `<tr>
        <td style="color:rgba(255,255,255,0.4);font-size:0.78rem">${label}</td>
        <td><strong>${b.coin}</strong></td>
        <td><span class="pos-long">▲ LONG</span></td>
        <td>${size}${isDust ? ' <span style="color:rgba(255,255,255,0.3);font-size:0.7rem">(dust)</span>' : ""}</td>
        <td>$${entryPx > 0 ? entryPx.toLocaleString(undefined, {maximumFractionDigits: 4}) : "—"}</td>
        <td>${pnlCell}</td>
        <td>$${value}</td>
        <td class="red">—</td>
        <td>${closeBtn}</td>
      </tr>`;
    }),
    ...hlPositions.map(p => {
      const pos = p.position;
      const size = parseFloat(pos.szi);
      const isLong = size > 0;
      const pnl = parseFloat(pos.unrealizedPnl ?? "0");
      const liqPx = parseFloat(pos.liquidationPx ?? "0");
      return `<tr>
        <td style="color:rgba(255,255,255,0.4);font-size:0.78rem">Hyperliquid</td>
        <td><strong>${pos.coin}</strong></td>
        <td><span class="${isLong ? "pos-long" : "pos-short"}">${isLong ? "▲ LONG" : "▼ SHORT"}</span></td>
        <td>${Math.abs(size)}</td>
        <td>$${parseFloat(pos.entryPx ?? "0").toLocaleString(undefined, {maximumFractionDigits: 2})}</td>
        <td class="${pnl >= 0 ? "green" : "red"}">${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}</td>
        <td>$${parseFloat(pos.positionValue ?? "0").toFixed(2)}</td>
        <td class="red">${liqPx > 0 ? "$" + liqPx.toLocaleString(undefined, {maximumFractionDigits: 2}) : "—"}</td>
        <td><div style="display:flex;gap:0.4rem"><button class="btn btn-${isLong ? "green" : "red"}" onclick="addToPos(this, '${pos.coin}', 'hyperliquid', '${isLong ? "buy" : "sell"}', ${pos.leverage?.value ?? 1})" title="Add to position">+</button><button class="btn btn-red" onclick="closePos(this, '${pos.coin}', 'hyperliquid')">Force Exit</button></div></td>
      </tr>`;
    }),
    ...alpacaPositions.map(p => {
      const qty = parseFloat(p.qty ?? "0");
      const isLong = p.side === "long" || qty > 0;
      const pnl = parseFloat(p.unrealized_pl ?? "0");
      const entryPx = parseFloat(p.avg_entry_price ?? "0");
      const mktVal = parseFloat(p.market_value ?? "0");
      const label = `Alpaca${process.env.ALPACA_PAPER === "true" ? " (paper)" : ""}`;
      return `<tr>
        <td style="color:rgba(255,255,255,0.4);font-size:0.78rem">${label}</td>
        <td><strong>${p.symbol}</strong></td>
        <td><span class="${isLong ? "pos-long" : "pos-short"}">${isLong ? "▲ LONG" : "▼ SHORT"}</span></td>
        <td>${Math.abs(qty)}</td>
        <td>$${entryPx.toLocaleString(undefined, {maximumFractionDigits: 4})}</td>
        <td class="${pnl >= 0 ? "green" : "red"}">${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}</td>
        <td>$${mktVal.toFixed(2)}</td>
        <td class="red">—</td>
        <td><div style="display:flex;gap:0.4rem"><button class="btn btn-${isLong ? "green" : "red"}" onclick="addToPos(this, '${p.symbol}', 'alpaca', '${isLong ? "buy" : "sell"}')" title="Add to position">+</button><button class="btn btn-red" onclick="closePos(this, '${p.symbol}', 'alpaca')">Force Exit</button></div></td>
      </tr>`;
    }),
  ];

  const tbody = allRows.length
    ? allRows.join("")
    : `<tr><td colspan="9" style="color:rgba(255,255,255,0.25);font-style:italic;text-align:center;padding:1.5rem">No open positions</td></tr>`;

  return shell("Strategies", `
    ${strategyTabs("positions")}
    ${!PRIVATE_KEY ? '<p style="color:#f87171;margin-bottom:1rem">No trading wallet yet. Add one and choose it in <a href="/settings#hl">Settings → DeFi Wallet</a>.</p>' : ""}
    <div class="card">
      <table>
        <thead><tr><th>Exchange</th><th>Asset</th><th>Side</th><th>Size</th><th>Entry</th><th>Unrealized P&L</th><th>Value</th><th>Liq. Price</th><th></th></tr></thead>
        <tbody>${tbody}</tbody>
      </table>
    </div>
    <p class="hint">Auto-refreshes every 30s · <a href="/strategies?tab=positions">Refresh now</a></p>
    <script>
      setTimeout(() => location.reload(), 30000);
      function addToPos(btn, asset, exchange, side, leverage) {
        leverage = leverage || 1;
        const dirLabel = side === 'buy' ? 'Long' : 'Short';
        const levNote = leverage > 1 ? ' <span style="color:rgba(255,255,255,0.35);font-size:0.78em">(' + leverage + 'x leverage — notional = margin × ' + leverage + ')</span>' : '';
        document.getElementById('openModalTitle').textContent = 'Add to ' + dirLabel + ' — ' + asset;
        document.getElementById('openModalBody').innerHTML =
          '<p style="font-size:0.82rem;color:rgba(255,255,255,0.55);margin:0 0 1rem">Place an additional <strong>' + dirLabel + '</strong> market order on <strong>' + asset + '</strong>.</p>' +
          '<label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.35rem;text-transform:uppercase;letter-spacing:0.05em">Margin (USD)' + levNote + '</label>' +
          '<input id="addPosUsd" type="number" step="any" min="1" placeholder="e.g. 50" style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:6px;padding:0.5rem 0.75rem;color:#fafafa;font-size:0.9rem;outline:none">' +
          (leverage > 1 ? '<div id="addPosNotional" style="font-size:0.75rem;color:rgba(255,255,255,0.35);margin-top:0.4rem"></div>' : '');
        if (leverage > 1) {
          document.getElementById('addPosUsd').addEventListener('input', function() {
            const v = parseFloat(this.value);
            const el = document.getElementById('addPosNotional');
            if (el) el.textContent = v > 0 ? '= $' + (v * leverage).toLocaleString('en-US', {minimumFractionDigits:2,maximumFractionDigits:2}) + ' notional' : '';
          });
        }
        const confirmBtn = document.getElementById('openModalConfirm');
        confirmBtn.textContent = 'Add ' + dirLabel;
        confirmBtn.className = side === 'buy' ? 'modal-confirm-green' : 'modal-confirm-red';
        confirmBtn.onclick = async () => {
          const marginUsd = parseFloat(document.getElementById('addPosUsd').value);
          if (!marginUsd || marginUsd <= 0) { showToast('Enter a valid margin amount.', 'err'); return; }
          confirmBtn.textContent = 'Placing…'; confirmBtn.disabled = true;
          document.getElementById('openModal').classList.remove('open');
          btn.textContent = '…'; btn.disabled = true;
          try {
            const res = await fetch('/api/add-to-position', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ asset, exchange, side, sizeUsd: marginUsd, leverage }) });
            const d = await res.json();
            if (d.ok) { btn.textContent = '✓'; setTimeout(() => location.reload(), 1500); }
            else { btn.disabled = false; btn.textContent = '+'; showToast('Error: ' + d.error, 'err'); }
          } catch { btn.disabled = false; btn.textContent = '+'; }
          confirmBtn.disabled = false;
        };
        document.getElementById('openModal').classList.add('open');
        setTimeout(() => document.getElementById('addPosUsd')?.focus(), 100);
      }
      function closePos(btn, asset, exchange) {
        const exchLabel = exchange === 'alpaca' ? 'Alpaca' : exchange === 'kraken' ? 'Kraken' : exchange === 'coinbase' ? 'Coinbase' : 'Hyperliquid';
        document.getElementById('openModalTitle').textContent = 'Force Exit — ' + asset;
        document.getElementById('openModalBody').innerHTML =
          '<p>This will immediately close the <strong>' + asset + '</strong> position on <strong>' + exchLabel + '</strong> at market price.</p>';
        const confirmBtn = document.getElementById('openModalConfirm');
        confirmBtn.textContent = 'Force Exit';
        confirmBtn.className = 'modal-confirm-red';
        confirmBtn.onclick = async () => {
          confirmBtn.textContent = 'Closing…';
          confirmBtn.disabled = true;
          document.getElementById('openModal').classList.remove('open');
          btn.textContent = 'Closing…'; btn.disabled = true;
          const res = await fetch('/api/close', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({asset, exchange}) });
          const d = await res.json();
          if (d.ok) { btn.textContent = 'Closed ✓'; btn.style.color='#4ade80'; setTimeout(()=>location.reload(),1500); }
          else { btn.textContent = 'Error'; btn.disabled = false; alert(d.error); }
          confirmBtn.disabled = false;
        };
        document.getElementById('openModal').classList.add('open');
      }
    </script>
  `, "strategies");
}

function tvSymbol(symbol, exchange = "hyperliquid") {
  const base = symbol.replace(/-USD$/i, "").replace(/\/USD$/i, "").toUpperCase();
  // Kraken and Coinbase: route directly to their TradingView data feed
  if (exchange === "kraken") {
    const krakenBase = base === "BTC" ? "XBT" : base;
    return `KRAKEN:${krakenBase}USD`;
  }
  if (exchange === "coinbase") return `COINBASE:${base}USD`;
  // Hyperliquid / Alpaca crypto: Binance USDT pairs; Alpaca stocks: exchange-specific
  const crypto = { BTC:"BINANCE:BTCUSDT",ETH:"BINANCE:ETHUSDT",SOL:"BINANCE:SOLUSDT",BNB:"BINANCE:BNBUSDT",XRP:"BINANCE:XRPUSDT",ADA:"BINANCE:ADAUSDT",AVAX:"BINANCE:AVAXUSDT",DOGE:"BINANCE:DOGEUSDT",LINK:"BINANCE:LINKUSDT",DOT:"BINANCE:DOTUSDT",MATIC:"BINANCE:MATICUSDT",POL:"BINANCE:POLUSDT",UNI:"BINANCE:UNIUSDT",ATOM:"BINANCE:ATOMUSDT",LTC:"BINANCE:LTCUSDT",SHIB:"BINANCE:SHIBUSDT",TRX:"BINANCE:TRXUSDT",SUI:"BINANCE:SUIUSDT",APT:"BINANCE:APTUSDT",INJ:"BINANCE:INJUSDT",NEAR:"BINANCE:NEARUSDT",ARB:"BINANCE:ARBUSDT",OP:"BINANCE:OPUSDT",WIF:"BINANCE:WIFUSDT",PEPE:"BINANCE:PEPEUSDT",BONK:"BINANCE:BONKUSDT",AKT:"BINANCE:AKTUSDT",ZEC:"BINANCE:ZECUSDT",TON:"BINANCE:TONUSDT",SEI:"BINANCE:SEIUSDT",TIA:"BINANCE:TIAUSDT",JUP:"BINANCE:JUPUSDT",FIL:"BINANCE:FILUSDT",ICP:"BINANCE:ICPUSDT",HBAR:"BINANCE:HBARUSDT",VET:"BINANCE:VETUSDT",ALGO:"BINANCE:ALGOUSDT",XLM:"BINANCE:XLMUSDT",XMR:"BINANCE:XMRUSDT",ETC:"BINANCE:ETCUSDT",BCH:"BINANCE:BCHUSDT",AAVE:"BINANCE:AAVEUSDT",CRV:"BINANCE:CRVUSDT",MKR:"BINANCE:MKRUSDT",SNX:"BINANCE:SNXUSDT",LDO:"BINANCE:LDOUSDT",WBTC:"BINANCE:WBTCUSDT",RETH:"RETHUSD",STETH:"STETHUSD",VVV:"VVVUSD",VULT:"VULTUSD" };
  const stocks = { SPY:"AMEX:SPY",QQQ:"NASDAQ:QQQ",IWM:"AMEX:IWM",GLD:"AMEX:GLD",AAPL:"NASDAQ:AAPL",TSLA:"NASDAQ:TSLA",NVDA:"NASDAQ:NVDA",MSFT:"NASDAQ:MSFT",AMZN:"NASDAQ:AMZN",GOOGL:"NASDAQ:GOOGL" };
  return crypto[base] || stocks[base] || base;
}

// What fetching signals has cost, and the USDC left to pay with. Shown under the strategies.
async function signalSpendHtml() {
  const fetchesToday = countFetchesToday();
  const fetchesTotal = countFetchesTotal();
  const { address: x402Addr } = await resolveTradingSigner();
  const networkUsdc = x402Addr ? await getNetworkUsdcBalance(x402Addr) : null;
  const payNetwork = getPaymentNetwork();
  const payNetworkLabel = X402_NETWORKS[payNetwork]?.label ?? payNetwork;
  return `
    <p class="section-label" style="margin-top:2rem">x402 Signal Spend · <span style="color:rgba(255,255,255,0.35);font-size:0.65rem;text-transform:none;letter-spacing:0">${payNetworkLabel}</span></p>
    <div class="stat-row">
      <div class="stat"><div class="label">Today's Fetches</div><div class="value">${fetchesToday.total.toLocaleString()}</div></div>
      <div class="stat"><div class="label">Today's Spend</div><div class="value cyan">$${fetchesToday.spend.toFixed(3)}</div></div>
      <div class="stat"><div class="label">All-Time Fetches</div><div class="value" style="font-size:0.95rem">${fetchesTotal.total.toLocaleString()}</div></div>
      <div class="stat"><div class="label">All-Time Spend</div><div class="value" style="font-size:0.95rem">$${fetchesTotal.spend.toFixed(2)}</div></div>
      <div class="stat"><div class="label">${payNetworkLabel} USDC</div><div class="value ${networkUsdc !== null && networkUsdc < 0.05 ? "red" : "cyan"}">${networkUsdc !== null ? "$" + networkUsdc.toFixed(4) : "—"}</div></div>
    </div>
    ${networkUsdc !== null && networkUsdc < 0.05 ? `<p style="font-size:0.78rem;color:#f87171;margin-bottom:1.5rem">Low ${payNetworkLabel} USDC — top up to continue fetching signals.</p>` : ""}`;
}

// The older vault's THORChain address, read once for installs that imported it before the app asked for it
let thorAddressTried = false;
async function fillVaultThorAddress() {
  if (thorAddressTried || getEnvValue("VAULT_THOR_ADDRESS") || !getEnvValue("VAULT_ADDRESS") || !vaultPassword()) return;
  thorAddressTried = true;
  try {
    const st = await (await import("./vultisig-vault.mjs")).vaultStatus(vaultPassword());
    if (st.thorAddress && st.address?.toLowerCase() === getEnvValue("VAULT_ADDRESS").toLowerCase()) writeEnvValues({ VAULT_THOR_ADDRESS: st.thorAddress });
  } catch (e) { console.error("[dashboard] vault THORChain address:", e.message); }
}

async function strategiesPage() {
  const user = await getAgentSignalUser();
  const isAlpha = user?.valid && user.tier === "alpha";
  const strategies = getStrategies();
  // Which agentsignal.app account each strategy belongs to, as last seen by a
  // review (no network call here; run a review to fill or refresh it).
  const { getLatestReview } = await import("./db.mjs");
  const ownerOf = id => { try { return getLatestReview(id)?.facts?.owner ?? null; } catch { return null; } };

  const cards = strategies.length
    ? strategies.map(s => {
        const latest = getLatestSignal(s.id);
        const sig = latest?.signal ?? "—";
        const sigClass = sig === "LONG" ? "badge-long" : sig === "SHORT" ? "badge-short" : "badge-flat";

        // Position status: infer from last trade + signal flip detection
        const isScalper = s.risk_mode === "scalp";
        const sigHistory = getSignalHistory(s.id, 2);
        const prevSig = sigHistory[1]?.signal ?? null;
        const flipped = prevSig !== null && prevSig !== sig;
        const lastTrades = getTradeHistory(s.id, 1);
        const lastAction = lastTrades[0]?.action ?? null;
        const planBuy = !!lastAction && /^ACCUMULATE (DIP )?BUY\b/.test(lastAction);
        const posOpen = lastAction && (lastAction.startsWith("ENTERED") || lastAction.startsWith("SHORTED") || planBuy);
        const posLong = posOpen && (planBuy || (lastAction.startsWith("ENTERED") && !lastAction.startsWith("ENTERED SHORT")));
        // scalpers enter whenever signal is directional + no position (no flip required)
        const willEnter = flipped || isScalper;
        let nextBadge = "";
        if (sig === "LONG") {
          if (posOpen && posLong)        nextBadge = `<span style="font-size:0.68rem;background:rgba(74,222,128,0.12);color:#4ade80;border:1px solid rgba(74,222,128,0.3);border-radius:4px;padding:0.1rem 0.45rem">● long</span>`;
          else if (!posOpen && willEnter)nextBadge = `<span style="font-size:0.68rem;background:rgba(74,222,128,0.08);color:#86efac;border:1px solid rgba(74,222,128,0.2);border-radius:4px;padding:0.1rem 0.45rem">↑ entering</span>`;
          else if (!posOpen)             nextBadge = `<span style="font-size:0.68rem;background:rgba(255,255,255,0.04);color:rgba(255,255,255,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:4px;padding:0.1rem 0.45rem">long / no pos</span>`;
        } else if (sig === "SHORT") {
          if (posOpen && !posLong)       nextBadge = `<span style="font-size:0.68rem;background:rgba(248,113,113,0.12);color:#f87171;border:1px solid rgba(248,113,113,0.3);border-radius:4px;padding:0.1rem 0.45rem">● short</span>`;
          else if (!posOpen && willEnter)nextBadge = `<span style="font-size:0.68rem;background:rgba(248,113,113,0.08);color:#fca5a5;border:1px solid rgba(248,113,113,0.2);border-radius:4px;padding:0.1rem 0.45rem">↓ entering</span>`;
          else if (!posOpen)             nextBadge = `<span style="font-size:0.68rem;background:rgba(255,255,255,0.04);color:rgba(255,255,255,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:4px;padding:0.1rem 0.45rem">short / no pos</span>`;
        } else if (sig === "FLAT") {
          // Scalpers: stored FLAT may mean "entry criteria not met" not "exit criteria met"
          // Exit is re-evaluated live at runtime — show holding if position open
          if (posOpen && isScalper && posLong)  nextBadge = `<span style="font-size:0.68rem;background:rgba(74,222,128,0.12);color:#4ade80;border:1px solid rgba(74,222,128,0.3);border-radius:4px;padding:0.1rem 0.45rem">● long</span>`;
          else if (posOpen && isScalper)        nextBadge = `<span style="font-size:0.68rem;background:rgba(248,113,113,0.12);color:#f87171;border:1px solid rgba(248,113,113,0.3);border-radius:4px;padding:0.1rem 0.45rem">● short</span>`;
          else if (posOpen)                     nextBadge = `<span style="font-size:0.68rem;background:rgba(217,251,253,0.1);color:#d9fbfd;border:1px solid rgba(217,251,253,0.25);border-radius:4px;padding:0.1rem 0.45rem">↙ closing</span>`;
          else                                  nextBadge = `<span style="font-size:0.68rem;background:rgba(255,255,255,0.04);color:rgba(255,255,255,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:4px;padding:0.1rem 0.45rem">○ flat</span>`;
        }

        const size = s.position_size_usd ? "$" + s.position_size_usd : "$" + (process.env.HL_POSITION_SIZE_USD ?? 10) + " (default)";
        const tv = tvSymbol(s.symbol, s.exchange);
        const sdJson = JSON.stringify(s).replace(/"/g, '&quot;');
        const subExpired = s.subscription_period && s.subscription_expires_at && new Date(s.subscription_expires_at) <= new Date();
        const subValid   = s.subscription_period && s.subscription_expires_at && new Date(s.subscription_expires_at) > new Date();
        const subBadge   = isAlpha
          ? `<span style="font-size:0.7rem;background:rgba(217,251,253,0.1);color:#d9fbfd;border:1px solid rgba(217,251,253,0.25);border-radius:4px;padding:0.1rem 0.4rem">Alpha</span>`
          : subExpired
          ? `<span style="font-size:0.7rem;background:rgba(217,251,253,0.15);color:#d9fbfd;border:1px solid rgba(217,251,253,0.35);border-radius:4px;padding:0.1rem 0.4rem">Sub expired</span>`
          : subValid
          ? `<span style="font-size:0.7rem;background:rgba(111,219,230,0.1);color:#6fdbe6;border:1px solid rgba(111,219,230,0.25);border-radius:4px;padding:0.1rem 0.4rem">Sub until ${new Date(s.subscription_expires_at).toLocaleDateString()}</span>`
          : `<span style="font-size:0.7rem;background:rgba(255,255,255,0.05);color:rgba(255,255,255,0.3);border:1px solid rgba(255,255,255,0.1);border-radius:4px;padding:0.1rem 0.4rem">per-call</span>`;
        return `
        <div class="acc-item" id="acc-${s.id}">
          <div class="acc-header" onclick="toggleAcc('${s.id}', event)">
            <svg class="acc-chevron" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
            <div style="flex:1;min-width:0">
              <div style="display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap">
                <strong style="font-size:0.95rem">${s.name}</strong>
                <span class="cyan" style="font-size:0.8rem">${s.symbol}</span>
                ${sig !== "—" ? `<span class="${sigClass}">${sig}</span>` : ""}
                ${nextBadge}
                ${s.active ? `<span class="badge-active">● AUTO</span>` : `<span class="badge-inactive">○ INACTIVE</span>`}
                ${subBadge}
              </div>
              <div style="margin-top:0.3rem;font-size:0.72rem;color:rgba(255,255,255,0.35);display:flex;gap:1rem;flex-wrap:wrap">
                ${(() => { const o = ownerOf(s.id); return o && o.kind !== "none"
                  ? `<span title="The agentsignal.app account this strategy belongs to${o.yours ? " (the one this app is connected to)" : " (not the one this app is connected to)"}">Account: <span style="color:${o.yours ? "rgba(255,255,255,0.6)" : "#d9fbfd"}">${escHtml(o.label)}</span></span>`
                  : ""; })()}
                <span>${s.leverage}x leverage · ${size} · ${{ kraken: "Kraken", alpaca: "Alpaca", coinbase: "Coinbase", cryptocom: "Crypto.com", uniswap: "Uniswap on Base", schwab: "Schwab" }[s.exchange] ?? "Hyperliquid"} · every ${s.interval_minutes >= 1440 ? "day" : s.interval_minutes + "min"}${s.tp_pct ? ` · TP ${s.tp_pct}% → trail ${s.trail_pct ?? 0.5}%` : ""}</span>
                ${latest?.date ? `<span>Signal: ${latest.date}</span>` : ""}
                <span style="font-family:monospace">${s.id.slice(0,8)}…
                  <button onclick="copyId('${s.id}', this);event.stopPropagation()" style="background:none;border:1px solid rgba(255,255,255,0.1);border-radius:3px;color:rgba(255,255,255,0.3);cursor:pointer;font-size:0.6rem;padding:0.05rem 0.3rem;margin-left:0.2rem;vertical-align:middle">copy</button>
                </span>
                <button class="info-btn strategy-info-btn" data-strategy="${sdJson}" title="Conditions" onclick="showStrategyInfo(this);event.stopPropagation()"><svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg></button>
              </div>
            </div>
            <div style="display:flex;gap:0.4rem;align-items:center;flex-shrink:0" onclick="event.stopPropagation()">
              ${s.active
                ? `<button class="btn btn-icon btn-red" title="Deactivate" onclick="showToggleModal(this, '${s.id}', false, '${s.symbol}', ${s.interval_minutes ?? 60})"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg></button>`
                : `<button class="btn btn-icon btn-green" title="Activate" onclick="showToggleModal(this, '${s.id}', true, '${s.symbol}', ${s.interval_minutes ?? 60})"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg></button>`}
              <button class="btn btn-icon btn-cyan" title="Run Now" onclick="runNow(this, '${s.id}', '${s.name.replace(/'/g, "\\'")}')"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg></button>
              <button class="btn btn-icon btn-green" title="Open Long" onclick="openPosition(this, '${s.id}', 'buy', '${s.symbol}')"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></button>
              <button class="btn btn-icon btn-red" title="Open Short" onclick="openPosition(this, '${s.id}', 'sell', '${s.symbol}')"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/></svg></button>
              <a class="btn btn-icon btn-cyan" title="Review: what happened and why" href="/review?id=${encodeURIComponent(s.id)}"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></a>
              <button class="btn btn-icon btn-cyan" title="Edit" onclick="openEditModal(${JSON.stringify(s).replace(/"/g, '&quot;')})"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg></button>
              <button class="btn btn-icon btn-red" title="Remove" onclick="deleteStrat('${s.id}', '${s.name.replace(/'/g, "\\'")}')"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg></button>
            </div>
          </div>
          <div class="acc-body" id="acc-body-${s.id}"></div>
        </div>`;
      }).join("")
    : `<div style="color:rgba(255,255,255,0.25);font-style:italic;text-align:center;padding:2rem">No strategies yet. <a href="/add-strategy">Add one →</a></div>`;

  return shell("Strategies", `
    ${strategyTabs("strategies")}
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1.25rem">
      <p class="section-label" style="margin:0">Strategies</p>
      <a href="/add-strategy" class="nav-link btn-cyan" style="font-size:0.78rem;padding:0.3rem 0.75rem;border-radius:6px;border:1px solid rgba(168,241,247,0.3);color:#A8F1F7">+ Add Strategy</a>
    </div>
    ${cards}
    ${await signalSpendHtml()}
    <script src="https://s3.tradingview.com/tv.js"></script>
    <script>
    const TV_SYMBOLS = ${JSON.stringify(Object.fromEntries(strategies.map(s => [s.id, tvSymbol(s.symbol, s.exchange)])))};
    const STRAT_INFO  = ${JSON.stringify(Object.fromEntries(strategies.map(s => [s.id, { exchange: s.exchange ?? "hyperliquid", symbol: s.symbol.replace(/-USD$|\/USD$/i, "") }])))};
    const IS_ALPHA = ${isAlpha};

    const FIELD_TO_STUDY = {
      rsi:        'RSI@tv-basicstudies',
      above_ma:   'MASimple@tv-basicstudies',
      above_ema:  'MAExp@tv-basicstudies',
      macd_cross: 'MACD@tv-basicstudies',
      bb_upper:   'BB@tv-basicstudies',
      bb_lower:   'BB@tv-basicstudies',
      stoch_k:    'Stochastic@tv-basicstudies',
      adx:        'ADX@tv-basicstudies',
      above_pp:   'Pivot Points Standard@tv-basicstudies',
      below_pp:   'Pivot Points Standard@tv-basicstudies',
      above_r1:   'Pivot Points Standard@tv-basicstudies',
      below_s1:   'Pivot Points Standard@tv-basicstudies',
    };

    async function toggleAcc(id, e) {
      const item = document.getElementById('acc-' + id);
      const body = document.getElementById('acc-body-' + id);
      const isOpen = item.classList.contains('open');
      item.classList.toggle('open');
      if (!isOpen && !body.querySelector('.tv-widget-container')) {
        const tv = TV_SYMBOLS[id] || 'BINANCE:BTCUSDT';

        // Fetch strategy conditions + funding rate in parallel
        let studies = [];
        let tvInterval = '60';
        let fundingHtml = '';
        const info = STRAT_INFO[id] ?? {};
        const isHL = !info.exchange || info.exchange === 'hyperliquid';
        const [detailsRes, fundingRes] = await Promise.all([
          fetch('/api/strategy-details/' + id),
          isHL && info.symbol ? fetch('/api/funding-rate/' + encodeURIComponent(info.symbol)) : Promise.resolve(null),
        ]);
        try {
          if (detailsRes.ok) {
            const full = await detailsRes.json();
            const parse = v => typeof v === 'string' ? JSON.parse(v) : v;
            const hasConditions = r => r?.conditions?.length > 0;
            const entry = hasConditions(parse(full.long_entry)) ? parse(full.long_entry) : parse(full.entry);
            const exit  = hasConditions(parse(full.long_exit))  ? parse(full.long_exit)  : parse(full.exit);
            const allConds = [...(entry?.conditions ?? []), ...(exit?.conditions ?? [])];
            const CANDLE_TO_TV = { "1m":"1","3m":"3","5m":"5","15m":"15","30m":"30","1h":"60","2h":"120","4h":"240","8h":"480","12h":"720","1d":"D" };
            tvInterval = CANDLE_TO_TV[allConds.find(c => c.interval)?.interval] ?? '60';
            const seen = new Set();
            for (const c of allConds) {
              const study = FIELD_TO_STUDY[c.field];
              if (study && !seen.has(study)) { seen.add(study); studies.push(study); }
              if (studies.length >= 2) break;
            }
          }
        } catch {}
        try {
          if (fundingRes?.ok) {
            const f = await fundingRes.json();
            const rate = f.funding;
            const ratePct = (rate * 100).toFixed(4);
            const color = rate < 0 ? '#4ade80' : rate > 0 ? '#f87171' : 'rgba(255,255,255,0.4)';
            const dir   = rate < 0 ? '▼ shorts pay' : rate > 0 ? '▲ longs pay' : '—';
            const fmtNum = n => n >= 1e9 ? (n/1e9).toFixed(2)+'B' : n >= 1e6 ? (n/1e6).toFixed(1)+'M' : n.toFixed(0);
            fundingHtml = '<div style="display:flex;gap:1.5rem;align-items:center;padding:0.5rem 0.75rem;background:rgba(0,0,0,0.25);font-size:0.75rem;border-bottom:1px solid rgba(255,255,255,0.07)">'
              + '<span style="color:rgba(255,255,255,0.4)">Funding/hr</span>'
              + '<span style="color:' + color + ';font-weight:600">' + (rate >= 0 ? '+' : '') + ratePct + '% &nbsp;<span style="font-weight:400;opacity:0.7">' + dir + '</span></span>'
              + '<span style="color:rgba(255,255,255,0.4)">OI</span><span style="color:rgba(255,255,255,0.75)">$' + fmtNum(f.openInterest * f.markPx) + '</span>'
              + '<span style="color:rgba(255,255,255,0.4)">24h Vol</span><span style="color:rgba(255,255,255,0.75)">$' + fmtNum(f.dayNtlVlm) + '</span>'
              + '</div>';
          }
        } catch {}
        const containerId = 'tv_' + id.replace(/-/g, '');
        body.innerHTML = fundingHtml + '<div id="' + containerId + '" class="tv-widget-container" style="height:480px"></div>';

        new TradingView.widget({
          container_id:        containerId,
          symbol:              tv,
          interval:            tvInterval,
          theme:               'dark',
          style:               '1',
          locale:              'en',
          toolbar_bg:          '#111113',
          allow_symbol_change: true,
          hide_side_toolbar:   false,
          save_image:          false,
          width:               '100%',
          height:              480,
          studies:             studies,
          overrides: {
            'paneProperties.background':                   '#111113',
            'paneProperties.backgroundGradientStartColor': '#111113',
            'paneProperties.backgroundGradientEndColor':   '#111113',
            'paneProperties.backgroundType':               'solid',
            'paneProperties.vertGridProperties.color':     'rgba(255,255,255,0.04)',
            'paneProperties.horzGridProperties.color':     'rgba(255,255,255,0.04)',
          },
          studies_overrides: {
            'RSI.Background.color':              '#111113',
            'RSI.Background.transparency':       0,
            'RSI.Background.visible':            false,
            'RSI.Upper Band BG.color':           '#111113',
            'RSI.Upper Band BG.transparency':    0,
            'RSI.Upper Band BG.visible':         false,
            'RSI.Lower Band BG.color':           '#111113',
            'RSI.Lower Band BG.transparency':    0,
            'RSI.Lower Band BG.visible':         false,
            'RSI.Overbought BG.color':           '#111113',
            'RSI.Overbought BG.transparency':    0,
            'RSI.Overbought BG.visible':         false,
            'RSI.Oversold BG.color':             '#111113',
            'RSI.Oversold BG.transparency':      0,
            'RSI.Oversold BG.visible':           false,
            'RSI.Hlines Background.color':       '#111113',
            'RSI.Hlines Background.transparency': 0,
          },
        });
      }
    }
    function runNow(btn, id, name) {
      document.getElementById('runModalTitle').textContent = '▶ Run Strategy — ' + name;
      document.getElementById('runModalBody').innerHTML =
        '<p>Fetches the latest live signal from AgentSignal and executes a trade if the signal has flipped.</p>' +
        '<div class="flow" style="margin-top:0.75rem">' +
          '<div class="flow-step"><span class="num">1</span><span>Fetch live signal (may cost $0.01 via x402)</span></div>' +
          '<div class="flow-step"><span class="num">2</span><span>Compare to last recorded signal</span></div>' +
          '<div class="flow-step"><span class="num">3</span><span>Execute trade only if signal has flipped</span></div>' +
        '</div>';
      const confirmBtn = document.getElementById('runModalConfirm');
      confirmBtn.textContent = '▶ Run Now';
      confirmBtn.disabled = false;
      confirmBtn.onclick = async () => {
        confirmBtn.textContent = 'Running…';
        confirmBtn.disabled = true;
        document.getElementById('runModal').classList.remove('open');
        btn.textContent = 'Running…'; btn.disabled = true;
        try {
          const res = await fetch('/api/run', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({id}) });
          const d = await res.json();
          if (d.ok) {
            btn.textContent = '✓'; btn.style.color = '#4ade80';
            // Show result in modal
            document.getElementById('runModalTitle').textContent = '✓ Done';
            document.getElementById('runModalBody').innerHTML = '<p style="color:#4ade80">' + d.action + '</p>';
            document.getElementById('runModal').classList.add('open');
            document.getElementById('runModalConfirm').style.display = 'none';
            document.querySelector('#runModal .modal-cancel').textContent = 'Close';
            setTimeout(() => location.reload(), 2500);
          } else {
            btn.disabled = false; btn.textContent = '▶ Run Now';
            document.getElementById('runModalTitle').textContent = '✗ Error';
            document.getElementById('runModalBody').innerHTML = '<p style="color:#f87171">' + d.error + '</p>';
            document.getElementById('runModal').classList.add('open');
            document.getElementById('runModalConfirm').style.display = 'none';
            document.querySelector('#runModal .modal-cancel').textContent = 'Close';
          }
        } catch (e) {
          btn.disabled = false; btn.textContent = '▶ Run Now';
        }
        confirmBtn.disabled = false;
      };
      document.getElementById('runModalConfirm').style.display = '';
      document.querySelector('#runModal .modal-cancel').textContent = 'Cancel';
      document.getElementById('runModal').classList.add('open');
    }
    let _omType = 'market';
    function omSetType(type) {
      _omType = type;
      const mBtn = document.getElementById('omtMarket');
      const lBtn = document.getElementById('omtLimit');
      const lRow = document.getElementById('omLimitRow');
      const desc = document.getElementById('omTypeDesc');
      const isMarket = type === 'market';
      mBtn.style.background = isMarket ? 'rgba(168,241,247,0.12)' : 'none';
      mBtn.style.color = isMarket ? '#A8F1F7' : 'rgba(255,255,255,0.4)';
      mBtn.style.borderColor = isMarket ? 'rgba(168,241,247,0.3)' : 'rgba(255,255,255,0.1)';
      lBtn.style.background = isMarket ? 'none' : 'rgba(168,241,247,0.12)';
      lBtn.style.color = isMarket ? 'rgba(255,255,255,0.4)' : '#A8F1F7';
      lBtn.style.borderColor = isMarket ? 'rgba(255,255,255,0.1)' : 'rgba(168,241,247,0.3)';
      lRow.style.display = isMarket ? 'none' : 'block';
      desc.innerHTML = isMarket
        ? 'Closes any existing position first, then places a <strong>market order immediately</strong>.'
        : 'Places a <strong>GTC limit order</strong> at your specified price — fills when the market reaches it.';
    }
    function openPosition(btn, id, side, symbol) {
      _omType = 'market';
      const label = side === 'buy' ? 'Open Long' : 'Open Short';
      const color = side === 'buy' ? '#4ade80' : '#f87171';
      const confirmCls = side === 'buy' ? 'modal-confirm-green' : 'modal-confirm-red';
      const btnStyle = 'flex:1;padding:0.4rem;border-radius:6px;border:1px solid;cursor:pointer;font-size:0.78rem;transition:all 0.1s';
      document.getElementById('openModalTitle').textContent = label + ' — ' + symbol;
      document.getElementById('openModalBody').innerHTML =
        '<div style="display:flex;gap:0.5rem;margin-bottom:1rem">' +
          '<button id="omtMarket" onclick="omSetType(\\'market\\')" style="' + btnStyle + ';background:rgba(168,241,247,0.12);color:#A8F1F7;border-color:rgba(168,241,247,0.3)">Market</button>' +
          '<button id="omtLimit" onclick="omSetType(\\'limit\\')" style="' + btnStyle + ';background:none;color:rgba(255,255,255,0.4);border-color:rgba(255,255,255,0.1)">Limit</button>' +
        '</div>' +
        '<div id="omLimitRow" style="display:none;margin-bottom:1rem">' +
          '<label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.35rem;text-transform:uppercase;letter-spacing:0.05em">Limit Price (USD)</label>' +
          '<input id="omLimitPrice" type="number" step="any" min="0" placeholder="0.00" style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:6px;padding:0.5rem 0.75rem;color:#fafafa;font-size:0.9rem;outline:none">' +
        '</div>' +
        '<p id="omTypeDesc" style="font-size:0.82rem;color:rgba(255,255,255,0.55);margin:0">Closes any existing position first, then places a <strong>market order immediately</strong>.</p>' +
        '<div id="omStop" style="margin-top:1rem;font-size:0.8rem;color:rgba(255,255,255,0.5)">Checking the stop-loss…</div>';
      // What protects this position: the strategy stop, or none. Shown before the order is placed.
      fetch('/api/open-advice?id=' + encodeURIComponent(id)).then(r => r.json()).then(d => {
        const box = document.getElementById('omStop');
        if (!box || !d.ok) { if (box) box.textContent = ''; return; }
        const a = d.advice;
        box.innerHTML =
          (a.warning ? '<div style="padding:0.55rem 0.7rem;border:1px solid rgba(217,251,253,0.4);background:rgba(217,251,253,0.08);border-radius:8px;color:#d9fbfd;line-height:1.45;margin-bottom:0.7rem">' + a.warning.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) + '</div>' : '') +
          '<label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.35rem;text-transform:uppercase;letter-spacing:0.05em">Stop-loss for this position (%)</label>' +
          '<input id="omStopPct" type="number" step="any" min="0" max="99" value="' + a.suggested_stop_pct + '" style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:6px;color:#fafafa;padding:0.45rem 0.6rem;font-size:0.9rem" />' +
          '<div style="margin-top:0.35rem;font-size:0.72rem;color:rgba(255,255,255,0.4);line-height:1.4">Placed on the exchange as a stop order as soon as the position opens. For a limit order, when it fills. Empty or 0 means no stop.' +
          (a.liquidation_pct ? ' Liquidation at ' + a.leverage + 'x is about ' + a.liquidation_pct + '% away.' : '') + '</div>';
      }).catch(() => { const box = document.getElementById('omStop'); if (box) box.textContent = ''; });
      const confirmBtn = document.getElementById('openModalConfirm');
      confirmBtn.textContent = label;
      confirmBtn.className = confirmCls;
      confirmBtn.onclick = async () => {
        const isLimit = _omType === 'limit';
        const limitPrice = isLimit ? parseFloat(document.getElementById('omLimitPrice').value) : null;
        if (isLimit && (!limitPrice || limitPrice <= 0)) { alert('Enter a valid limit price.'); return; }
        confirmBtn.textContent = isLimit ? 'Placing limit order…' : 'Placing order…';
        confirmBtn.disabled = true;
        document.getElementById('openModal').classList.remove('open');
        btn.textContent = 'Executing…'; btn.disabled = true;
        try {
          const payload = { id, side };
          const stopEl = document.getElementById('omStopPct');
          const stopVal = stopEl ? parseFloat(stopEl.value) : NaN;
          if (stopVal > 0) payload.stopPct = stopVal;
          if (limitPrice) payload.limitPrice = limitPrice;
          const res = await fetch('/api/open', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) });
          const d = await res.json();
          if (d.ok) { btn.textContent = '✓'; btn.style.color = color; setTimeout(() => location.reload(), 1500); }
          else { btn.disabled = false; btn.textContent = label; alert('Error: ' + d.error); }
        } catch { btn.disabled = false; btn.textContent = label; }
        confirmBtn.disabled = false;
      };
      document.getElementById('openModal').classList.add('open');
    }

    function deleteStrat(id, name) {
      const modal = document.getElementById('deleteModal');
      document.getElementById('deleteModalBody').textContent = 'Remove "' + name + '" from the trader? This does not close any open positions.';
      const btn = document.getElementById('deleteModalConfirm');
      btn.onclick = async () => {
        btn.disabled = true; btn.textContent = 'Removing…';
        await fetch('/api/strategy/' + id, { method: 'DELETE' });
        modal.classList.remove('open');
        location.reload();
      };
      modal.classList.add('open');
    }

    const CANDLE_TO_MIN = { "1m":1,"3m":3,"5m":5,"15m":15,"30m":30,"1h":60,"2h":120,"4h":240,"8h":480,"12h":720,"1d":1440 };

    ${limitLeverage.toString()}
    function emLimit() {
      limitLeverage(document.getElementById('em_leverage'), document.getElementById('em_leverage_note'), document.getElementById('em_symbol').value, document.getElementById('em_exchange')?.value);
      const wrap = document.getElementById('em_token_wrap');
      if (wrap) wrap.style.display = document.getElementById('em_exchange')?.value === 'uniswap' ? '' : 'none';
    }

    async function openEditModal(s) {
      const f = (id, val) => { const el = document.getElementById(id); if (el) el.value = val ?? ''; };
      const sel = (id, val) => { const el = document.getElementById(id); if (el) el.value = val ?? ''; };
      document.getElementById('editModalTitle').textContent = 'Edit — ' + s.name;
      document.getElementById('em_id').value = s.id;
      f('em_name', s.name);
      f('em_symbol', s.symbol);
      f('em_position_size_usd', s.position_size_usd);
      sel('em_leverage', s.leverage ?? 1);
      sel('em_exchange', s.exchange ?? 'hyperliquid');
      f('em_token_address', s.token_address);
      sel('em_wallet_id', s.wallet_id ?? '');
      emLimit();
      sel('em_interval_minutes', s.interval_minutes ?? 60);
      f('em_tp_pct', s.tp_pct);
      f('em_trail_pct', s.trail_pct);
      f('em_sl_pct', s.sl_pct);
      f('em_max_size_usd', s.max_size_usd);
      f('em_cooldown_minutes', s.cooldown_minutes);
      // Clear placeholders until strategy def loads
      ['em_tp_pct','em_trail_pct','em_sl_pct'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.placeholder = 'optional';
      });
      document.getElementById('editModal').classList.add('open');

      // Fetch candle interval + AgentSignal risk for placeholders
      const hint = document.getElementById('em_candle_hint');
      hint.style.display = 'none';
      try {
        const r = await fetch('/api/strategy-details/' + s.id);
        if (r.ok) {
          const def = await r.json();
          const parseJ = v => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; } };
          const defEntry = parseJ(def.long_entry) ?? parseJ(def.entry);
          const defExit  = parseJ(def.long_exit)  ?? parseJ(def.exit);
          const conds = [...(defEntry?.conditions ?? []), ...(defExit?.conditions ?? [])];
          const candleInterval = conds.find(c => c.interval)?.interval;
          // Lock exchange to Hyperliquid for scalper strategies (candle/trigger-based)
          const isScalper = conds.some(c => c.source === 'trigger');
          const exchSel = document.getElementById('em_exchange');
          if (isScalper) {
            exchSel.value = 'hyperliquid';
            exchSel.disabled = true;
            exchSel.title = 'Scalper strategies require Hyperliquid';
          } else {
            exchSel.disabled = false;
            exchSel.title = '';
          }
          // Show AgentSignal risk values as placeholders when trader has no override
          const risk = def.risk ?? {};
          if (risk.tp_pct    != null && !s.tp_pct)    document.getElementById('em_tp_pct').placeholder    = 'from strategy: ' + risk.tp_pct + '%';
          if (risk.trail_pct != null && !s.trail_pct) document.getElementById('em_trail_pct').placeholder = 'from strategy: ' + risk.trail_pct + '%';
          const riskSl = risk.sl_pct ?? risk.stop_loss_pct ?? null;
          if (riskSl != null && !s.sl_pct) document.getElementById('em_sl_pct').placeholder = 'from strategy: ' + riskSl + '%';
          if (candleInterval) {
            const candleMin = CANDLE_TO_MIN[candleInterval];
            const mismatch = candleMin && candleMin !== (s.interval_minutes ?? 60);
            hint.style.display = 'block';
            hint.style.color = mismatch ? 'rgba(217,251,253,0.7)' : 'rgba(255,255,255,0.3)';
            hint.innerHTML = '';
            const strong = document.createElement('strong');
            strong.textContent = candleInterval;
            hint.appendChild(document.createTextNode('Candle interval: '));
            hint.appendChild(strong);
            if (mismatch) {
              const link = document.createElement('a');
              link.href = '#';
              link.textContent = 'match';
              link.style.color = 'rgba(168,241,247,0.8)';
              link.style.marginLeft = '0.25rem';
              link.addEventListener('click', function(e) {
                e.preventDefault();
                document.getElementById('em_interval_minutes').value = candleMin;
                hint.style.color = 'rgba(255,255,255,0.3)';
                hint.textContent = 'Candle interval: ' + candleInterval + ' — matched';
              });
              hint.appendChild(document.createTextNode(' — '));
              hint.appendChild(link);
            } else {
              hint.appendChild(document.createTextNode(' — matched'));
            }
          }
        }
      } catch {}
    }

    document.addEventListener('DOMContentLoaded', () => {
      document.getElementById('editModal').addEventListener('click', e => { if (e.target === e.currentTarget) e.currentTarget.classList.remove('open'); });

      document.getElementById('em_symbol').addEventListener('change', emLimit);
      document.getElementById('em_exchange')?.addEventListener('change', emLimit);
      document.getElementById('editModalSave').addEventListener('click', async () => {
      const btn = document.getElementById('editModalSave');
      btn.textContent = 'Saving…'; btn.disabled = true;
      const get = id => document.getElementById(id)?.value ?? '';
      const payload = {
        id: get('em_id'),
        name: get('em_name'),
        symbol: get('em_symbol'),
        leverage: parseInt(get('em_leverage')) || 1,
        position_size_usd: get('em_position_size_usd') ? parseFloat(get('em_position_size_usd')) : null,
        exchange: document.getElementById('em_exchange')?.value || 'hyperliquid',
        token_address: get('em_token_address').trim() || null,
        wallet_id: get('em_wallet_id') || null,
        interval_minutes: parseInt(get('em_interval_minutes')) || 60,
        tp_pct: get('em_tp_pct') ? parseFloat(get('em_tp_pct')) : null,
        trail_pct: get('em_trail_pct') ? parseFloat(get('em_trail_pct')) : null,
        sl_pct: get('em_sl_pct') ? parseFloat(get('em_sl_pct')) : null,
        max_size_usd: get('em_max_size_usd') ? parseFloat(get('em_max_size_usd')) : null,
        cooldown_minutes: get('em_cooldown_minutes') ? parseInt(get('em_cooldown_minutes')) : null,
      };
      const res = await fetch('/api/upsert-strategy', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) });
      const d = await res.json();
      if (d.ok) { location.reload(); }
      else { btn.textContent = 'Save'; btn.disabled = false; alert(d.error); }
    });
    }); // DOMContentLoaded
    </script>

  `, "strategies");
}

async function signalsPage() {
  const signals = getRecentSignalEvents(48);
  // Today's COMPASS, RADAR and Crypto RADAR. The site's newest report needs a plan, so the
  // account's API key is sent; without one the page shows the reading one behind.
  let marketHtml = "";
  try {
    const ms = await import("./market-signals.mjs");
    const base = getSignalUrl();
    const apiKey = process.env.AGENT_API_KEY?.trim() ?? "";
    marketHtml = ms.renderSignalCards(await ms.fetchMarketSignals({ base, apiKey }), { base });
  } catch (e) {
    console.error("[dashboard] market signals:", e.message);
    marketHtml = `<p class="hint" style="color:#f87171">The current signals could not be shown: ${escHtml(e.message)}</p>`;
  }

  function timeAgo(createdAt) {
    const diffMs = Date.now() - new Date(createdAt + "Z").getTime();
    const m = Math.floor(diffMs / 60000);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  const feed = signals.length
    ? signals.map(s => {
        const sigClass = s.signal === "LONG" ? "long" : s.signal === "SHORT" ? "short" : "flat";
        const isCheck = s.type === "check";
        const price = s.price ? "$" + parseFloat(s.price).toLocaleString(undefined, { maximumFractionDigits: 0 }) : "—";
        const notes = s.notes ? `<div class="notif-meta">${s.notes}</div>` : "";
        const label = isCheck
          ? `<span class="notif-sig ${sigClass}" style="opacity:0.5">${s.signal} ✓</span>`
          : `<span class="notif-sig ${sigClass}">${s.prev_signal ? s.prev_signal + " → " : ""}${s.signal}</span>`;
        return `<div class="notif" style="${isCheck ? "opacity:0.6" : ""}">
          <div class="notif-dot ${sigClass}" style="${isCheck ? "opacity:0.4" : ""}"></div>
          <div class="notif-body">
            <div class="notif-top">
              <span class="notif-name">${s.strategy_name}</span>
              ${label}
            </div>
            ${notes}
          </div>
          <div class="notif-price">
            <div>${price}</div>
            <div class="notif-time">${timeAgo(s.updated_at ?? s.created_at)}</div>
          </div>
        </div>`;
      }).join("")
    : `<div style="color:rgba(255,255,255,0.25);font-style:italic;padding:1.5rem 0;text-align:center;font-size:0.82rem">No signals in the last 48 hours</div>`;

  return shell("Signals", `
    <p class="section-label">Current signals</p>
    ${marketHtml}
    <p class="section-label">Signal Feed — Last 48 Hours</p>
    <div class="notif-feed">${feed}</div>
  `, "signals");
}

async function historyPage() {
  // Sync liquidations from Hyperliquid before rendering
  if (PRIVATE_KEY) {
    try {
      const { privateKeyToAccount } = await import("viem/accounts");
      const { getLiquidationFills, getHistoricalOrders, getUserFills } = await import("./hyperliquid.mjs");
      const address = await tradingHlAddress();
      const sinceMs = Date.now() - 90 * 24 * 60 * 60 * 1000; // 90 days
      const fills = await getLiquidationFills(address, sinceMs);
      const strategies = getStrategies();
      for (const fill of fills) {
        // Match to a strategy by symbol (strip -USD / /USD suffix)
        const coin = fill.coin.toUpperCase();
        const matched = strategies.find(s =>
          s.symbol.replace(/-USD$|\/USD$/i, "").toUpperCase() === coin
        );
        insertLiquidationTrade(fill, matched?.id ?? "manual");
      }

      // Stop-loss orders fill on the exchange, between runs: nothing else writes them down.
      for (const c of triggerCloses(await getHistoricalOrders(address), await getUserFills(address, sinceMs))) {
        const when = new Date(c.time).toISOString().replace("T", " ").slice(0, 19);
        insertPastTrade({
          strategy_id: lastStrategyForAsset(c.coin, c.time) ?? "manual",
          action: `${c.word} @ ~$${c.price.toLocaleString()} (order on the exchange)`,
          asset: c.coin, size: c.size, pnl: c.pnl, date: when.slice(0, 10), created_at: when,
          fill_hash: `hl-order:${c.oid}`, result: { exchange: "hyperliquid", oid: c.oid },
        });
      }
    } catch (e) {
      console.warn("[dashboard] Liquidation and stop sync failed:", e.message);
    }
  }

  const trades = getAllRecentTrades(2000);
  const strategies = getStrategies();

  // Build exchange map: strategyId → exchange
  const stratMap = {};
  for (const s of strategies) stratMap[s.id] = s.exchange ?? "hyperliquid";

  const isPaper = process.env.ALPACA_PAPER === "true";

  function tradeExchange(t) {
    const ex = tradeVenue(t, stratMap);
    return ex === 'alpaca' && isPaper ? 'paper' : ex;
  }

  const allTrades     = trades.filter(t => tradeExchange(t) !== 'paper');
  const hlTrades      = trades.filter(t => tradeExchange(t) === 'hyperliquid');
  const krakenTrades  = trades.filter(t => tradeExchange(t) === 'kraken');
  const coinbaseTrades= trades.filter(t => tradeExchange(t) === 'coinbase');
  const cryptocomTrades = trades.filter(t => tradeExchange(t) === 'cryptocom');
  const schwabTrades  = trades.filter(t => tradeExchange(t) === 'schwab');
  const uniswapTrades = trades.filter(t => tradeExchange(t) === 'uniswap');
  const paperTrades   = trades.filter(t => tradeExchange(t) === 'paper');

  function calcStats(tList) {
    const closedTrades = tList.filter(t => t.pnl != null);
    const totalPnl = closedTrades.reduce((sum, t) => sum + parseFloat(t.pnl), 0);
    const winners = closedTrades.filter(t => parseFloat(t.pnl) > 0).length;
    const winRate = closedTrades.length > 0 ? Math.round((winners / closedTrades.length) * 100) : null;
    return { totalPnl, winRate, tradeCount: tList.length, closedCount: closedTrades.length };
  }

  function renderStatBar(stats, id) {
    const pnlColor = stats.totalPnl >= 0 ? "#4ade80" : "#f87171";
    const pnlStr = stats.closedCount > 0
      ? `<span style="color:${pnlColor};font-weight:600">${stats.totalPnl >= 0 ? "+" : ""}$${stats.totalPnl.toFixed(2)}</span>`
      : `<span style="color:rgba(255,255,255,0.3)">—</span>`;
    const wrStr = stats.winRate != null
      ? `<span style="color:rgba(255,255,255,0.7)">${stats.winRate}%</span>`
      : `<span style="color:rgba(255,255,255,0.3)">—</span>`;
    return `<div id="${id}" style="display:flex;gap:2rem;padding:0.75rem 1rem;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.06);border-radius:10px;margin-bottom:0.75rem;font-size:0.8rem">
      <div><span style="color:rgba(255,255,255,0.4);margin-right:0.4rem">Total P&amp;L</span>${pnlStr}</div>
      <div><span style="color:rgba(255,255,255,0.4);margin-right:0.4rem">Win Rate</span>${wrStr}</div>
      <div><span style="color:rgba(255,255,255,0.4);margin-right:0.4rem">Trades</span><span style="color:rgba(255,255,255,0.7)">${stats.tradeCount}</span></div>
    </div>`;
  }

  function renderTradeTable(tList, emptyMsg) {
    const rows = tList.length
      ? tList.map(t => {
          // A buy is green, whatever opened it: an Accumulate plan's buys are entries too (they were red until 2026-12-03).
          const isEntry = t.action.startsWith("ENTERED") || t.action.startsWith("SHORTED") || /^ACCUMULATE (DIP )?BUY\b/.test(t.action) || t.action === "LIMIT BOUGHT";
          const isCollect = t.action === 'COLLECT FEES';
          const isLiquidated = t.action === 'LIQUIDATED';
          const pnl = t.pnl != null ? parseFloat(t.pnl) : null;
          const pnlStr = pnl != null
            ? `<span style="color:${pnl >= 0 ? "#4ade80" : "#f87171"}">${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}</span>`
            : "—";
          const actionColor = isCollect ? "#A8F1F7" : isLiquidated ? "#f87171" : isEntry ? "#4ade80" : "#f87171";
          const strategyLabel = isCollect ? "Uniswap" : (t.strategy_name ?? (t.strategy_id === 'manual' ? 'Manual' : t.strategy_id ? t.strategy_id.slice(0,8) : '—'));
          return `<tr${isCollect ? ' style="background:rgba(168,241,247,0.03)"' : ''}>
            <td>${t.created_at.slice(0, 16)}</td>
            <td>${strategyLabel}</td>
            <td style="color:${actionColor}">${t.action}${isCollect ? ` <span style="color:rgba(255,255,255,0.35);font-size:0.72rem">(${t.asset}${String(t.result_json ?? '').includes('"imported":true') ? ', outside this app' : ''})</span>` : ''}</td>
            <td>${t.price ? "$" + parseFloat(t.price).toLocaleString(undefined, {maximumFractionDigits: 2}) : "—"}</td>
            <td>${pnlStr}</td>
          </tr>`;
        }).join("")
      : `<tr><td colspan="5" style="color:rgba(255,255,255,0.25);font-style:italic;text-align:center;padding:1.5rem">${emptyMsg}</td></tr>`;
    return `<table>
      <thead><tr><th>Time</th><th>Strategy</th><th>Action</th><th>Price</th><th>P&amp;L</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  }

  const allStats      = calcStats(allTrades);
  const hlStats       = calcStats(hlTrades);
  const krakenStats   = calcStats(krakenTrades);
  const coinbaseStats = calcStats(coinbaseTrades);
  const schwabStats   = calcStats(schwabTrades);
  const uniswapStats  = calcStats(uniswapTrades);
  const paperStats    = calcStats(paperTrades);

  const sigSection = s => {
    const sigs = getSignalHistory(s.id, 20);
    const sigRows = sigs.map(sig => {
      const c = sig.signal === "LONG" ? "green" : sig.signal === "SHORT" ? "red" : "";
      return `<tr>
        <td>${sig.date}</td>
        <td><strong class="${c}">${sig.signal}</strong></td>
        <td>${sig.price ? "$" + parseFloat(sig.price).toLocaleString(undefined, {maximumFractionDigits: 0}) : "—"}</td>
        <td style="font-size:0.75rem;color:rgba(255,255,255,0.35)">${sig.notes ?? "—"}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="4" style="color:rgba(255,255,255,0.25);font-style:italic;padding:1rem">No signals yet</td></tr>`;

    return `<p class="section-label">${s.name} — Signal History</p>
    <div class="card">
      <table>
        <thead><tr><th>Date</th><th>Signal</th><th>Price</th><th>Notes</th></tr></thead>
        <tbody>${sigRows}</tbody>
      </table>
    </div>`;
  };
  // A strategy's signals sit under its own exchange's tab (and under All).
  const sigSectionsFor = key => strategies
    .filter(s => key === 'all' || tradeExchange({ strategy_id: s.id }) === (key === 'hl' ? 'hyperliquid' : key))
    .map(sigSection).join("");

  const EXCHANGE_TABS = [
    { key: 'all',      label: 'All',      stats: allStats,      list: allTrades,       empty: 'No trades yet' },
    { key: 'hl',       label: 'HL',       stats: hlStats,       list: hlTrades,        empty: 'No Hyperliquid trades yet' },
    { key: 'kraken',   label: 'Kraken',   stats: krakenStats,   list: krakenTrades,    empty: 'No Kraken trades yet' },
    { key: 'coinbase', label: 'Coinbase', stats: coinbaseStats, list: coinbaseTrades,  empty: 'No Coinbase trades yet' },
    { key: 'cryptocom', label: 'Crypto.com', stats: calcStats(cryptocomTrades), list: cryptocomTrades, empty: 'No Crypto.com trades yet' },
    { key: 'schwab',   label: 'Schwab',   stats: schwabStats,   list: schwabTrades,    empty: 'No Schwab trades yet' },
    { key: 'uniswap',  label: 'Uniswap',  stats: uniswapStats,  list: uniswapTrades,   empty: 'No Uniswap fee collections yet' },
    { key: 'paper',    label: 'Paper',    stats: paperStats,    list: paperTrades,     empty: 'No paper trades yet' },
  ];

  const tabButtons = EXCHANGE_TABS.map((t, i) =>
    `<button onclick="switchTab('${t.key}')" id="tab-${t.key}"
      style="font-size:0.75rem;font-weight:600;padding:0.3rem 0.9rem;border-radius:6px;border:none;cursor:pointer;transition:all 0.15s;${i === 0 ? 'background:#A8F1F7;color:#000' : 'background:transparent;color:rgba(255,255,255,0.5)'}">
      ${t.label}
    </button>`
  ).join("");

  const imp = await import("./history-import-page.mjs");
  const imported = (await import("./import-settings.mjs")).importedHistory();

  const tabPanes = EXCHANGE_TABS.map((t, i) =>
    `<div id="pane-${t.key}"${i !== 0 ? ' style="display:none"' : ''}>
      ${renderStatBar(t.stats, `stats-${t.key}`)}
      <div class="card">${renderTradeTable(t.list.slice(0, 100), t.empty)}</div>
      ${["kraken", "coinbase", "schwab", "cryptocom"].includes(t.key) ? imp.renderImported(t.key, imported) : ""}
      ${sigSectionsFor(t.key)}
    </div>`
  ).join("");

  return shell("History", `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1.25rem">
      <p class="section-label" style="margin:0">Trade Log</p>
      <div style="display:flex;gap:0.25rem;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:0.2rem;flex-wrap:wrap">
        ${tabButtons}
      </div>
    </div>

    <div style="margin-bottom:0.75rem">${imp.importBar(imported.settings)}</div>
    ${tabPanes}

    <script>${imp.importScript()}</script>
    <script>
      const HISTORY_TABS = ['all','hl','kraken','coinbase','cryptocom','schwab','uniswap','paper'];
      function switchTab(tab) {
        HISTORY_TABS.forEach(k => {
          const active = k === tab;
          document.getElementById('pane-' + k).style.display = active ? '' : 'none';
          document.getElementById('tab-' + k).style.background = active ? '#A8F1F7' : 'transparent';
          document.getElementById('tab-' + k).style.color = active ? '#000' : 'rgba(255,255,255,0.5)';
        });
      }
    </script>
  `, "history");
}

async function settingsPage(saved = false, error = "", schwabAuthorized = false) {
  const val = (key) => getEnvValue(key);
  const vaultActive = val("VAULT_ACTIVE") === "true";

  function field(label, name, value, type = "text", hint = "") {
    const isSecret = type === "password";
    const id = `field_${name}`;
    return `<div>
      <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">${label}</label>
      <div style="position:relative;display:flex;gap:0.4rem;align-items:center">
        <input id="${id}" name="${name}" type="${isSecret ? "password" : "text"}"
          value="${value.replace(/"/g, "&quot;")}"
          placeholder="${isSecret ? "••••••••••••••••" : ""}"
          autocomplete="off" style="width:100%;font-family:${isSecret ? "monospace" : "inherit"}" />
        ${isSecret ? `<button type="button" onclick="toggleSecret('${id}')" style="background:none;border:1px solid rgba(255,255,255,0.1);border-radius:5px;color:rgba(255,255,255,0.4);cursor:pointer;padding:0.35rem 0.55rem;font-size:0.7rem;white-space:nowrap;flex-shrink:0">Show</button>` : ""}
      </div>
      ${hint ? `<div style="font-size:0.68rem;color:rgba(255,255,255,0.3);margin-top:0.25rem">${hint}</div>` : ""}
    </div>`;
  }

  function pemField(label, name, value, hint = "") {
    const display = value.replace(/\\n/g, "\n");
    const id = `field_${name}`;
    return `<div>
      <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">${label}</label>
      <textarea id="${id}" name="${name}" rows="5" autocomplete="off"
        placeholder="-----BEGIN EC PRIVATE KEY-----&#10;...&#10;-----END EC PRIVATE KEY-----"
        style="width:100%;font-family:monospace;font-size:0.72rem;resize:vertical;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:6px;color:#fafafa;padding:0.5rem"
      >${display.replace(/</g, "&lt;")}</textarea>
      ${hint ? `<div style="font-size:0.68rem;color:rgba(255,255,255,0.3);margin-top:0.25rem">${hint}</div>` : ""}
    </div>`;
  }

  const TABS = [
    { key: "general",      label: "General" },
    { key: "hl",           label: "DeFi Wallet" },
    { key: "vultisig",     label: "Vultisig MPC" },
    { key: "agentsignal",  label: "AgentSignal" },
    { key: "kraken",       label: "Kraken" },
    { key: "coinbase",     label: "Coinbase" },
    { key: "cryptocom",    label: "Crypto.com" },
    { key: "schwab",       label: "Schwab" },
    { key: "alpaca",       label: "Alpaca" },
    { key: "alchemy",      label: "Alchemy" },
    { key: "payments",     label: "Payments" },
    { key: "claude",       label: "Claude Code" },
  ];

  // Schwab section content
  const sc = getSchwabClient();
  const status = sc ? sc.tokenStatus() : null;
  const schwabStatusHtml = !sc
    ? `<div style="font-size:0.72rem;color:rgba(255,255,255,0.3);margin-top:0.25rem">Enter API Key + App Secret above and save first.</div>`
    : status?.authorized
      ? `<div style="font-size:0.72rem;padding:0.5rem 0.75rem;background:rgba(74,222,128,0.06);border:1px solid rgba(74,222,128,0.2);border-radius:6px;color:#4ade80;margin-top:0.25rem">
          ✓ Authorized · ${status.refreshDaysLeft === null
            ? 'sign-in date not known: sign in again to start the countdown'
            : status.needsReauth ? '<strong style="color:#f87171">the 7-day sign-in has run out</strong>'
            : `sign in again within ${status.refreshDaysLeft} days`}
        </div>`
      : `<div style="font-size:0.72rem;color:rgba(255,255,255,0.35);margin-top:0.25rem">Not yet authorized.</div>`;

  const current = getPaymentNetwork();
  const currentLabel = X402_NETWORKS[current]?.label ?? current;

  // Build wallet manager HTML
  // The whole wallet list with kinds and roles (wallet-book.mjs)
  const { walletBook } = await import("./wallet-book.mjs");
  let book = [];
  try { book = walletBook(); } catch (e) { console.error("[dashboard] wallet list:", e.message); }
  const bookById = new Map(book.map(b => [b.id, b]));
  const watchedRows = book.filter(b => b.source === "wallets" && !b.can_sign).map(b => `
    <div style="display:flex;align-items:center;gap:0.75rem;padding:0.55rem 0.85rem;border:1px solid rgba(255,255,255,0.07);border-radius:8px;background:rgba(255,255,255,0.02);margin-bottom:0.4rem">
      <div style="flex:1;min-width:0">
        <div style="font-size:0.8rem;font-weight:600;color:#fafafa">${escHtml(b.name)}</div>
        <div style="font-size:0.72rem;font-family:monospace;color:rgba(255,255,255,0.35);margin-top:0.1rem">${escHtml(b.address)}</div>
        <div style="font-size:0.7rem;color:rgba(255,255,255,0.45);margin-top:0.15rem">${b.kind === "scw"
          ? "Smart contract wallet" + (b.controller ? `, controlled by ${escHtml(b.controller_name ?? b.controller.slice(0, 6) + "…" + b.controller.slice(-4))}` : ", controller not found")
          : "Address only"}. Watched: the app holds no key for it and cannot sign.</div>
      </div>
      <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;font-size:0.75rem;color:rgba(255,255,255,0.45)">
        <input type="checkbox" ${b.show_on_portfolio ? "checked" : ""} onchange="setWalletFlag('${escHtml(b.id)}','show_on_portfolio',this.checked)" style="accent-color:#A8F1F7" />
        Dashboard
      </label>
      <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer;font-size:0.75rem;color:rgba(255,255,255,0.45)" title="Show this wallet's Uniswap positions on the Yield page">
        <input type="checkbox" ${b.show_on_uniswap ? "checked" : ""} onchange="setWalletFlag('${escHtml(b.id)}','show_on_uniswap',this.checked)" style="accent-color:#A8F1F7" />
        Uniswap
      </label>
      <button type="button" data-wallet="${escHtml(b.id)}" onclick="removeWatched(this)" style="background:none;border:1px solid rgba(248,113,113,0.3);color:#f87171;border-radius:6px;padding:0.2rem 0.55rem;font-size:0.72rem;cursor:pointer">Remove</button>
    </div>`).join("");
  const watchedSection = `
    <p class="section-label" style="margin:1.4rem 0 0.4rem">Watched addresses</p>
    <p style="font-size:0.75rem;color:rgba(255,255,255,0.4);margin-bottom:0.7rem">Wallets you want to see on the Dashboard without giving the app a key: cold wallets, vaults signed on another device, smart contract wallets. Read on Ethereum, Base and Robinhood Chain, and a Cosmos address on twelve Cosmos chains.</p>
    ${watchedRows || `<p style="font-size:0.78rem;color:rgba(255,255,255,0.3);margin-bottom:0.6rem">None yet.</p>`}
    <div style="display:flex;gap:0.5rem;align-items:flex-start;margin-top:0.6rem;flex-wrap:wrap">
      <textarea id="watchAddrs" rows="2" placeholder="Paste one or more addresses: 0x…, Cosmos (cosmos1…, osmo1…) THORChain (thor1…, as Keplr shows it), Bitcoin (bc1…) or Solana" style="flex:2;min-width:16rem;background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:7px;color:#fff;font-family:monospace;font-size:0.75rem;padding:0.45rem 0.6rem"></textarea>
      <input id="watchLabel" placeholder="Name (optional)" maxlength="40" style="flex:1;min-width:9rem;background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:7px;color:#fff;font-size:0.78rem;padding:0.45rem 0.6rem" />
      <button type="button" class="btn btn-cyan" onclick="addWatched(this)">Watch</button>
    </div>
    <div style="margin-top:0.6rem"><button type="button" onclick="findSmartWallets(this)" style="background:transparent;border:1px solid rgba(168,241,247,0.25);color:#A8F1F7;border-radius:7px;padding:0.35rem 0.8rem;font-size:0.75rem;cursor:pointer">Find smart wallets my wallets control</button>
      <span style="font-size:0.72rem;color:rgba(255,255,255,0.35);margin-left:0.5rem">Looks for the Alchemy smart account of each wallet above and adds any that exist.</span></div>`;

  // Cosmos key wallets (cosmos/keys.mjs, cosmos-page.mjs)
  let cosmosSection = { html: "", script: "" };
  try {
    const { secretStoreKind } = await import("./secrets.mjs");
    cosmosSection = (await import("./cosmos-page.mjs")).renderCosmosKeysSection(book.filter(b => b.kind === "cosmos_key"), { keychain: secretStoreKind() !== "none" });
  } catch (e) {
    console.error("[dashboard] cosmos wallets:", e.message);
    cosmosSection = { html: `<p class="hint" style="color:#f87171">Cosmos wallets could not be listed: ${escHtml(e.message)}</p>`, script: "" };
  }

  let bitcoinSection = { html: "", script: "" };
  try {
    const { secretStoreKind } = await import("./secrets.mjs");
    bitcoinSection = (await import("./bitcoin-page.mjs")).renderBitcoinKeysSection(book.filter(b => b.kind === "bitcoin_key"), { keychain: secretStoreKind() !== "none" });
  } catch (e) {
    console.error("[dashboard] bitcoin wallets:", e.message);
    bitcoinSection = { html: `<p class="hint" style="color:#f87171">Bitcoin wallets could not be listed: ${escHtml(e.message)}</p>`, script: "" };
  }

  let solanaSection = { html: "", script: "" };
  try {
    const { secretStoreKind } = await import("./secrets.mjs");
    solanaSection = (await import("./solana-page.mjs")).renderSolanaKeysSection(book.filter(b => b.kind === "solana_key"), { keychain: secretStoreKind() !== "none" });
  } catch (e) {
    console.error("[dashboard] solana wallets:", e.message);
    solanaSection = { html: `<p class="hint" style="color:#f87171">Solana wallets could not be listed: ${escHtml(e.message)}</p>`, script: "" };
  }

  // Vault shares signed with another device (vaults.mjs, vaults-page.mjs)
  let vaultsSection = { html: "", script: "" };
  try {
    const { listShares } = await import("./vaults.mjs");
    vaultsSection = (await import("./vaults-page.mjs")).renderVaultsSection(listShares(), { fingerprint: (() => { try { return fingerprintStatus().on; } catch { return false; } })() });
  } catch (e) {
    console.error("[dashboard] vault shares:", e.message);
    vaultsSection = { html: `<p class="hint" style="color:#f87171">Vault shares could not be listed: ${escHtml(e.message)}</p>`, script: "" };
  }

  const walletRows = await (async () => {
    const { privateKeyToAccount } = await import("viem/accounts");
    const wallets = listWallets();
    if (!wallets.length) return `<p style="font-size:0.8rem;color:rgba(255,255,255,0.3)">No wallets configured.</p>`;
    return wallets.map(w => {
      let addr = "—";
      try { addr = privateKeyToAccount(w.key).address; } catch {}
      const short = addr !== "—" ? addr.slice(0, 6) + "…" + addr.slice(-4) : "invalid key";
      const isTrading = !!w.use_for_trading && !vaultActive;
      // A Hyperliquid trading-only key (security-plan.md step 1): it can trade for
      // the account in hl_account and cannot move that account's funds.
      const sh = a => a.slice(0, 6) + "…" + a.slice(-4);
      const isAgent = !!w.hl_account;
      const agentFor = !isAgent && addr !== "—" ? wallets.find(x => x.hl_account === addr.toLowerCase()) : null;
      const agentLine = isAgent
        ? `<div style="font-size:0.72rem;color:#4ade80;margin-top:0.2rem">Trading-only key for Hyperliquid account ${sh(w.hl_account)}. It can place and close trades. It cannot withdraw or send funds.</div>`
        : agentFor
          ? `<div style="font-size:0.72rem;color:rgba(255,255,255,0.5);margin-top:0.2rem">Hyperliquid trades are signed by a trading-only key, not this one.
               <a href="#" onclick="hlAgentRemoveMain('${w.id}');return false" style="color:#d9fbfd">Remove this key from the app…</a></div>`
          : addr !== "—"
            ? `<div style="font-size:0.72rem;margin-top:0.2rem"><a href="#" onclick="hlAgentPreview('${w.id}');return false" style="color:#A8F1F7">Use a trading-only key for Hyperliquid…</a>
                 <span style="color:rgba(255,255,255,0.35)">so trades there are signed by a key that cannot withdraw</span></div>`
            : "";
      return `
        <div style="display:flex;align-items:center;gap:0.75rem;padding:0.7rem 0.85rem;border:1px solid rgba(255,255,255,${isTrading ? "0.15" : "0.07"});border-radius:8px;background:rgba(255,255,255,${isTrading ? "0.04" : "0.02"});margin-bottom:0.5rem">
          <div style="flex:1;min-width:0">
            <div style="font-size:0.82rem;font-weight:600;color:#fafafa;display:flex;align-items:center;gap:0.5rem">
              ${w.name}
              ${isTrading ? `<span style="font-size:0.68rem;background:rgba(168,241,247,0.1);color:#A8F1F7;border:1px solid rgba(168,241,247,0.25);border-radius:4px;padding:0.1rem 0.45rem">Active</span>` : ""}
            </div>
            <div style="font-size:0.72rem;font-family:monospace;color:rgba(255,255,255,0.35);margin-top:0.15rem">${short}</div>
            ${agentLine}
          </div>
          <div style="display:flex;align-items:center;gap:1rem;font-size:0.75rem;color:rgba(255,255,255,0.45)">
            ${(() => {
              // What the app may do with this wallet (wallet-book.mjs)
              const b = bookById.get(w.id);
              if (!b) return "";
              if (b.roles.length < 2) return `<span title="A trading-only key is always used unattended" style="color:#4ade80">${escHtml(ROLE_BADGE[b.role]?.[0] ?? b.role)}</span>`;
              return `<select data-wallet="${escHtml(w.id)}" data-was="${b.role}" onchange="setWalletRole(this)" title="Manual: you approve each action. Automated: strategies may use it unattended." style="background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:6px;color:${b.role === "automated" ? "#4ade80" : "#d9fbfd"};font-size:0.72rem;padding:0.2rem 0.35rem">
                ${b.roles.map(r => `<option value="${r}" ${r === b.role ? "selected" : ""}>${ROLE_BADGE[r][0]}</option>`).join("")}
              </select>`;
            })()}
            ${(() => {
              // The owner's own limit on what strategies buy through this wallet in a day, on chain. Empty = none.
              const b = bookById.get(w.id);
              if (b?.role !== "automated" || b.kind !== "eoa") return "";
              return `<label style="display:flex;align-items:center;gap:0.35rem" title="The most strategies may buy through this wallet in a day on Uniswap, in dollars. Empty: no limit. Sales are never limited.">
                Buys a day $<input type="text" inputmode="decimal" autocomplete="off" placeholder="no limit" value="${w.daily_buy_limit_usd ?? ""}" data-wallet="${escHtml(w.id)}" data-was="${w.daily_buy_limit_usd ?? ""}" onchange="setWalletDailyLimit(this)" style="width:5.5rem;background:#0b0b0b;border:1px solid rgba(255,255,255,0.15);border-radius:6px;color:#fafafa;padding:0.2rem 0.4rem;font-size:0.75rem" />
              </label>`;
            })()}
            <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer" title="${bookById.get(w.id)?.role === "automated" ? "Signs this app's Hyperliquid trades and pays for signals (USDC on Base). Other exchanges use their own API keys." : "Set this wallet to Automated before choosing it for Hyperliquid"}">
              <input type="radio" name="tradingWallet" value="${w.id}" ${isTrading ? "checked" : ""} onchange="setTradingWallet('${w.id}')" style="accent-color:#A8F1F7" />
              Hyperliquid
            </label>
            <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer">
              <input type="checkbox" ${w.show_on_portfolio ? "checked" : ""} onchange="setWalletFlag('${w.id}','show_on_portfolio',this.checked)" style="accent-color:#A8F1F7" />
              Dashboard
            </label>
            <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer">
              <input type="checkbox" ${w.show_on_uniswap ? "checked" : ""} onchange="setWalletFlag('${w.id}','show_on_uniswap',this.checked)" style="accent-color:#A8F1F7" />
              Uniswap
            </label>
          </div>
          <button onclick="deleteWalletRow('${w.id}',${isTrading ? "true" : "false"})" ${isTrading ? "disabled title='Cannot delete active trading wallet'" : ""} style="background:none;border:1px solid rgba(248,113,113,${isTrading ? "0.1" : "0.3"});color:${isTrading ? "rgba(248,113,113,0.25)" : "#f87171"};border-radius:6px;padding:0.25rem 0.6rem;font-size:0.72rem;cursor:${isTrading ? "not-allowed" : "pointer"}">Delete</button>
        </div>`;
    }).join("");
  })();

  // Where the wallet keys and the vault password are held (key-migration.mjs)
  const keysCard = (() => {
    let st;
    try { st = migrationStatus(); } catch (e) {
      return `<div style="margin-bottom:1.1rem;padding:0.8rem 1rem;border:1px solid rgba(248,113,113,0.35);border-radius:9px;font-size:0.78rem;color:#f87171">Could not read where the keys are held: ${escHtml(e.message)}</div>`;
    }
    const box = (colour, inner) => `<div style="margin-bottom:1.1rem;padding:0.8rem 1rem;border:1px solid ${colour};border-radius:9px;font-size:0.78rem;line-height:1.5;color:rgba(255,255,255,0.75)">${inner}</div>`;
    if (st.missing.length) {
      return box("rgba(248,113,113,0.45)", `<strong style="color:#f87171">A key is missing from the Keychain.</strong> The app expects to find it there and cannot: ${st.missing.map(escHtml).join(", ")}. That wallet cannot sign until its key is added again (delete the wallet below and add it with its key).`);
    }
    if (!st.can_move) {
      return box("rgba(255,255,255,0.12)", `Wallet keys are stored in this app's files. This computer has no Keychain to hold them.`);
    }
    if (st.clean) {
      return box("rgba(74,222,128,0.3)", `<strong style="color:#4ade80">Keys are in the macOS Keychain.</strong> This app's files hold no wallet key and no vault password. Copies of these files made before the move (Time Machine, other backups) still contain the old keys.`);
    }
    const parts = [];
    const n = st.wallets.filter(w => w.where === "file").length;
    if (n) parts.push(`${n} wallet key${n === 1 ? "" : "s"} in the database file`);
    if (st.env_key) parts.push("a wallet key in the .env file");
    if (st.env_password) parts.push("the vault password in the .env file");
    return box("rgba(217,251,253,0.45)", `<strong style="color:#d9fbfd">Keys are stored in plain files:</strong> ${parts.join(", ")}. Anything that can read or copy those files has them.
      <div style="margin-top:0.6rem"><button type="button" class="btn btn-cyan" onclick="keysMovePreview()">Move keys to the Keychain…</button></div>`);
  })();

  // Touch ID for wallet keys (key-migration.mjs, secrets.mjs)
  const fingerprintCard = (() => {
    let fp;
    try { fp = fingerprintStatus(); } catch { return ""; }
    if (!fp.supported && !fp.on) return "";
    const box = (colour, inner) => `<div style="margin-bottom:1.1rem;padding:0.8rem 1rem;border:1px solid ${colour};border-radius:9px;font-size:0.78rem;line-height:1.5;color:rgba(255,255,255,0.75)">${inner}</div>`;
    const n = k => `${k} wallet key${k === 1 ? "" : "s"} and vault password${k === 1 ? "" : "s"}`;
    if (fp.error) return box("rgba(248,113,113,0.45)", `<strong style="color:#f87171">Fingerprint protection cannot be read.</strong> ${escHtml(fp.error)}`);
    if (fp.on && fp.locked) {
      return box("rgba(248,113,113,0.45)", `<strong style="color:#f87171">Wallet keys are locked.</strong> Touch ID was not given, so no key wallet can sign and strategies that use one cannot trade.
        <div style="margin-top:0.6rem"><button type="button" class="btn btn-cyan" onclick="fpUnlock(this)">Unlock with Touch ID</button></div>`);
    }
    if (fp.on) {
      return box("rgba(74,222,128,0.3)", `<strong style="color:#4ade80">Wallet keys need your fingerprint.</strong> ${n(fp.sealed)} sealed with Touch ID${fp.plain ? `, <strong style="color:#d9fbfd">${fp.plain} not yet</strong>` : ""}. One touch when the app starts opens the keys strategies trade with; Cosmos, Bitcoin and Solana wallets ask each time they sign.
        <div style="margin-top:0.6rem;display:flex;gap:0.5rem">${fp.plain ? `<button type="button" class="btn btn-cyan" onclick="fpOnPreview()">Seal the rest…</button>` : ""}<button type="button" class="btn" style="border:1px solid rgba(255,255,255,0.25);color:rgba(255,255,255,0.75)" onclick="fpOffPreview()">Turn off…</button></div>`);
    }
    if (fp.in_files) return "";       // keys still in files: the card above asks for the move first
    return box("rgba(217,251,253,0.45)", `<strong style="color:#d9fbfd">Wallet keys can be read without your fingerprint.</strong> Any program running under your Mac login can ask the Keychain for them. Touch ID can be required instead.
      <div style="margin-top:0.6rem"><button type="button" class="btn btn-cyan" onclick="fpOnPreview()">Require my fingerprint…</button></div>`);
  })();

  // Vultisig MPC vault status
  const vstatus = await (async () => {
    try {
      const { vaultStatus } = await import("./vultisig-vault.mjs");
      return await vaultStatus(vaultPassword());
    } catch (e) { return { exists: false, error: e.message }; }
  })();

  const vaultStatusHtml = (() => {
    if (vstatus.error && !vstatus.exists) {
      return `<div style="font-size:0.72rem;padding:0.6rem 0.8rem;background:rgba(248,113,113,0.06);border:1px solid rgba(248,113,113,0.2);border-radius:8px;color:#f87171">Vultisig SDK error: ${vstatus.error}</div>`;
    }
    if (!vstatus.exists) {
      return `<div style="font-size:0.78rem;color:rgba(255,255,255,0.4);padding:0.6rem 0.8rem;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.07);border-radius:8px">No MPC vault yet. Create one below — the key is split 2-of-2 between this machine and VultiServer; no full private key is ever stored.</div>`;
    }
    if (vstatus.error) {
      return `<div style="font-size:0.72rem;padding:0.6rem 0.8rem;background:rgba(248,113,113,0.06);border:1px solid rgba(248,113,113,0.2);border-radius:8px;color:#f87171">Vault file present but failed to load: ${vstatus.error}<br>Check VULTISIG_PASS.</div>`;
    }
    const ok = vstatus.isDeviceShare;
    return `<div style="font-size:0.78rem;padding:0.7rem 0.85rem;background:rgba(${ok ? "74,222,128" : "248,113,113"},0.06);border:1px solid rgba(${ok ? "74,222,128" : "248,113,113"},0.2);border-radius:8px;color:${ok ? "#4ade80" : "#f87171"}">
      ${ok ? "✓ Device-share vault ready" : "Wrong share — this is the SERVER party and will not co-sign"}
      <div style="font-family:monospace;font-size:0.7rem;color:rgba(255,255,255,0.45);margin-top:0.35rem">addr ${vstatus.address}<br>party ${vstatus.localPartyId}</div>
    </div>`;
  })();

  // Vultisig vault as a selectable trading wallet in the DeFi Wallet list.
  const vaultWalletRow = (vstatus.exists && vstatus.isDeviceShare && !vstatus.error) ? `
    <div style="display:flex;align-items:center;gap:0.75rem;padding:0.7rem 0.85rem;border:1px solid rgba(255,255,255,${vaultActive ? "0.15" : "0.07"});border-radius:8px;background:rgba(255,255,255,${vaultActive ? "0.04" : "0.02"});margin-bottom:0.5rem">
      <div style="flex:1;min-width:0">
        <div style="font-size:0.82rem;font-weight:600;color:#fafafa;display:flex;align-items:center;gap:0.5rem">
          Vultisig MPC Vault
          ${vaultActive ? `<span style="font-size:0.68rem;background:rgba(168,241,247,0.1);color:#A8F1F7;border:1px solid rgba(168,241,247,0.25);border-radius:4px;padding:0.1rem 0.45rem">Active</span>` : ""}
        </div>
        <div style="font-size:0.72rem;font-family:monospace;color:rgba(255,255,255,0.35);margin-top:0.15rem">${vstatus.address.slice(0,6)}…${vstatus.address.slice(-4)} · ${vstatus.localPartyId}</div>
      </div>
      <div style="display:flex;align-items:center;gap:1rem;font-size:0.75rem;color:rgba(255,255,255,0.45)">
        <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer" title="Signs this app's Hyperliquid trades and pays for signals (USDC on Base). Other exchanges use their own API keys.">
          <input type="radio" name="tradingWallet" value="vultisig" ${vaultActive ? "checked" : ""} onchange="setTradingWallet('vultisig')" style="accent-color:#A8F1F7" />
          Hyperliquid
        </label>
        <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer">
          <input type="checkbox" ${val("VAULT_SHOW_ON_PORTFOLIO") === "true" ? "checked" : ""} onchange="setVaultFlag('portfolio',this.checked)" style="accent-color:#A8F1F7" />
          Dashboard
        </label>
        <label style="display:flex;align-items:center;gap:0.35rem;cursor:pointer">
          <input type="checkbox" ${val("VAULT_SHOW_ON_UNISWAP") === "true" ? "checked" : ""} onchange="setVaultFlag('uniswap',this.checked)" style="accent-color:#A8F1F7" />
          Uniswap
        </label>
      </div>
    </div>` : "";

  const { analystStatus, reviewSchedule } = await import("./analyst.mjs");
  const ai = analystStatus();
  const claudePane = `
      <div style="font-size:0.8rem;line-height:1.55;color:rgba(255,255,255,0.6)">
        Let the Claude Code installed on this Mac explain alerts in plain language: what is happening, how serious it is, and your options.
        It runs under <b>your own Claude sign-in</b> — no API key, nothing shared with anyone else, and nothing extra to pay beyond your plan.
        It is given the alert and your position figures only, with every tool switched off: it cannot read files, run commands or trade.
      </div>
      <div style="font-size:0.78rem;padding:0.55rem 0.75rem;border-radius:8px;border:1px solid ${ai.claude.found ? "rgba(74,222,128,0.3)" : "rgba(248,113,113,0.3)"};color:${ai.claude.found ? "#4ade80" : "#f87171"}">
        ${ai.claude.found
          ? `Claude Code found — ${escHtml(ai.claude.version ?? "version unknown")}<br><span style="color:rgba(255,255,255,0.35)">${escHtml(ai.claude.path)}</span>`
          : `Claude Code was not found on this Mac. Install it and sign in (run <code>claude</code> once in Terminal), then reload this page.`}
      </div>
      <label style="display:flex;align-items:center;gap:0.6rem;font-size:0.85rem;color:#fafafa;cursor:pointer">
        <input type="hidden" name="CLAUDE_ANALYST_PRESENT" value="1" />
        <input type="checkbox" name="CLAUDE_ANALYST" value="true" ${ai.enabled ? "checked" : ""} ${ai.claude.found ? "" : "disabled"} />
        Use my Claude Code to explain alerts
      </label>
      <div>
        <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Model</label>
        <select name="CLAUDE_ANALYST_MODEL" style="width:100%">
          ${[["haiku", "Haiku — fastest, lightest on your plan"], ["sonnet", "Sonnet — balanced (default)"], ["opus", "Opus — most thorough, uses more of your plan"]]
            .map(([v, l]) => `<option value="${v}" ${ai.model === v ? "selected" : ""}>${l}</option>`).join("")}
        </select>
      </div>
      ${field("Most explanations per day", "CLAUDE_ANALYST_DAILY_CAP", String(ai.dailyCap), "number",
        `Protects your plan's usage. Used today: ${ai.usedToday} of ${ai.dailyCap}. The same problem on the same strategy is explained once per 6 hours.`)}
      <div style="font-size:0.72rem;color:rgba(255,255,255,0.35)">
        Critical alerts (a position with no stop-loss) are explained automatically in the desktop app. Any other alert has an <b>Explain</b> button in the banner.
      </div>

      <div style="border-top:1px solid rgba(255,255,255,0.1);padding-top:1rem">
        <p class="section-label" style="margin-bottom:0.6rem">Skills</p>
        <div style="font-size:0.76rem;line-height:1.5;color:rgba(255,255,255,0.45);margin-bottom:0.8rem">
          Each skill is one job your Claude Code does for the app. The app gathers the figures and hands them over; Claude reads them and writes.
          Every skill runs with all tools switched off and counts toward the daily limit above.
        </div>
        ${ai.skills.map(sk => sk.id === "alert_explainer"
          ? `<div style="font-size:0.82rem;padding:0.6rem 0.75rem;border:1px solid rgba(255,255,255,0.1);border-radius:8px;margin-bottom:0.5rem">
               <b>${escHtml(sk.name)}</b> <span style="font-size:0.72rem;color:${sk.enabled ? "#4ade80" : "rgba(255,255,255,0.35)"}">${sk.enabled ? "on" : "off"} — the switch at the top of this section</span>
               <div style="font-size:0.74rem;color:rgba(255,255,255,0.5);margin-top:0.25rem">${escHtml(sk.does)}</div>
             </div>`
          : `<div style="font-size:0.82rem;padding:0.6rem 0.75rem;border:1px solid rgba(255,255,255,0.1);border-radius:8px;margin-bottom:0.5rem">
               <label style="display:flex;align-items:center;gap:0.6rem;color:#fafafa;cursor:pointer">
                 <input type="hidden" name="${sk.env}_PRESENT" value="1" />
                 <input type="checkbox" name="${sk.env}" value="true" ${sk.enabled ? "checked" : ""} ${ai.claude.found ? "" : "disabled"} />
                 <b>${escHtml(sk.name)}</b>
               </label>
               <div style="font-size:0.74rem;color:rgba(255,255,255,0.5);margin-top:0.25rem">${escHtml(sk.does)}</div>
               <div style="font-size:0.72rem;color:rgba(255,255,255,0.35);margin-top:0.2rem">${escHtml(sk.runs)}</div>
             </div>`).join("")}
      </div>

      <div style="border-top:1px solid rgba(255,255,255,0.1);padding-top:1rem">
        <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Review my strategies automatically</label>
        <input type="hidden" name="REVIEW_SCHEDULE_PRESENT" value="1" />
        <select name="REVIEW_SCHEDULE" style="width:100%">
          <option value="off" ${reviewSchedule() === "off" ? "selected" : ""}>Off — only when I press Review</option>
          <option value="weekly" ${reviewSchedule() === "weekly" ? "selected" : ""}>Weekly, and after three losing closes in a row</option>
        </select>
        <div style="font-size:0.72rem;color:rgba(255,255,255,0.35);margin-top:0.35rem">
          A review reads the exchange's trade records and tests variations of your rules on past prices. It works without Claude Code, and it never trades or changes a rule.
          You will get a notice when one is ready. Find it under Strategies → the magnifier button.
        </div>
      </div>
  `;

  const panes = {
    claude: claudePane,
    general: `
      ${field("Default Margin to Risk (USD)", "HL_POSITION_SIZE_USD", val("HL_POSITION_SIZE_USD") || "10", "text", "Margin per trade — notional = margin × leverage. Used when a strategy has no size override.")}
    `,
    hl: `
      <p style="font-size:0.78rem;color:rgba(255,255,255,0.4);margin-bottom:1.25rem">Used for Hyperliquid, Uniswap, and x402 signal payments.</p>
      ${keysCard}
      ${fingerprintCard}
      <p class="section-label" style="margin-bottom:0.75rem">Wallets</p>
      <p style="font-size:0.74rem;color:rgba(255,255,255,0.4);margin:-0.3rem 0 0.7rem"><strong style="color:#d9fbfd">Manual</strong>: you start and approve each action. <strong style="color:#4ade80">Automated</strong>: strategies may use the wallet unattended; keep only working funds in it. Only an Automated wallet can be chosen for <strong>Hyperliquid</strong>: the one wallet that signs this app's Hyperliquid trades and pays for signals.</p>
      ${vaultWalletRow}
      ${walletRows}
      ${vaultsSection.html}
      ${cosmosSection.html}
      ${bitcoinSection.html}
      ${solanaSection.html}
      ${watchedSection}
      ${vaultsSection.script ? `<script>${vaultsSection.script}</script>` : ""}
      ${cosmosSection.script ? `<script>${cosmosSection.script}</script>` : ""}
      ${bitcoinSection.script ? `<script>${bitcoinSection.script}</script>` : ""}
      ${solanaSection.script ? `<script>${solanaSection.script}</script>` : ""}
      <button type="button" onclick="toggleAddWallet()" style="margin-top:0.5rem;background:transparent;border:1px solid rgba(168,241,247,0.25);color:#A8F1F7;border-radius:7px;padding:0.4rem 0.9rem;font-size:0.78rem;cursor:pointer">+ Add Wallet</button>
      <div id="addWalletForm" style="display:none;margin-top:1rem;padding:1rem;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:8px;display:flex;flex-direction:column;gap:0.65rem">
        <div>
          <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Name</label>
          <input id="newWalletName" type="text" placeholder="e.g. Hot Wallet" style="width:100%" />
        </div>
        <div>
          <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Private Key</label>
          <input id="newWalletKey" type="password" placeholder="0x…" style="width:100%;font-family:monospace" />
        </div>
        <div style="display:flex;gap:0.5rem">
          <button type="button" onclick="addWallet()" style="background:#A8F1F7;color:#000;border:none;border-radius:7px;padding:0.45rem 1rem;font-size:0.78rem;font-weight:600;cursor:pointer">Add</button>
          <button type="button" onclick="toggleAddWallet()" style="background:transparent;border:1px solid rgba(255,255,255,0.12);color:rgba(255,255,255,0.4);border-radius:7px;padding:0.45rem 0.9rem;font-size:0.78rem;cursor:pointer">Cancel</button>
        </div>
      </div>
    `,
    vultisig: `
      <p style="font-size:0.78rem;color:rgba(255,255,255,0.4);margin-bottom:0.5rem">2-of-2 MPC Fast Vault. This machine holds one key share, VultiServer the other — neither alone can sign. Replaces a raw private key for Hyperliquid + x402.</p>
      ${vaultStatusHtml}

      <div style="margin-top:1rem;padding:1rem;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:8px;display:flex;flex-direction:column;gap:0.65rem">
        <div style="font-size:0.8rem;font-weight:600;color:#fafafa">Import an existing device share</div>
        <div style="font-size:0.66rem;color:rgba(255,255,255,0.3)">Use the <code style="color:#A8F1F7">share1of2</code> / device-share .vult (party <code>sdk-XXXX</code>). A <code>Server-XXXX</code> share is rejected — it can't co-sign.</div>
        <div>
          <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Vault file (.vult)</label>
          <input id="vvFile" type="file" accept=".vult" style="width:100%;font-size:0.78rem" />
        </div>
        <div>
          <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Vault password</label>
          <input id="vvImportPass" type="password" placeholder="••••••••" style="width:100%;font-family:monospace" />
        </div>
        <button type="button" onclick="vaultImport(this)" style="align-self:flex-start;background:transparent;border:1px solid rgba(168,241,247,0.3);color:#A8F1F7;border-radius:7px;padding:0.45rem 1rem;font-size:0.78rem;font-weight:600;cursor:pointer">Import Vault</button>
      </div>

      <div style="margin-top:1rem;padding:1rem;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:8px;display:flex;flex-direction:column;gap:0.65rem">
        <div style="font-size:0.8rem;font-weight:600;color:#fafafa">Create a new Fast Vault</div>
        <div>
          <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Vault name</label>
          <input id="vvName" type="text" placeholder="AgentSignal Trader" style="width:100%" />
        </div>
        <div>
          <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Email (receives verification code)</label>
          <input id="vvEmail" type="email" placeholder="you@example.com" style="width:100%" />
        </div>
        <div>
          <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Vault password</label>
          <input id="vvPass" type="password" placeholder="••••••••" style="width:100%;font-family:monospace" />
          <div style="font-size:0.66rem;color:rgba(255,255,255,0.3);margin-top:0.2rem">Encrypts the share on disk and authorizes server co-signing. Kept in the macOS Keychain so the trader can sign unattended.</div>
        </div>
        <button type="button" onclick="vaultCreate(this)" style="align-self:flex-start;background:#A8F1F7;color:#000;border:none;border-radius:7px;padding:0.45rem 1rem;font-size:0.78rem;font-weight:600;cursor:pointer">Create Vault →</button>

        <div id="vvVerifyBox" style="display:none;border-top:1px solid rgba(255,255,255,0.08);padding-top:0.75rem;margin-top:0.25rem;flex-direction:column;gap:0.5rem">
          <div style="font-size:0.74rem;color:#d9fbfd">Vault created. Enter the code emailed to you to finish — stay on this page.</div>
          <div>
            <label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Verification code</label>
            <input id="vvCode" type="text" inputmode="numeric" placeholder="123456" style="width:100%;font-family:monospace;letter-spacing:0.2em" />
          </div>
          <button type="button" onclick="vaultVerify(this)" style="align-self:flex-start;background:#4ade80;color:#000;border:none;border-radius:7px;padding:0.45rem 1rem;font-size:0.78rem;font-weight:600;cursor:pointer">Verify & Save</button>
        </div>
      </div>
    `,
    kraken: `
      ${field("API Key", "KRAKEN_API_KEY", val("KRAKEN_API_KEY"), "password")}
      ${field("API Secret", "KRAKEN_API_SECRET", val("KRAKEN_API_SECRET"), "password")}
    `,
    alpaca: `
      ${field("API Key", "ALPACA_API_KEY", val("ALPACA_API_KEY"), "password")}
      ${field("API Secret", "ALPACA_API_SECRET", val("ALPACA_API_SECRET"), "password")}
      <div style="display:flex;align-items:center;gap:0.6rem">
        <input type="checkbox" name="ALPACA_PAPER" value="true" id="alpacaPaper" ${val("ALPACA_PAPER") === "true" ? "checked" : ""} style="width:auto;accent-color:#A8F1F7" />
        <label for="alpacaPaper" style="font-size:0.78rem;color:rgba(255,255,255,0.5);cursor:pointer">Paper trading mode</label>
      </div>
    `,
    cryptocom: `
      <p style="font-size:0.78rem;color:rgba(255,255,255,0.5);line-height:1.5;margin:0">Crypto.com <strong>Exchange</strong> account (not the phone App, which has no API). The app shows what the account holds on the Dashboard. A strategy set to Crypto.com buys and sells on its USD spot markets at market: for that the key needs <strong>trade</strong> permission; with read only, balances still show and orders are refused. Keep <strong>withdrawals off</strong>. Spot only, 1x, and the app never borrows. A strategy's position is all the account holds of that coin.</p>
      ${field("API Key", "CRYPTOCOM_API_KEY", val("CRYPTOCOM_API_KEY"), "password")}
      ${field("API Secret", "CRYPTOCOM_API_SECRET", val("CRYPTOCOM_API_SECRET"), "password")}
    `,
    coinbase: `
      ${field("API Key", "COINBASE_API_KEY", val("COINBASE_API_KEY"), "password")}
      ${field("API Passphrase", "COINBASE_API_PASSPHRASE", val("COINBASE_API_PASSPHRASE"), "password")}
      ${pemField("API Secret (PEM)", "COINBASE_API_SECRET", val("COINBASE_API_SECRET"), "EC private key from Coinbase Advanced Trade — paste the full PEM block")}
    `,
    agentsignal: `
      ${field("API Key", "AGENT_API_KEY", val("AGENT_API_KEY"), "password",
        "From agentsignal.app/account — verifies your subscription tier. Alpha &amp; Trader subscribers skip x402 on signal fetches and unlock Premium Fade signals.")}
      ${(function() {
        const keySet = !!val("AGENT_API_KEY");
        if (!keySet) return '<div style="font-size:0.72rem;color:rgba(255,255,255,0.3);margin-top:0.15rem">No key set — signal fetches use x402 ($0.01 each)</div>';
        return '<div style="font-size:0.72rem;color:rgba(74,222,128,0.7);margin-top:0.15rem">Key configured — tier verified on next dashboard load</div>';
      })()}
    `,
    payments: `
      <input type="hidden" name="X402_PAYMENT_NETWORK" id="x402NetworkInput" value="${current}" />
      <div>
        <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Payment Network</label>
        <button type="button" onclick="document.getElementById('networkModal').classList.add('open')"
          style="width:100%;display:flex;align-items:center;justify-content:space-between;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);border-radius:6px;color:#fafafa;font-size:0.85rem;padding:0.45rem 0.75rem;cursor:pointer;text-align:left">
          <span id="x402NetworkDisplay">${currentLabel}</span>
          <span style="color:rgba(255,255,255,0.3);font-size:0.75rem">Change ›</span>
        </button>
        <div style="font-size:0.68rem;color:rgba(255,255,255,0.3);margin-top:0.25rem">Your wallet must hold USDC on this network to pay for signal fetches.</div>
      </div>
    `,
    schwab: `
      ${field("API Key (Client ID)", "SCHWAB_API_KEY", val("SCHWAB_API_KEY"), "password")}
      ${field("App Secret", "SCHWAB_APP_SECRET", val("SCHWAB_APP_SECRET"), "password")}
      ${field("Redirect URI", "SCHWAB_REDIRECT_URI", val("SCHWAB_REDIRECT_URI") || "https://127.0.0.1:4101/schwab/callback", "text",
        "Register this exact URL in your Schwab Developer app settings. Must match exactly.")}
      ${schwabStatusHtml}
      <div style="margin-top:0.6rem;padding:0.75rem;background:rgba(217,251,253,0.04);border:1px solid rgba(217,251,253,0.15);border-radius:8px;font-size:0.75rem;color:rgba(255,255,255,0.5);line-height:1.6">
        <strong style="color:rgba(255,255,255,0.7)">To connect:</strong><br>
        1. At <a href="https://developer.schwab.com" target="_blank" rel="noopener noreferrer" style="color:#A8F1F7">developer.schwab.com</a>, register and create your own personal (individual) app<br>
        2. Give it this Redirect URI, exactly: <code style="color:#d9fbfd">https://127.0.0.1:4101/schwab/callback</code><br>
        3. Copy the app's key and secret into the fields above and save<br>
        4. Press Sign in to Schwab and approve in the browser that opens<br>
        5. Schwab sends you back to this computer. The browser warns about the certificate (this app made it itself): choose to continue<br>
        Schwab ends the sign-in after 7 days, so repeat step 4 each week. The app warns you a day before.
      </div>
      <button type="button" class="modal-confirm-green" style="margin-top:0.6rem" onclick="schwabSignIn()">Sign in to Schwab</button>
      <div id="schwabSignInStatus" style="margin-top:0.5rem;font-size:0.75rem;color:rgba(255,255,255,0.6)"></div>
    `,
    alchemy: `
      ${field("API Key", "ALCHEMY_API_KEY", val("ALCHEMY_API_KEY"), "password", "Required for Uniswap V4 positions and P&L history on the Uniswap tab.")}
      <div style="font-size:0.75rem;color:rgba(255,255,255,0.4);line-height:1.6;padding:0.75rem;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.07);border-radius:8px">
        <strong style="color:rgba(255,255,255,0.7);display:block;margin-bottom:0.35rem">What this unlocks</strong>
        <div style="display:flex;flex-direction:column;gap:0.3rem">
          <span>✓ <strong style="color:rgba(255,255,255,0.6)">V3 positions</strong> — works without a key (uses public Base RPC)</span>
          <span style="color:rgba(255,255,255,0.55)">↳ <strong style="color:#A8F1F7">V4 positions</strong> — requires Alchemy (NFT enumeration API)</span>
          <span style="color:rgba(255,255,255,0.55)">↳ <strong style="color:#A8F1F7">P&L history</strong> — requires Alchemy (Transfer history API)</span>
        </div>
        <div style="margin-top:0.6rem;padding-top:0.6rem;border-top:1px solid rgba(255,255,255,0.06)">
          Free tier is sufficient — get a key at
          <a href="https://www.alchemy.com" target="_blank" rel="noopener noreferrer" style="color:#A8F1F7;text-decoration:none">alchemy.com</a>,
          create a Base app, and paste the API key above.
        </div>
      </div>
    `,
  };

  return shell("Settings", `
    <div style="display:flex;gap:2rem;align-items:flex-start">

      <!-- Sidebar -->
      <div style="width:180px;flex-shrink:0;position:sticky;top:5rem;display:flex;flex-direction:column;gap:0.15rem">
        ${TABS.map(t => `
          <button id="stab-btn-${t.key}" type="button" onclick="switchSTab('${t.key}')"
            style="display:flex;align-items:center;gap:0.6rem;width:100%;text-align:left;background:transparent;border:none;border-left:2px solid transparent;border-radius:0 6px 6px 0;padding:0.65rem 0.85rem;margin:0.1rem 0;font-size:0.82rem;color:rgba(255,255,255,0.45);cursor:pointer;transition:all 0.12s">
            ${t.label}
          </button>`).join("")}
      </div>

      <!-- Main content -->
      <div style="flex:1;min-width:0">
        ${saved ? `<div style="color:#4ade80;font-size:0.82rem;margin-bottom:1.25rem;padding:0.6rem 0.85rem;background:rgba(74,222,128,0.08);border:1px solid rgba(74,222,128,0.2);border-radius:8px">✓ Settings saved. They apply from the next check; nothing needs restarting.</div>` : ""}
        ${schwabAuthorized ? `<div style="color:#d9fbfd;font-size:0.82rem;margin-bottom:1.25rem;padding:0.6rem 0.85rem;background:rgba(217,251,253,0.08);border:1px solid rgba(217,251,253,0.25);border-radius:8px">✓ Schwab authorized successfully. Tokens stored and ready.</div>` : ""}
        ${error ? `<div style="color:#f87171;font-size:0.82rem;margin-bottom:1.25rem">${error}</div>` : ""}

        <form method="POST" action="/settings">
          ${TABS.map(t => `
            <div id="stab-pane-${t.key}" style="display:none">
              <div style="font-size:0.9rem;font-weight:700;color:#fafafa;margin-bottom:1.25rem;display:flex;align-items:center;gap:0.5rem">
                ${t.label}
              </div>
              <div style="display:flex;flex-direction:column;gap:0.85rem">
                ${panes[t.key] || ""}
              </div>
            </div>`).join("")}

          <div style="display:flex;gap:0.75rem;margin-top:1.75rem;padding-top:1.25rem;border-top:1px solid rgba(255,255,255,0.07)">
            <button type="submit" style="background:#A8F1F7;color:#09090b;border:none;border-radius:8px;padding:0.6rem 1.5rem;font-weight:700;cursor:pointer;font-size:0.875rem">
              Save Settings
            </button>
            <a href="/strategies" style="display:inline-flex;align-items:center;padding:0.6rem 1rem;font-size:0.82rem;color:rgba(255,255,255,0.4);border:1px solid rgba(255,255,255,0.1);border-radius:8px;text-decoration:none">Cancel</a>
          </div>
        </form>
      </div>
    </div>

    <script>
    const S_TABS = ${JSON.stringify(TABS.map(t => t.key))};
    function switchSTab(key) {
      S_TABS.forEach(k => {
        const pane = document.getElementById('stab-pane-' + k);
        const btn  = document.getElementById('stab-btn-' + k);
        if (pane) pane.style.display = k === key ? '' : 'none';
        if (btn) {
          btn.style.color      = k === key ? '#A8F1F7' : 'rgba(255,255,255,0.45)';
          btn.style.background = k === key ? 'rgba(168,241,247,0.06)' : 'transparent';
          btn.style.borderLeftColor = k === key ? '#A8F1F7' : 'transparent';
        }
      });
    }
    // A link such as /settings#swaps opens on that tab.
    switchSTab(S_TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'general');
    function toggleSecret(id) {
      const el = document.getElementById(id);
      const btn = el.nextElementSibling;
      if (el.type === 'password') { el.type = 'text'; btn.textContent = 'Hide'; }
      else { el.type = 'password'; btn.textContent = 'Show'; }
    }
    function toggleAddWallet() {
      const f = document.getElementById('addWalletForm');
      f.style.display = f.style.display === 'none' ? 'flex' : 'none';
      f.style.flexDirection = 'column';
    }
    let schwabPoll = null;
    async function schwabSignIn() {
      const out = document.getElementById('schwabSignInStatus');
      out.textContent = 'Starting…';
      const r = await fetch('/api/schwab/signin', { method: 'POST' }).then(x => x.json()).catch(e => ({ ok: false, error: e.message }));
      if (!r.ok) { out.textContent = r.error; return; }
      window.open(r.url, '_blank', 'noopener');
      out.textContent = 'Waiting for Schwab. ';
      const link = document.createElement('a');
      link.href = r.url; link.target = '_blank'; link.rel = 'noopener'; link.textContent = 'Open the sign-in page again';
      link.style.color = '#A8F1F7';
      out.appendChild(link);
      clearInterval(schwabPoll);
      schwabPoll = setInterval(async () => {
        const s = await fetch('/api/schwab/signin').then(x => x.json()).catch(() => null);
        if (!s || s.state === 'waiting') return;
        clearInterval(schwabPoll);
        out.textContent = s.state === 'done' ? '✓ Schwab connected.' : 'Sign-in failed: ' + (s.error || 'not started');
      }, 2000);
    }

    async function addWallet() {
      const name = document.getElementById('newWalletName').value.trim();
      const key  = document.getElementById('newWalletKey').value.trim();
      if (!name) { showToast('Name required', 'err'); return; }
      if (!key.startsWith('0x') || key.length !== 66) { showToast('Invalid key — must be 0x + 64 hex chars', 'err'); return; }
      const res = await fetch('/api/wallets', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ name, key }) });
      const d = await res.json();
      if (d.ok) { showToast('Wallet added', 'ok'); setTimeout(() => location.reload(), 800); }
      else showToast(d.error || 'Failed', 'err');
    }
    async function setVaultFlag(flag, value) {
      const res = await fetch('/api/vault/flags', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ flag, value }) });
      const d = await res.json();
      if (d.ok) showToast('Saved', 'ok');
      else showToast(d.error || 'Failed', 'err');
    }
    async function vaultImport(btn) {
      const fileEl = document.getElementById('vvFile');
      const password = document.getElementById('vvImportPass').value;
      const f = fileEl.files && fileEl.files[0];
      if (!f) { showToast('Choose a .vult file', 'err'); return; }
      btn.disabled = true; btn.textContent = 'Importing…';
      try {
        const content = await f.text();
        const res = await fetch('/api/vault/import', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ content, password }) });
        const d = await res.json();
        if (d.ok) { showToast('Imported — device share ' + d.localPartyId, 'ok'); setTimeout(() => location.reload(), 1200); }
        else { showToast(d.error || 'Failed', 'err'); btn.disabled = false; btn.textContent = 'Import Vault'; }
      } catch (e) { showToast(e.message, 'err'); btn.disabled = false; btn.textContent = 'Import Vault'; }
    }
    async function vaultCreate(btn) {
      const name  = document.getElementById('vvName').value.trim();
      const email = document.getElementById('vvEmail').value.trim();
      const password = document.getElementById('vvPass').value;
      if (!name || !email || !password) { showToast('Name, email and password required', 'err'); return; }
      btn.disabled = true; btn.textContent = 'Creating… (keygen ~20s)';
      try {
        const res = await fetch('/api/vault/create', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ name, email, password }) });
        const d = await res.json();
        if (d.ok) {
          showToast('Vault created — check email for code', 'ok');
          const box = document.getElementById('vvVerifyBox');
          box.style.display = 'flex';
          document.getElementById('vvCode').focus();
        } else { showToast(d.error || 'Failed', 'err'); }
      } catch (e) { showToast(e.message, 'err'); }
      btn.disabled = false; btn.textContent = 'Create Vault →';
    }
    async function vaultVerify(btn) {
      const code = document.getElementById('vvCode').value.trim();
      const password = document.getElementById('vvPass').value;
      if (!code) { showToast('Enter the verification code', 'err'); return; }
      btn.disabled = true; btn.textContent = 'Verifying…';
      try {
        const res = await fetch('/api/vault/verify', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ code, password }) });
        const d = await res.json();
        if (d.ok) { showToast('Vault saved — device share ' + d.localPartyId, 'ok'); setTimeout(() => location.reload(), 1200); }
        else { showToast(d.error || 'Failed', 'err'); btn.disabled = false; btn.textContent = 'Verify & Save'; }
      } catch (e) { showToast(e.message, 'err'); btn.disabled = false; btn.textContent = 'Verify & Save'; }
    }
    async function setTradingWallet(id) {
      // Ask first. On 2026-11-27 a stray click on this option moved all automated trading to another
      // account: the balance seemed to vanish and a resting order stopped being followed.
      const walletNames = ${JSON.stringify(Object.fromEntries(book.map(b => [b.id, b.name]))).replace(/</g, "\\u003c")};
      const name = walletNames[id] || id;
      if (!confirm('Change the trading wallet to "' + name + '"? All automated strategies will sign and trade with it from now on, on its own exchange account. Balances, open orders and positions of the current trading wallet stay where they are, and the app stops showing and following them.')) { location.reload(); return; }
      const url = id === 'vultisig' ? '/api/vault/activate' : '/api/wallets/' + id;
      const opts = id === 'vultisig'
        ? { method: 'POST' }
        : { method: 'PATCH', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ use_for_trading: true }) };
      const res = await fetch(url, opts);
      const d = await res.json();
      if (d.ok) { showToast(id === 'vultisig' ? 'Vultisig vault is now the trading wallet' : 'Trading wallet updated', 'ok'); setTimeout(() => location.reload(), 800); }
      else { showToast(d.error || 'Failed', 'err'); setTimeout(() => location.reload(), 3500); }   // put the selection back where it really is
    }
    // ── Hyperliquid trading-only key ──
    function hlModal(html) {
      let m = document.getElementById('hlAgentModal');
      if (!m) {
        m = document.createElement('div');
        m.id = 'hlAgentModal';
        m.className = 'modal-overlay';
        document.body.appendChild(m);
      }
      m.innerHTML = '<div class="modal modal-flow">' + html + '</div>';
      m.style.display = 'flex';
    }
    function hlModalClose() { const m = document.getElementById('hlAgentModal'); if (m) m.style.display = 'none'; }
    const hlEsc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const hlShort = a => a.slice(0, 6) + '…' + a.slice(-4);
    const hlBtns = (primary) => '<div class="modal-actions"><button class="modal-cancel" onclick="hlModalClose()">Cancel</button>' + (primary || '') + '</div>';

    async function hlAgentPreview(walletId) {
      hlModal('Checking your Hyperliquid account…');
      const d = await fetch('/api/hl-agent/preview?wallet=' + encodeURIComponent(walletId)).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
      if (!d.ok) { hlModal('<span style="color:#f87171">' + hlEsc(d.error) + '</span>' + hlBtns()); return; }
      const p = d.preview;
      hlModal(
        '<p class="section-label">Use a trading-only key for Hyperliquid</p>' +
        '<p>Hyperliquid lets an account approve a second key that can <b>place and close trades</b> but <b>cannot withdraw or send funds</b>. This app would trade with that key, so the key to your wallet no longer needs to be here.</p>' +
        '<p style="margin-top:0.7rem"><b>What happens when you continue</b></p>' +
        '<ul style="margin:0.3rem 0 0 1.1rem;padding:0">' +
          '<li>This app makes a new key on this Mac.</li>' +
          '<li>Your wallet <b>' + hlEsc(p.wallet_name) + '</b> signs one message telling Hyperliquid to approve it for account ' + hlShort(p.account) + ', under the name "' + hlEsc(p.agent_name) + '". No funds move.</li>' +
          '<li>The app checks that Hyperliquid lists the new key, then trades with it from now on.</li>' +
          (p.replaces ? '<li style="color:#d9fbfd">The key already approved under that name (' + hlShort(p.replaces) + ') stops working.</li>' : '') +
        '</ul>' +
        '<p style="margin-top:0.7rem"><b>What does not change yet</b></p>' +
        '<ul style="margin:0.3rem 0 0 1.1rem;padding:0"><li>Your wallet key stays in this app until you remove it. Check that a trade works first, then remove it from this page.</li><li>Open positions and their stop orders are untouched.</li></ul>' +
        '<p style="margin-top:0.7rem;color:rgba(255,255,255,0.6)">Good to know: a stolen trading-only key still cannot take funds out, but it could place bad trades. Keep only what you are trading with in the Hyperliquid account. Hyperliquid may drop the key if the account is emptied; the app will tell you.</p>' +
        hlBtns('<button class="modal-confirm-green" data-wallet="' + hlEsc(walletId) + '" onclick="hlAgentCreate(this, this.dataset.wallet)">Approve and switch</button>'));
    }
    async function hlAgentCreate(btn, walletId) {
      btn.disabled = true; btn.textContent = 'Approving…';
      const d = await fetch('/api/hl-agent/create', { method: 'POST', body: JSON.stringify({ wallet_id: walletId }) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
      if (d.ok) {
        hlModal('<p class="section-label">Done</p><p>This app now trades Hyperliquid account ' + hlShort(d.account) + ' with the trading-only key ' + hlShort(d.agent_address) + '.</p><p style="margin-top:0.6rem">Next: on the Strategies page, press <b>Run Now</b> on a strategy and check it completes. Then come back here to remove the wallet key from the app.</p><div style="display:flex;justify-content:flex-end;margin-top:1.2rem"><button class="btn btn-cyan" onclick="location.reload()">OK</button></div>');
      } else {
        hlModal('<span style="color:#f87171">' + hlEsc(d.error) + '</span><p style="margin-top:0.6rem;color:rgba(255,255,255,0.6)">Nothing in this app was changed.</p>' + hlBtns());
      }
    }
    async function hlAgentRemoveMain(walletId) {
      const d = await fetch('/api/hl-agent/preview?wallet=' + encodeURIComponent(walletId)).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
      if (!d.ok) { hlModal('<span style="color:#f87171">' + hlEsc(d.error) + '</span>' + hlBtns()); return; }
      hlModal(
        '<p class="section-label">Remove this wallet key from the app</p>' +
        '<p><b style="color:#d9fbfd">Make sure this key is saved somewhere else first</b> (your wallet app, a password manager). This app cannot show it again or get it back.</p>' +
        '<p style="margin-top:0.7rem">Hyperliquid trading carries on with the trading-only key. These stop working from this app:</p>' +
        '<ul style="margin:0.3rem 0 0 1.1rem;padding:0">' + d.without_main_key.map(x => '<li>' + hlEsc(x) + '</li>').join('') + '</ul>' +
        '<p style="margin-top:0.7rem;color:rgba(255,255,255,0.6)">Copies of this key that already exist in old backups of the files this app keeps are not removed by this. If that matters, move the funds to a new wallet.</p>' +
        '<p style="margin-top:0.9rem">Type <b>REMOVE</b> to confirm: <input id="hlRemoveConfirm" style="margin-left:0.4rem;width:8rem" autocomplete="off" /></p>' +
        hlBtns('<button class="modal-confirm-red" data-wallet="' + hlEsc(walletId) + '" onclick="hlAgentDoRemove(this, this.dataset.wallet)">Remove key</button>'));
    }
    async function hlAgentDoRemove(btn, walletId) {
      const confirmText = document.getElementById('hlRemoveConfirm').value.trim();
      btn.disabled = true;
      const d = await fetch('/api/hl-agent/remove-main', { method: 'POST', body: JSON.stringify({ wallet_id: walletId, confirm: confirmText }) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
      if (d.ok) { showToast('Wallet key removed from the app', 'ok'); setTimeout(() => location.reload(), 900); }
      else { btn.disabled = false; showToast(d.error || 'Failed', 'err'); }
    }

    // ── Wallet roles and watched addresses (wallet-book.mjs) ──
    const wbPost = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
    async function setWalletRole(sel) {
      const role = sel.value;
      if (role === 'automated' && !confirm('Automated means strategies may sign with this wallet unattended, with no approval from you. Keep only working funds in it. Continue?')) { sel.value = sel.dataset.was; return; }
      const d = await wbPost('/api/wallet-book/role', { id: sel.dataset.wallet, role });
      if (d.ok) { showToast('Saved', 'ok'); setTimeout(() => location.reload(), 600); }
      else { sel.value = sel.dataset.was; showToast(d.error || 'Failed', 'err'); }
    }
    async function setWalletDailyLimit(input) {
      const text = input.value.trim();
      const d = await wbPost('/api/wallet-book/daily-limit', { id: input.dataset.wallet, usd: text === '' ? null : text });
      if (d.ok) { input.dataset.was = text; showToast(text === '' ? 'No daily limit' : 'Daily limit saved', 'ok'); }
      else { input.value = input.dataset.was; showToast(d.error || 'Failed', 'err'); }
    }
    async function addWatched(btn) {
      const text = document.getElementById('watchAddrs').value, label = document.getElementById('watchLabel').value;
      btn.disabled = true; btn.textContent = 'Checking…';
      const d = await wbPost('/api/wallet-book/watch', { text, label });
      btn.disabled = false; btn.textContent = 'Watch';
      if (!d.ok) return showToast(d.error || 'Failed', 'err');
      const skipped = d.skipped.length ? ' ' + d.skipped.length + ' skipped (' + d.skipped[0].reason + ')' : '';
      showToast(d.added.length + ' added.' + skipped, d.added.length ? 'ok' : 'err');
      if (d.added.length) setTimeout(() => location.reload(), 900);
    }
    async function findSmartWallets(btn) {
      btn.disabled = true; const was = btn.textContent; btn.textContent = 'Looking…';
      const d = await wbPost('/api/wallet-book/find-smart', {});
      btn.disabled = false; btn.textContent = was;
      if (!d.ok) return showToast(d.error || 'Failed', 'err');
      const failed = d.failed.length ? ' Could not check: ' + d.failed.map(f => f.name).join(', ') + '.' : '';
      showToast((d.added.length ? 'Found ' + d.added.length + ': ' + d.added.map(a => a.name).join(', ') + '.' : 'No new smart wallets found.') + failed, d.failed.length ? 'err' : 'ok');
      if (d.added.length) setTimeout(() => location.reload(), 1200);
    }
    async function removeWatched(btn) {
      const d = await wbPost('/api/wallet-book/remove', { id: btn.dataset.wallet });
      if (d.ok) { showToast('No longer watched', 'ok'); setTimeout(() => location.reload(), 600); }
      else showToast(d.error || 'Failed', 'err');
    }

    // ── Keys out of files ──
    async function keysMovePreview() {
      hlModal('<p>Checking…</p>');
      const d = await fetch('/api/keys/status').then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
      if (!d.ok) return hlModal('<p style="color:#f87171">' + hlEsc(d.error) + '</p>' + hlBtns(''));
      const st = d.status;
      const rows = st.wallets.filter(w => w.where === 'file').map(w =>
        '<li><strong>' + hlEsc(w.name) + '</strong> ' + (w.address ? hlShort(w.address) : '(address unknown)') + (w.trading_only_for ? ' — trading-only key' : '') + '</li>').join('');
      let extra = '';
      if (st.env_key) extra += '<li>The key in the .env file' + (st.env_key_copy_of ? ' (a copy of <strong>' + hlEsc(st.env_key_copy_of) + '</strong>)' : ' — <strong>not one of your wallets</strong>' + (st.env_key_address ? ', address ' + hlShort(st.env_key_address) : '') + '. It will be kept as a new wallet named "From .env file".') + '</li>';
      if (st.env_password) extra += '<li>The Vultisig vault password in the .env file</li>';
      hlModal('<h3 style="margin:0 0 0.8rem;font-size:1rem">Move keys to the macOS Keychain</h3>'
        + '<p>These will be moved:</p><ul style="margin:0.4rem 0 0.9rem 1.2rem">' + rows + extra + '</ul>'
        + '<p><strong>What happens, in order:</strong></p><ol style="margin:0.4rem 0 0.9rem 1.2rem">'
        + '<li>Each one is copied into the Keychain.</li>'
        + '<li>Each copy is read back from the Keychain and checked: it must give the same wallet address.</li>'
        + '<li>Only if every check passes, the keys are removed from the database file and the .env file.</li></ol>'
        + '<p>If any check fails, nothing is removed.</p>'
        + '<p style="color:#d9fbfd"><strong>Before you continue:</strong> after this, the Keychain on this Mac is the only place this app keeps these keys. Make sure each wallet is also saved somewhere of your own (your wallet app, or its recovery phrase).</p>'
        + '<p style="color:rgba(255,255,255,0.55)">This protects against copies of the app&#39;s files. It does not stop a program running under your Mac login from asking the Keychain.</p>'
        + '<p style="margin-top:0.9rem">Type <strong>MOVE</strong> to confirm: <input id="keysMoveConfirm" autocomplete="off" style="margin-left:0.4rem;background:#0b0b0b;border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:#fff;padding:0.3rem 0.5rem;width:7rem"></p>'
        + hlBtns('<button class="modal-confirm-green" onclick="keysMoveRun(this)">Move keys</button>'));
    }
    // ── Touch ID for wallet keys ──
    async function fpPost(path, body) {
      return fetch(path, { method: 'POST', body: JSON.stringify(body || {}) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
    }
    function fpOnPreview() {
      hlModal('<h3 style="margin:0 0 0.8rem;font-size:1rem">Require my fingerprint for wallet keys</h3>'
        + '<p><strong>What happens, in order:</strong></p><ol style="margin:0.4rem 0 0.9rem 1.2rem">'
        + '<li>This Mac makes a key inside its Secure Enclave that answers only to your fingerprint.</li>'
        + '<li>Each wallet key is sealed with it.</li>'
        + '<li>You touch the sensor once. Every sealed copy is opened and compared with the original.</li>'
        + '<li>Only if every one matches, the plain copies in the Keychain are replaced.</li></ol>'
        + '<p>If you cancel the touch or a check fails, nothing is changed.</p>'
        + '<p><strong>Afterwards:</strong> one touch when the app starts opens the keys your strategies trade with, and they stay open until you quit. If you do not touch, they stay locked and nothing trades. Cosmos, Bitcoin and Solana wallets ask each time they sign.</p>'
        + '<p style="color:#d9fbfd"><strong>Before you continue:</strong> fingerprint only, with no password to fall back on. If you add or remove a fingerprint on this Mac, or the Mac is replaced or erased, <strong>every sealed key is unreadable for good</strong>. Make sure each wallet is also saved somewhere of your own (your wallet app, or its recovery phrase). To change your fingerprints later, turn this off first.</p>'
        + '<p style="color:rgba(255,255,255,0.55)">Use the desktop app with this on. The command line and PM2 runners would ask for a touch on every run. Vault passwords and exchange keys are not covered. While the app is running, the opened keys are in its memory.</p>'
        + '<p style="margin-top:0.9rem">Type <strong>TOUCH</strong> to confirm: <input id="fpConfirm" autocomplete="off" style="margin-left:0.4rem;background:#0b0b0b;border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:#fff;padding:0.3rem 0.5rem;width:7rem"></p>'
        + hlBtns('<button class="modal-confirm-green" onclick="fpRun(this, true)">Seal the keys</button>'));
    }
    function fpOffPreview() {
      hlModal('<h3 style="margin:0 0 0.8rem;font-size:1rem">Turn off fingerprint protection</h3>'
        + '<p>One touch opens every sealed key. Each is stored in the Keychain as it was before, read back and checked, and the Secure Enclave key is removed.</p>'
        + '<p style="color:#d9fbfd">After this, any program running under your Mac login can ask the Keychain for the keys again.</p>'
        + '<p style="margin-top:0.9rem">Type <strong>OFF</strong> to confirm: <input id="fpConfirm" autocomplete="off" style="margin-left:0.4rem;background:#0b0b0b;border:1px solid rgba(255,255,255,0.2);border-radius:6px;color:#fff;padding:0.3rem 0.5rem;width:7rem"></p>'
        + hlBtns('<button class="modal-confirm-red" onclick="fpRun(this, false)">Turn off</button>'));
    }
    async function fpRun(btn, on) {
      const confirmText = document.getElementById('fpConfirm').value.trim();
      const label = btn.textContent;
      btn.disabled = true; btn.textContent = 'Touch the sensor…';
      const d = await fpPost('/api/keys/fingerprint', { on, confirm: confirmText });
      if (!d.ok) { btn.disabled = false; btn.textContent = label; return showToast(d.error || 'Failed', 'err'); }
      hlModal('<h3 style="margin:0 0 0.8rem;font-size:1rem">' + (on ? 'Wallet keys now need your fingerprint' : 'Fingerprint protection is off') + '</h3>'
        + '<p>' + (on ? d.sealed + ' key' + (d.sealed === 1 ? '' : 's') + ' sealed. Each sealed copy was opened with your touch and matched the original before the plain copy was replaced.'
                      : d.unsealed + ' key' + (d.unsealed === 1 ? '' : 's') + ' stored in the Keychain as before.') + '</p>'
        + '<div class="modal-actions"><button class="modal-confirm-green" onclick="location.reload()">Done</button></div>');
    }
    async function fpUnlock(btn) {
      btn.disabled = true; btn.textContent = 'Touch the sensor…';
      const d = await fpPost('/api/keys/unlock');
      if (!d.ok) { btn.disabled = false; btn.textContent = 'Unlock with Touch ID'; return showToast(d.error || 'Failed', 'err'); }
      location.reload();
    }

    async function keysMoveRun(btn) {
      const confirmText = document.getElementById('keysMoveConfirm').value.trim();
      btn.disabled = true; btn.textContent = 'Moving…';
      const d = await fetch('/api/keys/move', { method: 'POST', body: JSON.stringify({ confirm: confirmText }) }).then(r => r.json()).catch(e => ({ ok: false, error: e.message }));
      if (!d.ok) { btn.disabled = false; btn.textContent = 'Move keys'; return showToast(d.error || 'Failed', 'err'); }
      const moved = d.moved.map(w => '<li><strong>' + hlEsc(w.name) + '</strong> ' + hlShort(w.address) + ' — checked</li>').join('');
      const left = d.leftover_files.length
        ? '<p style="color:#d9fbfd"><strong>Other files in the app folder still contain one of these keys:</strong></p><ul style="margin:0.4rem 0 0.9rem 1.2rem">' + d.leftover_files.map(f => '<li>' + hlEsc(f) + '</li>').join('') + '</ul><p>The app does not use them. Delete them if you do not need them.</p>'
        : '<p style="color:#4ade80">Looked through the app folder and its data folder: none of the old keys were found in any file.</p>';
      hlModal('<h3 style="margin:0 0 0.8rem;font-size:1rem">Keys moved</h3>'
        + (moved ? '<ul style="margin:0.4rem 0 0.9rem 1.2rem">' + moved + '</ul>' : '')
        + (d.adopted ? '<p>The key from the .env file was kept as the wallet "From .env file" (' + hlShort(d.adopted.address) + ').</p>' : '')
        + (d.password_moved ? '<p>Vault password moved.</p>' : '')
        + (d.env_lines_removed.length ? '<p>Removed from .env: ' + hlEsc(d.env_lines_removed.join(', ')) + '</p>' : '')
        + left
        + '<p style="color:rgba(255,255,255,0.55)">Backups made before now (Time Machine and others) still hold the old files.</p>'
        + '<div style="display:flex;justify-content:flex-end;margin-top:1.2rem"><button class="btn btn-cyan" onclick="location.reload()">Done</button></div>');
    }

    async function setWalletFlag(id, flag, value) {
      const res = await fetch('/api/wallets/' + id, { method: 'PATCH', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ [flag]: value }) });
      const d = await res.json();
      if (d.ok) showToast('Saved', 'ok');
      else showToast(d.error || 'Failed', 'err');
    }
    async function deleteWalletRow(id, isActive) {
      if (isActive) { showToast('Cannot delete the active trading wallet', 'err'); return; }
      document.getElementById('modalTitle').textContent = 'Delete Wallet';
      document.getElementById('modalBody').innerHTML = 'Remove this wallet? This cannot be undone.';
      const confirmBtn = document.getElementById('modalConfirm');
      confirmBtn.textContent = 'Delete'; confirmBtn.className = 'modal-confirm-red';
      confirmBtn.onclick = async () => {
        document.getElementById('toggleModal').classList.remove('open');
        const res = await fetch('/api/wallets/' + id, { method: 'DELETE' });
        const d = await res.json();
        if (d.ok) { showToast('Wallet deleted', 'ok'); setTimeout(() => location.reload(), 800); }
        else showToast(d.error || 'Failed', 'err');
      };
      document.getElementById('toggleModal').classList.add('open');
    }
    </script>
  `, "settings");
}

function addStrategyPage(error = "") {
  return shell("Add Strategy", `
    <p class="section-label">Add Strategy</p>
    <div class="card" style="max-width:480px">
      <p style="font-size:0.85rem;color:rgba(255,255,255,0.5);margin-bottom:1.25rem">
        Find your strategy ID at <a href="${getSignalUrl()}/navigator" target="_blank">agentsignal.app/navigator</a>
        → Load & Edit → copy the ID from the Live Signal URL.
      </p>
      ${error ? `<p style="color:#f87171;font-size:0.8rem;margin-bottom:1rem">${error}</p>` : ""}
      <form method="POST" action="/add-strategy" style="display:flex;flex-direction:column;gap:0.85rem">
        <div>
          <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Strategy ID</label>
          <input name="id" placeholder="ba5a1fbc-7196-..." required style="width:100%" />
        </div>
        <div>
          <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Name</label>
          <input name="name" placeholder="BTC Momentum" required style="width:100%" />
        </div>
        <div>
          <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Symbol</label>
          <input name="symbol" placeholder="BTC-USD" value="BTC-USD" style="width:100%" />
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.75rem">
          <div>
            <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Margin to Risk (USD)</label>
            <input name="position_size_usd" type="number" placeholder="e.g. 50" style="width:100%" />
          </div>
          <div>
            <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Leverage</label>
            <select name="leverage" style="width:100%">
              <option value="1">1x</option><option value="2">2x</option><option value="3">3x</option>
              <option value="5">5x</option><option value="10">10x</option><option value="20">20x</option><option value="50">50x</option>
            </select>
            <div id="as_leverage_note" style="font-size:0.67rem;color:#d9fbfd;margin-top:0.2rem"></div>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.75rem">
          <div>
            <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Exchange</label>
            <select name="exchange" style="width:100%">
              <option value="hyperliquid">Hyperliquid (perps)</option>
              <option value="kraken">Kraken</option>
              <option value="alpaca">Alpaca</option>
              <option value="coinbase">Coinbase</option>
              <option value="cryptocom">Crypto.com (spot)</option>
              <option value="uniswap">Uniswap on Base (spot)</option>
            </select>
            <input name="token_address" type="text" placeholder="Uniswap only: token contract on Base (empty for ETH or BTC)" style="width:100%;margin-top:0.4rem" />
            <select name="wallet_id" title="Uniswap only: the wallet that buys and sells" style="width:100%;margin-top:0.4rem">${uniswapWalletOptions()}</select>
          </div>
          <div>
            <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Check Every</label>
            <select name="interval_minutes" style="width:100%">
              <option value="5">5 minutes</option>
              <option value="15">15 minutes</option>
              <option value="30">30 minutes</option>
              <option value="60" selected>1 hour</option>
              <option value="120">2 hours</option>
              <option value="240">4 hours</option>
              <option value="1440">Daily</option>
            </select>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.75rem">
          <div>
            <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Take Profit %</label>
            <input name="tp_pct" type="number" step="0.5" min="0.5" placeholder="e.g. 5 (optional)" style="width:100%" />
            <p style="font-size:0.68rem;color:rgba(255,255,255,0.25);margin:0.25rem 0 0">% gain before trail activates</p>
          </div>
          <div>
            <label style="font-size:0.75rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.3rem">Trail Stop %</label>
            <input name="trail_pct" type="number" step="0.1" min="0.1" placeholder="e.g. 0.5 (optional)" style="width:100%" />
            <p style="font-size:0.68rem;color:rgba(255,255,255,0.25);margin:0.25rem 0 0">% drop from peak to close</p>
          </div>
        </div>
        <div id="as_exchange_hint" style="font-size:0.67rem;color:rgba(168,241,247,0.6);display:none;margin-top:-0.5rem">
          Scalper strategies require Hyperliquid.
        </div>
        <button type="submit" style="background:#A8F1F7;color:#09090b;border:none;border-radius:8px;padding:0.6rem 1.25rem;font-weight:600;cursor:pointer;font-size:0.875rem;margin-top:0.25rem">
          Add Strategy
        </button>
      </form>
    </div>
    <script>
    (function() {
      const idInput  = document.querySelector('input[name="id"]');
      const exchSel  = document.querySelector('select[name="exchange"]');
      const hint     = document.getElementById('as_exchange_hint');
      if (!idInput || !exchSel) return;
      ${limitLeverage.toString()}
      const symInput = document.querySelector('input[name="symbol"]');
      const asLimit = () => limitLeverage(document.querySelector('select[name="leverage"]'), document.getElementById('as_leverage_note'), symInput?.value, exchSel.value);
      symInput?.addEventListener('change', asLimit); exchSel.addEventListener('change', asLimit); asLimit();

      async function checkScalper(id) {
        id = id.trim();
        if (!id) return;
        try {
          const r = await fetch('/api/strategy-details/' + encodeURIComponent(id));
          if (!r.ok) return;
          const def = await r.json();
          const parseJ = v => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; } };
          const entry = parseJ(def.long_entry) ?? parseJ(def.entry);
          const exit  = parseJ(def.long_exit)  ?? parseJ(def.exit);
          const conds = [...(entry?.conditions ?? []), ...(exit?.conditions ?? [])];
          const isScalper = conds.some(c => c.source === 'trigger');
          exchSel.disabled = isScalper;
          hint.style.display = isScalper ? 'block' : 'none';
          if (isScalper) exchSel.value = 'hyperliquid';
        } catch {}
      }

      idInput.addEventListener('blur', e => checkScalper(e.target.value));
      // Re-enable before POST so the value is submitted
      idInput.closest('form').addEventListener('submit', () => { exchSel.disabled = false; });
    })();
    </script>
  `, "strategies");
}

// ── API handlers ──────────────────────────────────────────────────────────────

// After an order placed by hand, send the site the new positions without waiting for the next run.
function pushPositions(result) {
  if (result?.ok) import("./execution.mjs").then(m => m.syncPositions()).catch(() => {});
  return result;
}

async function handleClose(body) {
  const { asset, exchange } = JSON.parse(body);
  if (exchange === "uniswap") return { ok: false, error: NOT_BY_HAND };

  // Find matching strategy for trade record
  const strategy = getStrategies().find(s =>
    s.symbol.replace(/-USD$/, "").replace(/\/USD$/, "") === asset &&
    (s.exchange ?? "hyperliquid") === (exchange ?? "hyperliquid")
  );

  if (exchange === "alpaca") {
    if (!process.env.ALPACA_API_KEY) return { ok: false, error: "ALPACA_API_KEY not set" };
    const { AlpacaExchange } = await import("./exchanges/alpaca.mjs");
    const alp = new AlpacaExchange(process.env.ALPACA_API_KEY, process.env.ALPACA_API_SECRET, process.env.ALPACA_PAPER === "true");
    const position = await alp.getPosition(asset).catch(() => null);
    const result = await alp.closePosition(asset);
    if (strategy && position) {
      const size = Math.abs(parseFloat(position?.szi ?? "0"));
      const entryPx = parseFloat(position?.entryPx ?? "0");
      const midPrice = await alp.getMidPrice(asset).catch(() => 0);
      const pnl = size && entryPx ? parseFloat(((midPrice - entryPx) * size).toFixed(2)) : null;
      const { insertTrade } = await import("./db.mjs");
      insertTrade({ strategy_id: strategy.id, action: `CLOSED ${asset} @ ~$${midPrice.toLocaleString()} [manual]`, asset, size, price: midPrice, leverage: strategy.leverage ?? 1, pnl });
    }
    return { ok: true, asset, result };
  }

  // Same signer as the trading engine (vault or trading wallet)
  const { cancelNativeStop } = await import("./execution.mjs");
  const exch = await tradingHlExchange();
  const position = await exch.getPosition(asset).catch(() => null);
  const midPrice = await exch.getMidPrice(asset).catch(() => 0);
  // Cancel the strategy's native stop first so it is not left resting
  if (strategy) await cancelNativeStop(strategy, exch, asset);
  const result = await exch.closePosition(asset);
  if (strategy) {
    clearTpState(strategy.id);
    setStrategyAdaptiveSl(strategy.id, null);
    resolveAlert(strategy.id, "stop_missing");
    resolveAlert(strategy.id, "stop_breached");
  }
  if (strategy && position) {
    const size = Math.abs(parseFloat(position?.szi ?? "0"));
    const entryPx = parseFloat(position?.entryPx ?? "0");
    const dir = parseFloat(position?.szi ?? "0") >= 0 ? 1 : -1;
    const pnl = size && entryPx ? parseFloat(((midPrice - entryPx) * size * dir).toFixed(2)) : null;
    insertTrade({ strategy_id: strategy.id, action: `CLOSED ${asset} @ ~$${midPrice.toLocaleString()} [manual]`, asset, size, price: midPrice, leverage: strategy.leverage ?? 1, pnl });
  }
  return { ok: true, asset, result };
}

async function handleToggle(body) {
  const { id, active } = JSON.parse(body);
  setStrategyActive(id, active);
  return { ok: true };
}

// ── Hyperliquid funding handlers ───────────────────────────────────────────────

const ERC20_TRANSFER_ABI = [{
  name: "transfer", type: "function", stateMutability: "nonpayable",
  inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }],
  outputs: [{ type: "bool" }],
}];

// Balances + context for the funding card: which wallet is active, its Arbitrum
// USDC (deposit source) and Hyperliquid withdrawable (withdraw source).
async function handleHlFundingInfo() {
  const t = await resolveTradingSigner();
  if (!t.address) return { ok: false, error: "No trading wallet configured" };
  const tw = getTradingWallet();
  const label = t.isVault ? "Vultisig vault" : (tw?.name ?? "Trading wallet");
  const hl = await import("./hyperliquid.mjs");
  const [arbUsdc, perpState, spotUsdc, abstraction] = await Promise.all([
    getArbUsdcBalance(t.address),
    hl.getAccountState(t.address).catch(() => null),
    hl.getSpotUsdc(t.address).catch(() => null),
    hl.getAbstraction(t.address).catch(() => "default"),
  ]);
  const unified = abstraction === "unifiedAccount";
  const marginUsed = parseFloat(perpState?.marginSummary?.totalMarginUsed ?? "0");
  const perpWithdrawable = parseFloat(perpState?.withdrawable ?? "0");

  // unifiedAccount: spot + perp are ONE balance. The total is the spot USDC
  // figure; the perp `withdrawable` field reads 0 and is meaningless here.
  // Real available = total balance − margin locked in open positions.
  // Otherwise: perp and spot are separate ledgers; available = free perp
  // margin + spot (spot is swept to perp on withdraw).
  const hlBalance = unified ? (spotUsdc ?? 0) : (perpWithdrawable + (spotUsdc ?? 0));
  const available = unified
    ? Math.max(0, (spotUsdc ?? 0) - marginUsed)
    : perpWithdrawable + (spotUsdc ?? 0);

  return {
    ok: true, address: t.address, label, isVault: t.isVault,
    arbUsdc, abstraction, unified,
    hlBalance, marginUsed, available,
    withdrawable: perpWithdrawable, spotUsdc,
    minDeposit: HL_MIN_DEPOSIT_USD, withdrawFee: 1,
  };
}

// Deposit: ERC20 USDC transfer on Arbitrum to the HL bridge. HL credits the
// sending address. Raw-key wallets sign via viem; the vault signs the tx digest
// through MPC (signDigest) and we broadcast the raw tx ourselves.
async function handleHlDeposit(body) {
  if (getTradingWallet()?.hl_account) return { ok: false, error: TRADING_ONLY_FUNDS };
  const { amount } = JSON.parse(body);
  const amt = parseFloat(amount);
  if (!Number.isFinite(amt) || amt < HL_MIN_DEPOSIT_USD) return { ok: false, error: `Minimum deposit is $${HL_MIN_DEPOSIT_USD}` };

  const t = await resolveTradingSigner();
  if (!t.address) return { ok: false, error: "No trading wallet configured" };

  const balance = await getArbUsdcBalance(t.address);
  if (balance != null && balance < amt) return { ok: false, error: `Insufficient Arbitrum USDC: have ${balance.toFixed(2)}, need ${amt.toFixed(2)}` };

  const { createWalletClient, createPublicClient, http, encodeFunctionData,
          parseUnits, serializeTransaction, keccak256 } = await import("viem");
  const { arbitrum } = await import("viem/chains");
  const units = parseUnits(String(amt), 6);

  if (!t.isVault) {
    const { privateKeyToAccount } = await import("viem/accounts");
    const account = privateKeyToAccount(t.key);
    const wallet = createWalletClient({ account, chain: arbitrum, transport: http(arbRpc()) });
    const txHash = await wallet.writeContract({
      address: ARB_USDC, abi: ERC20_TRANSFER_ABI, functionName: "transfer", args: [HL_BRIDGE, units],
    });
    return { ok: true, txHash, amount: amt };
  }

  // Vault path — sign the serialized tx digest via MPC, broadcast raw.
  const { loadVultisigAccount } = await import("./vultisig-account.mjs");
  const acct = await loadVultisigAccount({ vultPath: getEnvValue("VULT_FILE_PATH"), password: vaultPassword() });
  const pub = createPublicClient({ chain: arbitrum, transport: http(arbRpc()) });
  const data = encodeFunctionData({ abi: ERC20_TRANSFER_ABI, functionName: "transfer", args: [HL_BRIDGE, units] });
  const [nonce, fees, gas] = await Promise.all([
    pub.getTransactionCount({ address: acct.address }),
    pub.estimateFeesPerGas(),
    pub.estimateGas({ account: acct.address, to: ARB_USDC, data }),
  ]);
  const tx = {
    chainId: ARB_CHAIN_ID, type: "eip1559", nonce, to: ARB_USDC, value: 0n, data,
    gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  };
  const digest = keccak256(serializeTransaction(tx));
  const sig = await acct.signDigest(digest); // 0x{r}{s}{v}, v ∈ {27,28}
  const r = `0x${sig.slice(2, 66)}`;
  const s = `0x${sig.slice(66, 130)}`;
  const yParity = parseInt(sig.slice(130, 132), 16) - 27;
  const signed = serializeTransaction(tx, { r, s, yParity });
  const txHash = await pub.sendRawTransaction({ serializedTransaction: signed });
  return { ok: true, txHash, amount: amt };
}

// Withdraw: HL signed action (withdraw3) to the trading wallet's own Arbitrum
// address. HL deducts a flat $1 fee and bridges in ~5 min.
async function handleHlWithdraw(body) {
  if (getTradingWallet()?.hl_account) return { ok: false, error: TRADING_ONLY_FUNDS };
  const { amount } = JSON.parse(body);
  const amt = parseFloat(amount);
  if (!Number.isFinite(amt) || amt <= 1) return { ok: false, error: "Amount must exceed the $1 withdrawal fee" };

  const t = await resolveTradingSigner();
  if (!t.address) return { ok: false, error: "No trading wallet configured" };

  const { getAccountState, getWithdrawable, getSpotUsdc, getAbstraction, transferSpotPerp, withdrawFunds } = await import("./hyperliquid.mjs");
  const [perpState, spot, abstraction] = await Promise.all([
    getAccountState(t.address).catch(() => null),
    getSpotUsdc(t.address).catch(() => 0),
    getAbstraction(t.address).catch(() => "default"),
  ]);
  const unified = abstraction === "unifiedAccount";
  const free = parseFloat(perpState?.withdrawable ?? "0");
  const marginUsed = parseFloat(perpState?.marginSummary?.totalMarginUsed ?? "0");
  // Unified: one balance, withdrawable = total − margin locked in positions.
  // Otherwise: free perp margin + spot (spot swept to perp before withdraw3).
  const available = unified ? Math.max(0, spot - marginUsed) : free + spot;
  if (amt > available + 1e-6) {
    const detail = unified
      ? `${spot.toFixed(2)} balance − ${marginUsed.toFixed(2)} locked in positions = ${available.toFixed(2)} withdrawable`
      : `${free.toFixed(2)} free margin + ${spot.toFixed(2)} spot = ${available.toFixed(2)} available`;
    return { ok: false, error: `Insufficient funds: ${detail}, requested ${amt.toFixed(2)}` };
  }

  const signer = await loadTradingHlSigner();

  // unifiedAccount: withdraw3 pulls from the merged balance directly — no sweep.
  // Otherwise withdraw3 only sees perp free margin, so sweep the shortfall from spot.
  let swept = 0;
  if (!unified && amt > free) {
    swept = Math.min(spot, amt - free);
    await transferSpotPerp(signer, swept, true); // spot → perp
    await new Promise(r => setTimeout(r, 1500)); // let the perp balance settle
  }

  const result = await withdrawFunds(signer, amt, t.address);
  return { ok: true, result, amount: amt, swept: +swept.toFixed(2), received: +(amt - 1).toFixed(2) };
}

// Move USDC between spot and perp without withdrawing. toPerp=true makes spot
// USDC usable as perp trading margin; false parks free margin back in spot.
async function handleHlSweep(body) {
  if (getTradingWallet()?.hl_account) return { ok: false, error: TRADING_ONLY_FUNDS };
  const { amount, toPerp = true } = JSON.parse(body);
  const amt = parseFloat(amount);
  if (!Number.isFinite(amt) || amt <= 0) return { ok: false, error: "Enter an amount" };

  const t = await resolveTradingSigner();
  if (!t.address) return { ok: false, error: "No trading wallet configured" };

  const { getSpotUsdc, getWithdrawable, getAbstraction, transferSpotPerp } = await import("./hyperliquid.mjs");
  if ((await getAbstraction(t.address).catch(() => "default")) === "unifiedAccount") {
    return { ok: false, error: "Account is unified — spot USDC already trades as perp margin; no transfer needed" };
  }
  const src = toPerp
    ? await getSpotUsdc(t.address).catch(() => 0)
    : await getWithdrawable(t.address).catch(() => 0);
  if (amt > src + 1e-6) {
    return { ok: false, error: `Insufficient ${toPerp ? "spot USDC" : "free margin"}: have ${src.toFixed(2)}, requested ${amt.toFixed(2)}` };
  }

  const signer = await loadTradingHlSigner();
  const result = await transferSpotPerp(signer, amt, toPerp);
  return { ok: true, result, amount: amt, toPerp };
}

async function handleSubscribeStrategy(body) {
  if (!PRIVATE_KEY) return { ok: false, error: "AGENT_PRIVATE_KEY not set" };
  const { strategy_id, interval_minutes, period } = JSON.parse(body);
  if (!strategy_id || !interval_minutes || !period) return { ok: false, error: "strategy_id, interval_minutes, period required" };

  const PERIOD_DAYS = { day: 1, week: 7, month: 30, year: 365 };
  const days = PERIOD_DAYS[period];
  if (!days) return { ok: false, error: "Invalid period" };

  const url = `${getSignalUrl()}/api/strategy/${strategy_id}/subscribe?interval_minutes=${interval_minutes}&period=${period}`;

  const { x402Client } = await import("@x402/core/client");
  const { decodePaymentRequiredHeader, encodePaymentSignatureHeader } = await import("@x402/core/http");
  const { ExactEvmScheme } = await import("@x402/evm/exact/client");
  const { http, createWalletClient } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const allChains = await import("viem/chains");

  const account = privateKeyToAccount(PRIVATE_KEY);
  const client = new x402Client();

  const probe = await fetch(url, { method: "POST", headers: { "X-Wallet-Address": account.address } });
  if (probe.ok) return await probe.json();
  if (probe.status !== 402) throw new Error(`Subscribe API ${probe.status}`);

  const rawHeader = probe.headers.get("payment-required") ?? probe.headers.get("X-PAYMENT-REQUIRED");
  if (!rawHeader) throw new Error("No payment-required header in 402 response");
  const paymentRequired = decodePaymentRequiredHeader(rawHeader);

  const serverNetwork = paymentRequired.accepts?.[0]?.network ?? paymentRequired.accepts?.network;
  const networkCfg = X402_NETWORKS[serverNetwork] ?? X402_NETWORKS[getPaymentNetwork()] ?? X402_NETWORKS["eip155:8453"];
  const chain = allChains[networkCfg.viemChain];
  const walletClient = createWalletClient({ account, chain, transport: http(networkCfg.rpc) });
  const signer = Object.assign(walletClient, { address: account.address });
  client.register(serverNetwork, new ExactEvmScheme(signer));

  const calls = Math.round((60 / interval_minutes) * 24 * days);
  const priceUsd = (Math.round(calls * 0.01 * 100) / 100).toFixed(2);
  console.log(`[subscribe] Paying $${priceUsd} USDC on ${networkCfg.label ?? serverNetwork}`);

  const paymentPayload = await client.createPaymentPayload(paymentRequired);
  const paymentHeader = encodePaymentSignatureHeader(paymentPayload);
  const paid = await fetch(url, { method: "POST", headers: { "payment-signature": paymentHeader, "X-Wallet-Address": account.address } });
  if (!paid.ok) {
    const errBody = await paid.text().catch(() => "");
    throw new Error(`Payment rejected (${paid.status}): ${errBody.slice(0, 200)}`);
  }
  return await paid.json();
}

// Both routes go through execution.mjs — the same code the scheduled runner
// uses — so a manual run gets the same guards, stop-loss and trade records.

// Act on the latest stored signal without fetching a new one.
async function handleExecute(body) {
  const { id } = JSON.parse(body);
  const strategy = getStrategy(id);
  if (!strategy) return { ok: false, error: "Strategy not found" };

  const latest = getLatestSignal(id);
  if (!latest) return { ok: false, error: "No signal available. Run the trader first." };

  const { executeTrade } = await import("./execution.mjs");
  const action = await executeTrade(
    { ...strategy, sl_pct: strategy.sl_pct_adaptive ?? strategy.sl_pct },
    latest.signal,
    latest,
  );
  return { ok: true, action };
}

// Fetch a fresh signal and act on it.
async function handleRun(body) {
  const { id } = JSON.parse(body);
  const strategy = getStrategy(id);
  if (!strategy) return { ok: false, error: "Strategy not found" };

  const { runStrategyOnce } = await import("./execution.mjs");
  const r = await runStrategyOnce(strategy);
  if (r.fetchFailed) return { ok: false, error: "Could not fetch signal from AgentSignal" };
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, action: r.action };
}

// Hyperliquid client for manual actions — signs with the vault or the trading
// wallet, exactly as the engine does.
async function tradingHlExchange() {
  const { getExchange } = await import("./execution.mjs");
  return getExchange({ exchange: "hyperliquid" });
}

/**
 * Runs in the page (put there as text): switches off the leverage choices above what the exchange
 * allows on this asset, and says so under the dropdown. Asks GET /api/max-leverage.
 */
async function limitLeverage(select, note, symbol, exchange) {
  if (!select) return;
  let max = null, venue = "Hyperliquid";
  try { const got = await (await fetch("/api/max-leverage?symbol=" + encodeURIComponent(symbol || "") + "&exchange=" + encodeURIComponent(exchange || "hyperliquid"))).json(); max = got.max; venue = got.venue || venue; } catch (e) { /* no limit known: the exchange still refuses */ }
  let over = false;
  for (const o of select.options) { o.disabled = max != null && +o.value > max; if (o.disabled && o.selected) over = true; }
  const name = String(symbol || "").toUpperCase().split("-")[0].split("/")[0];
  if (note) note.textContent = max == null ? "" : over ? name + " allows at most " + max + "x on " + venue + ". Choose " + max + "x or lower." : max < 50 ? name + ": at most " + max + "x on " + venue + "." : "";
}

/**
 * Why a strategy cannot be pointed at Uniswap, or null. Asked when it is saved, so a wallet that may not
 * swap unattended, a token with no contract or a token with no pool is refused here and not at run time.
 * Reads the chain; signs nothing.
 */
async function uniswapVenueProblem(strategy) {
  if (strategy?.exchange !== "uniswap") return null;
  if (strategy.token_address && !/^0x[0-9a-fA-F]{40}$/.test(strategy.token_address)) return "The token contract must be an address: 0x and 40 characters.";
  try {
    const { uniswapExchangeFor } = await import("./exchanges/uniswap.mjs");
    const venue = await uniswapExchangeFor({ ...strategy, chain: "base" });
    await venue.getMidPrice();
    return null;
  } catch (e) { return e.message; }
}
/** The buttons that trade by hand know the exchanges only. A Uniswap strategy trades through Run, which uses the engine. */
const NOT_BY_HAND = "This is a Uniswap strategy. Use Run: it buys or sells through the strategy's own holdings. The by-hand buttons trade on the exchanges only.";

/** Why a strategy's leverage cannot be saved, or null. Hyperliquid only; a failed lookup refuses nothing (the exchange still does). */
async function leverageProblem(symbol, exchange, leverage) {
  if (exchange === "cryptocom" && Number(leverage) > 1) return `Crypto.com is spot only here: choose 1x, not ${leverage}x.`;
  if (exchange === "uniswap" && Number(leverage) > 1) return `A Uniswap strategy buys the token itself: choose 1x, not ${leverage}x.`;
  if ((exchange ?? "hyperliquid") !== "hyperliquid" || !(Number(leverage) > 1)) return null;
  try {
    const { getMaxLeverage, leverageRefusal } = await import("./hyperliquid.mjs");
    const asset = String(symbol ?? "").toUpperCase().replace(/-USD$/, "").replace(/\/USD$/, "");
    return leverageRefusal(asset, leverage, await getMaxLeverage(asset));
  } catch { return null; }
}

async function handleOpen(body) {
  const { id, side, limitPrice, stopPct: stopPctIn } = JSON.parse(body);
  if (side !== "buy" && side !== "sell") return { ok: false, error: "side must be buy or sell" };
  if (limitPrice !== undefined && (typeof limitPrice !== "number" || limitPrice <= 0)) return { ok: false, error: "limitPrice must be a positive number" };
  const strategy = getStrategy(id);
  if (!strategy) return { ok: false, error: "Strategy not found" };
  if (strategy.exchange === "uniswap") return { ok: false, error: NOT_BY_HAND };

  const { HyperliquidExchange } = await import("./exchanges/hyperliquid.mjs");
  const { KrakenExchange } = await import("./exchanges/kraken.mjs");
  const { AlpacaExchange } = await import("./exchanges/alpaca.mjs");
  const { CoinbaseExchange } = await import("./exchanges/coinbase.mjs");
  const exch = strategy.exchange === "kraken"
    ? new KrakenExchange(process.env.KRAKEN_API_KEY, process.env.KRAKEN_API_SECRET)
    : strategy.exchange === "alpaca"
    ? new AlpacaExchange(process.env.ALPACA_API_KEY, process.env.ALPACA_API_SECRET, process.env.ALPACA_PAPER === "true")
    : strategy.exchange === "coinbase"
    ? new CoinbaseExchange(process.env.COINBASE_API_KEY, process.env.COINBASE_API_SECRET, process.env.COINBASE_API_PASSPHRASE)
    : strategy.exchange === "cryptocom"
    ? new (await import("./exchanges/cryptocom.mjs")).CryptoComExchange(process.env.CRYPTOCOM_API_KEY, process.env.CRYPTOCOM_API_SECRET)
    : await tradingHlExchange();

  const asset    = strategy.symbol.replace(/-USD$/, "").replace(/\/USD$/, "");
  const leverage = strategy.leverage ?? 1;
  const sizeUsd  = strategy.position_size_usd ?? parseFloat(process.env.HL_POSITION_SIZE_USD ?? "10");
  const midPrice = await exch.getMidPrice(asset);
  const positionSize = parseFloat(((sizeUsd * leverage) / midPrice).toFixed(5));
  const position = await exch.getPosition(asset);
  const currentSize = parseFloat(position?.szi ?? "0");

  const manual = await import("./manual-orders.mjs");
  // A stop asked for in the dialog; otherwise the strategy's own, if it has one.
  const stopPct = typeof stopPctIn === "number" && stopPctIn > 0 && stopPctIn < 100 ? stopPctIn : (strategy.sl_pct ?? null);

  if (currentSize !== 0) await exch.closePosition(asset);
  await exch.setLeverage(asset, leverage);

  if (limitPrice) {
    // A limit order is not a position. Log it as placed and follow it; it is
    // logged as entered (and its stop placed) when the exchange reports the fill.
    const res = manual.readOrderResult(await exch.placeLimitOrder(asset, side, positionSize, limitPrice));
    if (res.error) return { ok: false, error: `The exchange refused the order: ${res.error}` };
    if (!res.filled) {
      const action = manual.recordLimitOrder({ strategy, oid: res.oid, side, size: positionSize, limitPrice, leverage, stopPct });
      return { ok: true, action, resting: true };
    }
    // Crossed the market and filled at once: it is a position now.
    const action = `${side === "buy" ? "ENTERED LONG" : "SHORTED"} ${res.filled.size} ${asset} @ ~$${res.filled.price.toLocaleString()} (limit order filled, ${leverage}x) [manual]`;
    const { insertTrade } = await import("./db.mjs");
    insertTrade({ strategy_id: id, action, asset, size: res.filled.size, price: res.filled.price, leverage });
    const guard = await manual.protectManualEntry({ strategy, exchange: exch, side, size: res.filled.size, price: res.filled.price, leverage, stopPct });
    return { ok: true, action, stop: guard };
  }

  const res = manual.readOrderResult(await exch.placeMarketOrder(asset, side, positionSize));
  if (res.error) return { ok: false, error: `The exchange refused the order: ${res.error}` };
  const size = res.filled?.size ?? positionSize, price = res.filled?.price ?? midPrice;
  const action = `${side === "buy" ? "ENTERED LONG" : "SHORTED"} ${size} ${asset} (market @ ~$${price.toLocaleString()}, ${leverage}x) [manual]`;
  const { insertTrade } = await import("./db.mjs");
  insertTrade({ strategy_id: id, action, asset, size, price, leverage });
  const guard = await manual.protectManualEntry({ strategy, exchange: exch, side, size, price, leverage, stopPct });
  return { ok: true, action, stop: guard };
}

async function handleAddToPosition(body) {
  const { asset, exchange, side, sizeUsd, leverage = 1 } = JSON.parse(body);
  if (!asset || !side || !sizeUsd || sizeUsd <= 0) return { ok: false, error: "asset, side, sizeUsd required" };
  if (exchange === "uniswap") return { ok: false, error: NOT_BY_HAND };

  const { HyperliquidExchange } = await import("./exchanges/hyperliquid.mjs");
  const { KrakenExchange }      = await import("./exchanges/kraken.mjs");
  const { AlpacaExchange }      = await import("./exchanges/alpaca.mjs");
  const { CoinbaseExchange }    = await import("./exchanges/coinbase.mjs");
  const exch = exchange === "kraken"
    ? new KrakenExchange(process.env.KRAKEN_API_KEY, process.env.KRAKEN_API_SECRET)
    : exchange === "alpaca"
    ? new AlpacaExchange(process.env.ALPACA_API_KEY, process.env.ALPACA_API_SECRET, process.env.ALPACA_PAPER === "true")
    : exchange === "coinbase"
    ? new CoinbaseExchange(process.env.COINBASE_API_KEY, process.env.COINBASE_API_SECRET, process.env.COINBASE_API_PASSPHRASE)
    : await tradingHlExchange();

  const midPrice = await exch.getMidPrice(asset);
  const notional = sizeUsd * (leverage ?? 1);
  const size = parseFloat((notional / midPrice).toFixed(5));
  await exch.placeMarketOrder(asset, side, size);
  const action = `ADD ${side === "buy" ? "LONG" : "SHORT"} +${size} ${asset} @ ~$${midPrice.toLocaleString()} ($${sizeUsd})`;
  const { insertTrade } = await import("./db.mjs");
  insertTrade({ strategy_id: "manual", action, asset, size, price: midPrice, leverage: 1, exchange: exchange ?? "hyperliquid" });
  return { ok: true, action };
}

async function handleCancelOrder(body) {
  const { exchange, orderId, asset } = JSON.parse(body);
  const exch = await getExchangeInstance(exchange);
  await exch.cancelOrder(orderId, asset);
  return { ok: true };
}

async function handleEditOrder(body) {
  const { exchange, orderId, asset, side, size, limitPrice, duration } = JSON.parse(body);
  const exch = await getExchangeInstance(exchange);
  await exch.editOrder(orderId, asset, side, size, limitPrice, duration);
  return { ok: true };
}

async function getExchangeInstance(exchange) {
  if (exchange === "uniswap") throw new Error(NOT_BY_HAND);
  const { HyperliquidExchange } = await import("./exchanges/hyperliquid.mjs");
  const { KrakenExchange } = await import("./exchanges/kraken.mjs");
  const { AlpacaExchange } = await import("./exchanges/alpaca.mjs");
  const { CoinbaseExchange } = await import("./exchanges/coinbase.mjs");
  const { SchwabExchange } = await import("./exchanges/schwab.mjs");
  return exchange === "Kraken"
    ? new KrakenExchange(process.env.KRAKEN_API_KEY, process.env.KRAKEN_API_SECRET)
    : exchange === "Alpaca"
    ? new AlpacaExchange(process.env.ALPACA_API_KEY, process.env.ALPACA_API_SECRET, process.env.ALPACA_PAPER === "true")
    : exchange === "Coinbase"
    ? new CoinbaseExchange(process.env.COINBASE_API_KEY, process.env.COINBASE_API_SECRET, process.env.COINBASE_API_PASSPHRASE)
    : exchange === "Schwab"
    ? new SchwabExchange(process.env.SCHWAB_API_KEY, process.env.SCHWAB_APP_SECRET)
    : await tradingHlExchange();
}



// ── Premium Fade Page ────────────────────────────────────────────────────────

async function premiumFadePage() {
  const user = await getAgentSignalUser();

  if (!process.env.AGENT_API_KEY) {
    return shell("Premium Fade", `
      <div class="card" style="text-align:center;padding:3rem">
        <p style="color:rgba(255,255,255,0.5);margin-bottom:1rem">Add your AgentSignal API key in Settings to access Premium Fade signals.</p>
        <a href="/settings" style="color:#A8F1F7;font-size:0.82rem">Go to Settings →</a>
      </div>`, "premium-fade");
  }

  if (!user?.valid || user.tier !== "alpha") {
    const tierLabel = user?.tier ?? "unknown";
    return shell("Premium Fade", `
      <div class="card" style="text-align:center;padding:3rem">
        <p style="color:rgba(255,255,255,0.5);margin-bottom:0.5rem">Premium Fade signals require an <strong style="color:#d9fbfd">Alpha</strong> subscription.</p>
        <p style="color:rgba(255,255,255,0.3);font-size:0.78rem;margin-bottom:1rem">Your current tier: <strong>${tierLabel}</strong></p>
        <a href="https://agentsignal.app/account" target="_blank" rel="noopener noreferrer" style="color:#A8F1F7;font-size:0.82rem">Upgrade at agentsignal.app →</a>
      </div>`, "premium-fade");
  }

  let signals = { recent: [], open: [], tickers: [], noTickers: false };
  let fetchError = null;
  try {
    const res = await fetch(`${getSignalUrl()}/api/premium-fade/my`, {
      headers: { "Authorization": "Bearer " + process.env.AGENT_API_KEY },
    });
    const data = await res.json();
    if (!res.ok) fetchError = data.error ?? "API returned " + res.status;
    else signals = data;
  } catch (e) { fetchError = e.message; }

  const schwab = getSchwabClient();
  const schwabReady = !!schwab?.isAuthorized();

  // Fetch short option positions from Schwab
  let shortOptionPositions = [];
  if (schwabReady) {
    try {
      const raw = await schwab.getAccounts(true);
      const accounts = Array.isArray(raw) ? raw : [];
      for (const a of accounts) {
        for (const p of (a.securitiesAccount?.positions ?? [])) {
          if (p.instrument?.assetType === "OPTION" && parseFloat(p.shortQuantity ?? 0) > 0) {
            shortOptionPositions.push(p);
          }
        }
      }
    } catch {}
  }

  // Parse OCC symbol → { underlying, expiry, type, strike }
  function parseOCC(sym) {
    const root   = sym.slice(0, 6).trim();
    const expiry = "20" + sym.slice(6, 8) + "-" + sym.slice(8, 10) + "-" + sym.slice(10, 12);
    const type   = sym[12] === "C" ? "call" : "put";
    const strike = parseInt(sym.slice(13), 10) / 1000;
    return { underlying: root, expiry, type, strike };
  }

  // Build a lookup map: "TICKER|type|strike|expiry" → signal
  const signalMap = {};
  for (const s of (signals.open ?? [])) {
    if (s.ticker && s.option_type && s.strike && s.expiration) {
      const key = s.ticker + "|" + s.option_type + "|" + parseFloat(s.strike) + "|" + s.expiration;
      signalMap[key] = s;
    }
  }

  const positionRows = shortOptionPositions.map(p => {
    const sym      = p.instrument?.symbol ?? "";
    const occ      = parseOCC(sym);
    const shortQty = parseFloat(p.shortQuantity ?? 0);
    const entry    = parseFloat(p.averagePrice ?? 0);
    const mv       = parseFloat(p.marketValue ?? 0);          // negative = liability
    const current  = shortQty > 0 ? Math.abs(mv) / shortQty / 100 : 0;
    const unrealPnl = (entry - current) * shortQty * 100;
    const dayPnl   = parseFloat(p.currentDayProfitLoss ?? 0);
    const typeColor = occ.type === "call" ? "#4ade80" : "#f87171";
    const pnlColor  = unrealPnl >= 0 ? "#4ade80" : "#f87171";
    const key = occ.underlying + "|" + occ.type + "|" + occ.strike + "|" + occ.expiry;
    const sig = signalMap[key];
    const targetCell = sig?.target_price != null
      ? `<span style="color:#4ade80">$${parseFloat(sig.target_price).toFixed(2)}</span>`
      : "—";
    const stopCell = sig?.stop_price != null
      ? `<span style="color:#f87171">$${parseFloat(sig.stop_price).toFixed(2)}</span>`
      : "—";
    const addBtn   = `<button onclick="openFadeModal('${occ.underlying}','${occ.type}',${occ.strike},'${occ.expiry}','SELL_TO_OPEN',this)" title="Add contracts" style="font-size:0.68rem;padding:0.2rem 0.45rem;border-radius:5px;border:1px solid rgba(74,222,128,0.35);background:rgba(74,222,128,0.07);color:#4ade80;cursor:pointer;line-height:1"><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></button>`;
    const closeBtn = `<button onclick="openFadeModal('${occ.underlying}','${occ.type}',${occ.strike},'${occ.expiry}','BUY_TO_CLOSE',this,${shortQty})" style="font-size:0.68rem;padding:0.2rem 0.6rem;border-radius:5px;border:1px solid rgba(248,113,113,0.35);background:rgba(248,113,113,0.07);color:#f87171;cursor:pointer;white-space:nowrap">Close</button>`;
    return `<tr>
      <td style="font-weight:600">${occ.underlying} <span style="color:rgba(255,255,255,0.35);font-size:0.72rem">$${occ.strike % 1 === 0 ? occ.strike.toFixed(0) : occ.strike.toFixed(2)} ${occ.type.toUpperCase()}</span></td>
      <td style="font-size:0.75rem;color:rgba(255,255,255,0.5)">${occ.expiry}</td>
      <td style="text-align:right">${shortQty}</td>
      <td style="text-align:right;color:#d9fbfd">$${entry.toFixed(2)}</td>
      <td style="text-align:right;color:rgba(255,255,255,0.6)">$${current.toFixed(2)}</td>
      <td style="text-align:right;color:${pnlColor};font-weight:600">${unrealPnl >= 0 ? "+" : ""}$${Math.abs(unrealPnl).toFixed(2)}</td>
      <td style="text-align:right;color:${dayPnl >= 0 ? "#4ade80" : "#f87171"}">${dayPnl >= 0 ? "+" : ""}$${Math.abs(dayPnl).toFixed(2)}</td>
      <td style="text-align:right">${targetCell}</td>
      <td style="text-align:right">${stopCell}</td>
      <td><div style="display:flex;gap:0.3rem;align-items:center">${addBtn}${closeBtn}</div></td>
    </tr>`;
  }).join("") || `<tr><td colspan="10" style="color:rgba(255,255,255,0.25);text-align:center;padding:1rem">No written positions</td></tr>`;

  const statusColor = { open: "#A8F1F7", target_hit: "#4ade80", stopped_out: "#f87171", expired: "rgba(255,255,255,0.25)", closed: "rgba(255,255,255,0.4)" };
  const statusLabel = { open: "Open", target_hit: "Target Hit", stopped_out: "Stopped Out", expired: "Expired", closed: "Closed" };

  // Combined signal set (open + recent) feeds a single filterable scanner — mirrors agentsignal.app
  const allSignals = [...(signals.open ?? []), ...(signals.recent ?? [])];
  const highScore   = allSignals.filter(s => (s.velocity_score ?? 0) >= 6);
  const callSignals = highScore.filter(s => s.option_type === "call");
  const latestDate  = allSignals.map(s => s.signal_date).filter(Boolean).sort().slice(-1)[0] ?? null;
  const lastScan    = allSignals.map(s => s.created_at).filter(Boolean).sort().slice(-1)[0] ?? null;

  const fmtMD   = (iso) => { try { return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" }); } catch { return iso; } };
  const fmtExp  = (iso) => { try { return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "2-digit" }); } catch { return iso; } };
  const fmtScan = (iso) => { try { return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); } catch { return iso; } };

  const fTickers = [...new Set(allSignals.map(s => s.ticker))].sort();
  const fExps    = [...new Set(allSignals.map(s => s.expiration).filter(Boolean))].sort();
  const tickerOpts = `<option value="all">All tickers</option>` + fTickers.map(t => `<option value="${t}">${t}</option>`).join("");
  const expOpts    = `<option value="all">All expirations</option>` + fExps.map(e => `<option value="${e}">${fmtExp(e)}</option>`).join("");

  const signalsJson = JSON.stringify(allSignals).replace(/</g, "\\u003c");

  // Editable watchlist chips
  const watchChips = (signals.tickers ?? []).map(t => `
    <div style="display:inline-flex;align-items:center;gap:0.4rem;border-radius:10px;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.03);padding:0.3rem 0.6rem">
      <span style="font-size:0.82rem;font-weight:600;letter-spacing:-0.01em">${t}</span>
      <button onclick="fadeRemoveTicker('${t}',this)" title="Remove ${t}" style="background:none;border:none;color:rgba(255,255,255,0.3);cursor:pointer;font-size:0.95rem;line-height:1;padding:0">×</button>
    </div>`).join("") || `<p style="font-size:0.85rem;color:rgba(255,255,255,0.4)">No tickers in watchlist.</p>`;

  return shell("Premium Fade", `
    <!-- Header -->
    <div style="display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1.5rem">
      <div>
        <div style="display:flex;align-items:center;gap:0.6rem">
          <h1 style="font-size:1.6rem;font-weight:700;color:#fafafa;letter-spacing:-0.03em">Premium Fade</h1>
        </div>
        <p style="font-size:0.8rem;color:rgba(255,255,255,0.5);margin-top:0.3rem">Scans options chains for overnight premium spikes. Score ≥ 6 = consider writing covered calls.</p>
        <p style="font-size:0.74rem;color:rgba(255,255,255,0.3);margin-top:0.15rem">${user.email} · ${user.tier}</p>
      </div>
      <div style="display:flex;flex-direction:column;align-items:flex-end;gap:0.4rem">
        <a href="/premium-fade" style="font-size:0.78rem;color:rgba(255,255,255,0.5);padding:0.35rem 0.75rem;border:1px solid rgba(255,255,255,0.12);border-radius:6px;text-decoration:none">↻ Refresh</a>
        <span style="font-size:0.7rem;color:rgba(255,255,255,0.35)">${lastScan ? "Scan: " + fmtScan(lastScan) : "No scan data"}</span>
      </div>
    </div>

    ${fetchError ? `<div style="color:#f87171;margin-bottom:1rem;font-size:0.82rem">${fetchError}</div>` : ""}

    <!-- Summary bar -->
    <div class="card" style="margin-bottom:1rem">
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem 2rem;font-size:0.85rem">
        <div style="display:flex;align-items:center;gap:0.5rem">
          <span style="height:8px;width:8px;border-radius:50%;background:#A8F1F7"></span>
          <span style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.5)">Signals (14d)</span>
          <span style="font-weight:700">${allSignals.length}</span>
        </div>
        <div style="display:flex;align-items:center;gap:0.5rem">
          <span style="height:8px;width:8px;border-radius:50%;background:#d9fbfd"></span>
          <span style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.5)">Elevated (≥6)</span>
          <span style="font-weight:700;color:#d9fbfd">${highScore.length}</span>
        </div>
        <div style="display:flex;align-items:center;gap:0.5rem">
          <span style="height:8px;width:8px;border-radius:50%;background:#A8F1F7"></span>
          <span style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.5)">Covered Call Signals</span>
          <span style="font-weight:700;color:#A8F1F7">${callSignals.length}</span>
        </div>
        <div style="margin-left:auto;font-size:0.74rem;color:rgba(255,255,255,0.4)">${latestDate ? "Latest signal: " + fmtMD(latestDate) : "No scans yet"}</div>
      </div>
    </div>

    <!-- Score legend -->
    <div class="card" style="margin-bottom:1.5rem">
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem 1.5rem;font-size:0.78rem">
        <span style="font-size:0.66rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.4)">Score key</span>
        <span style="display:flex;align-items:center;gap:0.4rem"><span style="border-radius:999px;padding:0.1rem 0.5rem;border:1px solid rgba(161,161,170,0.4);background:rgba(161,161,170,0.15);color:#a1a1aa">1–5</span><span style="color:rgba(255,255,255,0.5)">Normal — no action</span></span>
        <span style="display:flex;align-items:center;gap:0.4rem"><span style="border-radius:999px;padding:0.1rem 0.5rem;border:1px solid rgba(217,251,253,0.4);background:rgba(217,251,253,0.15);color:#d9fbfd">6–7</span><span style="color:rgba(255,255,255,0.5)">Elevated — consider writing calls</span></span>
        <span style="display:flex;align-items:center;gap:0.4rem"><span style="border-radius:999px;padding:0.1rem 0.5rem;border:1px solid rgba(168,241,247,0.4);background:rgba(168,241,247,0.15);color:#A8F1F7">8–10</span><span style="color:rgba(255,255,255,0.5)">Extreme spike — strong fade opportunity</span></span>
      </div>
    </div>

    <!-- Exchange selector -->
    <div style="display:flex;align-items:center;gap:1.25rem;margin-bottom:1.5rem">
      <span style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.35)">Exchange</span>
      <label style="display:flex;align-items:center;gap:0.45rem;cursor:pointer">
        <input type="radio" name="fadeExchange" value="Schwab" ${schwabReady ? "checked" : "disabled"}
          onchange="_fadeExchange=this.value"
          style="accent-color:#A8F1F7;width:14px;height:14px;cursor:pointer" />
        <span style="font-size:0.82rem;color:${schwabReady ? "#fafafa" : "rgba(255,255,255,0.3)"}">Schwab</span>
        ${!schwabReady ? `<span style="font-size:0.68rem;color:rgba(255,255,255,0.25)">(not connected)</span>` : ""}
      </label>
      <label style="display:flex;align-items:center;gap:0.45rem;cursor:not-allowed">
        <input type="radio" name="fadeExchange" value="Alpaca" disabled
          style="accent-color:#A8F1F7;width:14px;height:14px;cursor:not-allowed;opacity:0.3" />
        <span style="font-size:0.82rem;color:rgba(255,255,255,0.3)">Alpaca</span>
        <span style="font-size:0.68rem;color:rgba(255,255,255,0.2)">coming soon</span>
      </label>
    </div>

    ${schwabReady ? `
    <!-- Positions (Schwab short options) -->
    <div class="section-label">Positions</div>
    <div class="card" style="overflow-x:auto;margin-bottom:1.5rem">
      <table>
        <thead><tr>
          <th>Contract</th><th>Expiry</th><th style="text-align:right">Qty</th>
          <th style="text-align:right">Entry</th><th style="text-align:right">Current</th>
          <th style="text-align:right">Unrealized P&L</th><th style="text-align:right">Day P&L</th>
          <th style="text-align:right">Target</th><th style="text-align:right">Stop</th><th></th>
        </tr></thead>
        <tbody>${positionRows}</tbody>
      </table>
    </div>` : ""}

    ${signals.noTickers ? `
    <div class="card" style="text-align:center;padding:2rem">
      <p style="color:rgba(255,255,255,0.4)">No tickers in your watchlist yet. Add one below to start scanning.</p>
    </div>` : `
    <!-- Premium Signals scanner -->
    <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0.75rem;margin-bottom:0.75rem">
      <div style="display:flex;align-items:center;gap:0.5rem">
        <span style="color:#A8F1F7">◆</span>
        <span style="font-size:0.78rem;font-weight:500;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.5)">Premium Signals</span>
        <span id="fadeCount" style="font-size:0.62rem;padding:0.1rem 0.4rem;border-radius:4px;background:rgba(168,241,247,0.1);color:#A8F1F7;font-weight:600"></span>
      </div>
      <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">
        <select id="fadeTicker" onchange="_fTicker=this.value;renderFade()" style="border-radius:8px;border:1px solid rgba(255,255,255,0.12);background:transparent;padding:0.25rem 0.6rem;font-size:0.75rem;color:rgba(255,255,255,0.7)">${tickerOpts}</select>
        <div style="display:flex;border-radius:8px;border:1px solid rgba(255,255,255,0.12);overflow:hidden;font-size:0.75rem">
          <button type="button" data-ft="all"  onclick="setFType('all',this)"  class="ftype-btn" style="padding:0.25rem 0.6rem;background:rgba(168,241,247,0.1);color:#A8F1F7;border:none;cursor:pointer">Calls + Puts</button>
          <button type="button" data-ft="call" onclick="setFType('call',this)" class="ftype-btn" style="padding:0.25rem 0.6rem;background:transparent;color:rgba(255,255,255,0.5);border:none;cursor:pointer">Calls</button>
          <button type="button" data-ft="put"  onclick="setFType('put',this)"  class="ftype-btn" style="padding:0.25rem 0.6rem;background:transparent;color:rgba(255,255,255,0.5);border:none;cursor:pointer">Puts</button>
        </div>
        <select id="fadeExp" onchange="_fExp=this.value;renderFade()" style="border-radius:8px;border:1px solid rgba(255,255,255,0.12);background:transparent;padding:0.25rem 0.6rem;font-size:0.75rem;color:rgba(255,255,255,0.7)">${expOpts}</select>
        <button type="button" id="fadeClear" onclick="clearFade()" style="display:none;align-items:center;gap:0.25rem;background:none;border:none;color:rgba(255,255,255,0.4);font-size:0.75rem;cursor:pointer">✕ Clear</button>
      </div>
    </div>
    <div class="card" style="padding:0;overflow:hidden">
      <div id="fadeTableWrap" style="overflow:auto;max-height:800px"></div>
    </div>`}

    <!-- Watchlist -->
    <div class="section-label" style="margin-top:1.5rem">Watchlist</div>
    <div class="card">
      <div id="fadeWatchChips" style="display:flex;flex-wrap:wrap;gap:0.5rem;margin-bottom:1rem">${watchChips}</div>
      <div style="display:flex;align-items:center;gap:0.5rem;padding-top:0.75rem;border-top:1px solid rgba(255,255,255,0.06)">
        <input id="fadeNewTicker" type="text" placeholder="Add ticker, e.g. NVDA" maxlength="10" oninput="this.value=this.value.toUpperCase()" onkeydown="if(event.key==='Enter')fadeAddTicker()" style="flex:1;max-width:200px;border-radius:8px;border:1px solid rgba(255,255,255,0.12);background:rgba(0,0,0,0.3);padding:0.4rem 0.7rem;font-size:0.85rem;color:#fafafa;font-family:monospace;outline:none" />
        <button onclick="fadeAddTicker()" id="fadeAddBtn" style="display:inline-flex;align-items:center;gap:0.35rem;border-radius:8px;border:1px solid rgba(168,241,247,0.3);background:rgba(168,241,247,0.1);padding:0.4rem 0.8rem;font-size:0.75rem;font-weight:600;color:#A8F1F7;cursor:pointer">+ Add</button>
      </div>
      <div id="fadeWatchError" style="color:#f87171;font-size:0.75rem;margin-top:0.5rem;display:none"></div>
      <p style="font-size:0.74rem;color:rgba(255,255,255,0.3);margin-top:0.75rem">Tickers scanned nightly. Add any optionable stock to track its premium velocity.</p>
    </div>

    <p style="font-size:0.66rem;color:rgba(255,255,255,0.2);text-align:center;margin-top:1.5rem">Not financial advice. Algorithmic signals only. Always manage risk.</p>

    <script>
    var FADE_SIGNALS = ${signalsJson};
    var SCHWAB_READY = ${schwabReady ? "true" : "false"};
    var STATUS_COLOR = ${JSON.stringify(statusColor)};
    var STATUS_LABEL = ${JSON.stringify(statusLabel)};
    var _fTicker = 'all', _fType = 'all', _fExp = 'all', _fSortKey = 'velocity_score', _fSortDir = 'desc';

    function optTypeBadge(type){
      var call = type === 'call';
      return '<span style="border-radius:999px;padding:0.1rem 0.5rem;font-size:0.68rem;font-weight:500;border:1px solid '+(call?'rgba(168,241,247,0.3)':'rgba(248,113,113,0.3)')+';background:'+(call?'rgba(168,241,247,0.1)':'rgba(248,113,113,0.1)')+';color:'+(call?'#A8F1F7':'#f87171')+'">'+(type||'').toUpperCase()+'</span>';
    }
    function scoreBadge(score){
      if(score==null) return '<span style="color:rgba(255,255,255,0.3)">—</span>';
      var c = score>=8?['rgba(168,241,247,0.15)','rgba(168,241,247,0.4)','#A8F1F7']:score>=6?['rgba(217,251,253,0.15)','rgba(217,251,253,0.4)','#d9fbfd']:['rgba(161,161,170,0.15)','rgba(161,161,170,0.4)','#a1a1aa'];
      return '<span style="border-radius:999px;padding:0.1rem 0.5rem;font-size:0.7rem;font-weight:500;border:1px solid '+c[1]+';background:'+c[0]+';color:'+c[2]+';font-variant-numeric:tabular-nums">'+score+'</span>';
    }
    function velDisplay(pct){
      if(pct==null) return '<span style="color:rgba(255,255,255,0.3)">—</span>';
      var abs=Math.abs(pct), col=abs>=100?'#A8F1F7':abs>=50?'#d9fbfd':'rgba(255,255,255,0.5)';
      return '<span style="font-family:monospace;font-weight:600;color:'+col+';font-variant-numeric:tabular-nums">'+(pct>0?'+':'')+pct.toFixed(0)+'%</span>';
    }
    function writeBadge(score,type){
      if(!score||score<3) return '';
      var ext=score>=8, mod=score>=6, c, label;
      if(type==='call'){ c=ext?['rgba(168,241,247,0.15)','rgba(168,241,247,0.4)','#A8F1F7']:mod?['rgba(217,251,253,0.1)','rgba(217,251,253,0.3)','#d9fbfd']:['rgba(161,161,170,0.1)','rgba(161,161,170,0.3)','#a1a1aa']; label=ext?'Write Calls':mod?'Consider Writing':'Watch'; }
      else { c=ext?['rgba(248,113,113,0.15)','rgba(248,113,113,0.4)','#f87171']:mod?['rgba(248,113,113,0.1)','rgba(248,113,113,0.3)','#d9fbfd']:['rgba(161,161,170,0.1)','rgba(161,161,170,0.3)','#a1a1aa']; label=ext?'Write Puts':mod?'Consider Writing':'Watch'; }
      return '<span style="display:inline-flex;align-items:center;gap:0.25rem;border-radius:999px;padding:0.1rem 0.5rem;font-size:0.6rem;font-weight:600;white-space:nowrap;border:1px solid '+c[1]+';background:'+c[0]+';color:'+c[2]+'">✎ '+label+'</span>';
    }
    function fmtDateMD(iso){ try { return new Date(iso).toLocaleDateString('en-US',{month:'short',day:'numeric'}); } catch(e){ return iso; } }
    function fadeArrow(k){ return _fSortKey===k ? (_fSortDir==='desc'?' ▾':' ▴') : ''; }

    function setFType(v,btn){
      _fType=v;
      var btns=document.querySelectorAll('.ftype-btn');
      for(var i=0;i<btns.length;i++){ btns[i].style.background='transparent'; btns[i].style.color='rgba(255,255,255,0.5)'; }
      btn.style.background='rgba(168,241,247,0.1)'; btn.style.color='#A8F1F7';
      renderFade();
    }
    function clearFade(){
      _fTicker='all'; _fType='all'; _fExp='all';
      document.getElementById('fadeTicker').value='all';
      document.getElementById('fadeExp').value='all';
      var btns=document.querySelectorAll('.ftype-btn');
      for(var i=0;i<btns.length;i++){ var on=btns[i].getAttribute('data-ft')==='all'; btns[i].style.background=on?'rgba(168,241,247,0.1)':'transparent'; btns[i].style.color=on?'#A8F1F7':'rgba(255,255,255,0.5)'; }
      renderFade();
    }
    function toggleFSort(key){
      if(_fSortKey===key){ _fSortDir = _fSortDir==='desc'?'asc':'desc'; }
      else { _fSortKey=key; _fSortDir='desc'; }
      renderFade();
    }

    function renderFade(){
      var wrap=document.getElementById('fadeTableWrap'); if(!wrap) return;
      var rows = FADE_SIGNALS
        .filter(function(s){ return _fTicker==='all' || s.ticker===_fTicker; })
        .filter(function(s){ return _fType==='all' || s.option_type===_fType; })
        .filter(function(s){ return _fExp==='all' || s.expiration===_fExp; })
        .slice()
        .sort(function(a,b){ var av=a[_fSortKey]!=null?a[_fSortKey]:-Infinity, bv=b[_fSortKey]!=null?b[_fSortKey]:-Infinity; var cmp=av<bv?-1:av>bv?1:0; return _fSortDir==='desc'?-cmp:cmp; });

      var cnt=document.getElementById('fadeCount'); if(cnt) cnt.textContent=rows.length;
      var clr=document.getElementById('fadeClear'); if(clr) clr.style.display=(_fTicker!=='all'||_fType!=='all'||_fExp!=='all')?'inline-flex':'none';

      var head='<thead><tr>'+
        '<th onclick="toggleFSort(\\'signal_date\\')" style="cursor:pointer;user-select:none">Date'+fadeArrow('signal_date')+'</th>'+
        '<th>Ticker</th><th>Type</th>'+
        '<th style="text-align:right">Strike</th>'+
        '<th style="text-align:right">DTE</th>'+
        '<th onclick="toggleFSort(\\'velocity_score\\')" style="text-align:right;cursor:pointer;user-select:none">Velocity'+fadeArrow('velocity_score')+'</th>'+
        '<th>Score</th>'+
        '<th style="text-align:right">IV</th>'+
        '<th style="text-align:right">Premium</th>'+
        '<th>Status</th><th></th>'+
      '</tr></thead>';

      var body = rows.map(function(s){
        var dte  = s.dte!=null ? s.dte+'d' : '—';
        var iv   = s.curr_iv!=null ? (s.curr_iv*100).toFixed(0)+'%' : '—';
        var prem = s.entry_price!=null ? '$'+Number(s.entry_price).toFixed(2) : '—';
        var sc   = STATUS_COLOR[s.status] || 'rgba(255,255,255,0.5)';
        var sl   = STATUS_LABEL[s.status] || s.status;
        var writeBtn = (s.status==='open' && SCHWAB_READY && s.ticker && s.option_type && s.strike && s.expiration)
          ? '<button onclick="openFadeModal(\\''+s.ticker+'\\',\\''+s.option_type+'\\','+Number(s.strike)+',\\''+s.expiration+'\\',\\'SELL_TO_OPEN\\',this)" style="font-size:0.66rem;padding:0.2rem 0.55rem;border-radius:5px;border:1px solid rgba(217,251,253,0.35);background:rgba(217,251,253,0.07);color:#d9fbfd;cursor:pointer;white-space:nowrap">Write</button>'
          : '';
        return '<tr>'+
          '<td style="font-size:0.74rem;color:rgba(255,255,255,0.5)">'+fmtDateMD(s.signal_date)+'</td>'+
          '<td style="font-weight:700">'+s.ticker+'</td>'+
          '<td>'+optTypeBadge(s.option_type)+'</td>'+
          '<td style="text-align:right;font-family:monospace">$'+Number(s.strike).toFixed(0)+'</td>'+
          '<td style="text-align:right;font-family:monospace;color:rgba(255,255,255,0.6)">'+dte+'</td>'+
          '<td style="text-align:right">'+velDisplay(s.velocity_pct)+'</td>'+
          '<td>'+scoreBadge(s.velocity_score)+'</td>'+
          '<td style="text-align:right;font-family:monospace;color:rgba(255,255,255,0.6)">'+iv+'</td>'+
          '<td style="text-align:right;font-family:monospace;color:#d9fbfd">'+prem+'</td>'+
          '<td><span style="color:'+sc+';font-size:0.7rem;font-weight:600">'+sl+'</span></td>'+
          '<td><div style="display:flex;align-items:center;gap:0.4rem">'+writeBadge(s.velocity_score,s.option_type)+writeBtn+'</div></td>'+
        '</tr>';
      }).join('');
      if(!rows.length) body='<tr><td colspan="11" style="text-align:center;padding:2.5rem;color:rgba(255,255,255,0.3)">No signals match these filters.</td></tr>';

      wrap.innerHTML='<table style="min-width:100%">'+head+'<tbody>'+body+'</tbody></table>';
    }

    async function fadeAddTicker(){
      var inp=document.getElementById('fadeNewTicker'); var t=(inp.value||'').trim().toUpperCase();
      if(!t) return;
      var btn=document.getElementById('fadeAddBtn'); var err=document.getElementById('fadeWatchError');
      err.style.display='none'; btn.disabled=true; var o=btn.textContent; btn.textContent='Adding…';
      try{
        var r=await fetch('/premium-fade/watchlist',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticker:t})});
        var d=await r.json(); if(d.error) throw new Error(d.error);
        location.reload();
      }catch(e){ err.textContent=e.message; err.style.display='block'; btn.disabled=false; btn.textContent=o; }
    }
    async function fadeRemoveTicker(t,btn){
      btn.disabled=true; btn.textContent='…';
      try{
        var r=await fetch('/premium-fade/watchlist',{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticker:t})});
        var d=await r.json(); if(d.error) throw new Error(d.error);
        location.reload();
      }catch(e){ var err=document.getElementById('fadeWatchError'); err.textContent=e.message; err.style.display='block'; btn.disabled=false; btn.textContent='×'; }
    }

    renderFade();
    </script>

    ${schwabReady ? `
    <!-- Fade order modal (write + close) -->
    <div id="fadeWriteModal" class="modal-overlay">
      <div class="modal">
        <div id="fadeWriteTitle" class="modal-title" style="margin-bottom:1.25rem"></div>
        <div id="fadeWriteDetails" style="padding:0.85rem 1rem;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:8px;font-size:0.85rem;color:rgba(255,255,255,0.75);line-height:1.8;margin-bottom:1rem"></div>
        <div style="margin-bottom:1rem">
          <label style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.35rem">Contracts</label>
          <input id="fadeWriteContracts" type="number" min="1" step="1" value="1"
            oninput="updateFadeCredit()"
            style="width:100%;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:6px;padding:0.5rem 0.75rem;color:#fafafa;font-size:0.95rem;outline:none" />
        </div>
        <div style="margin-bottom:1rem">
          <label style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.35rem">Limit Price</label>
          <input id="fadeWritePrice" type="number" step="0.01" min="0.01"
            oninput="updateFadeCredit()"
            style="width:100%;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.15);border-radius:6px;padding:0.5rem 0.75rem;color:#fafafa;font-size:0.95rem;outline:none" />
          <div id="fadeWriteCredit" style="margin-top:0.4rem;font-size:0.78rem;color:rgba(255,255,255,0.4)"></div>
        </div>
        <div id="fadeWriteError" style="color:#f87171;font-size:0.75rem;margin-bottom:0.75rem;display:none"></div>
        <div class="modal-actions">
          <button class="modal-cancel" onclick="closeFadeWrite()">Cancel</button>
          <button id="fadeWriteSubmit" class="modal-confirm-amber" onclick="submitFadeWrite()"></button>
        </div>
      </div>
    </div>
    <script>
    var _fadeData = null;
    var _fadeExchange = 'Schwab';

    async function openFadeModal(ticker, type, strike, expiry, instruction, btn, defaultQty = 1) {
      var orig = btn.textContent;
      btn.disabled = true; btn.textContent = '…';
      try {
        var r = await fetch('/schwab/option-mid?ticker=' + encodeURIComponent(ticker) +
          '&type=' + encodeURIComponent(type) + '&strike=' + strike + '&expiry=' + encodeURIComponent(expiry));
        var d = await r.json();
        if (d.error) throw new Error(d.error);
        _fadeData = { ...d, instruction: instruction };

        var isSTO = instruction === 'SELL_TO_OPEN';
        var typeLabel = type[0].toUpperCase() + type.slice(1).toLowerCase();
        var accentColor = isSTO ? '#d9fbfd' : '#f87171';

        document.getElementById('fadeWriteTitle').textContent = isSTO ? 'Sell to Open' : 'Buy to Close';
        document.getElementById('fadeWriteDetails').innerHTML =
          '<strong style="color:#fafafa">' + ticker + ' $' + strike + ' ' + typeLabel + '</strong>' +
          ' &nbsp;<span style="color:rgba(255,255,255,0.35);font-size:0.8rem">' + expiry + '</span><br>' +
          'Bid: <span style="color:rgba(255,255,255,0.6)">$' + d.bid.toFixed(2) + '</span>' +
          ' &nbsp;·&nbsp; Mid: <strong style="color:' + accentColor + '">$' + d.mid.toFixed(2) + '</strong>' +
          ' &nbsp;·&nbsp; Ask: <span style="color:rgba(255,255,255,0.6)">$' + d.ask.toFixed(2) + '</span>';

        document.getElementById('fadeWriteContracts').value = defaultQty;
        var priceInput = document.getElementById('fadeWritePrice');
        priceInput.value = d.mid.toFixed(2);

        var submitBtn = document.getElementById('fadeWriteSubmit');
        submitBtn.textContent = isSTO ? 'Sell to Open' : 'Buy to Close';
        submitBtn.className = isSTO ? 'modal-confirm-amber' : 'modal-confirm-red';
        submitBtn.disabled = false;

        document.getElementById('fadeWriteError').style.display = 'none';
        updateFadeCredit();
        document.getElementById('fadeWriteModal').style.display = 'flex';
      } catch(e) {
        alert('Could not fetch price: ' + e.message);
      } finally {
        btn.disabled = false; btn.textContent = orig;
      }
    }

    function updateFadeCredit() {
      if (!_fadeData) return;
      var price = parseFloat(document.getElementById('fadeWritePrice').value) || 0;
      var qty   = parseInt(document.getElementById('fadeWriteContracts').value) || 1;
      var isSTO = _fadeData.instruction === 'SELL_TO_OPEN';
      var perContract = (price * 100).toFixed(2);
      var label = isSTO ? 'Credit' : 'Cost';
      document.getElementById('fadeWriteCredit').textContent = qty > 1
        ? label + ': $' + perContract + ' × ' + qty + ' = $' + (price * 100 * qty).toFixed(2)
        : label + ': $' + perContract + ' per contract';
    }

    function closeFadeWrite() {
      document.getElementById('fadeWriteModal').style.display = 'none';
      _fadeData = null;
    }

    async function submitFadeWrite() {
      if (!_fadeData) return;
      var price = parseFloat(document.getElementById('fadeWritePrice').value);
      if (!price || price <= 0) {
        document.getElementById('fadeWriteError').textContent = 'Enter a valid limit price.';
        document.getElementById('fadeWriteError').style.display = 'block';
        return;
      }
      var btn = document.getElementById('fadeWriteSubmit');
      btn.disabled = true; btn.textContent = 'Placing…';
      document.getElementById('fadeWriteError').style.display = 'none';
      var qty = parseInt(document.getElementById('fadeWriteContracts').value) || 1;
      try {
        var r = await fetch('/schwab/write', {
          method: 'POST', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ optionSymbol: _fadeData.symbol, contracts: qty, limitPrice: price, instruction: _fadeData.instruction })
        });
        var d = await r.json();
        if (d.error) throw new Error(d.error);
        btn.textContent = '✓ Order placed';
        btn.style.color = '#4ade80';
        setTimeout(closeFadeWrite, 1200);
      } catch(e) {
        document.getElementById('fadeWriteError').textContent = e.message;
        document.getElementById('fadeWriteError').style.display = 'block';
        btn.disabled = false;
        btn.textContent = _fadeData.instruction === 'SELL_TO_OPEN' ? 'Sell to Open' : 'Buy to Close';
      }
    }
    </script>` : ""}
  `, "premium-fade");
}

// ── Uniswap Page ─────────────────────────────────────────────────────────────

function renderUniswapPage() {
  return shell("Yield", `
<style>
.uni-summary { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.75rem; margin-bottom: 1.5rem; }
@media (max-width: 640px) { .uni-summary { grid-template-columns: repeat(2, 1fr); } }
.uni-stat { background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; padding: 0.85rem 1.1rem; }
.uni-stat .label { font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(255,255,255,0.4); margin-bottom: 0.3rem; }
.uni-stat .value { font-size: 1.2rem; font-weight: 700; letter-spacing: -0.02em; }
.uni-table { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
.uni-table th { background: rgba(255,255,255,0.06); color: rgba(255,255,255,0.45); text-align: left; padding: 0.55rem 1rem; border-bottom: 1px solid rgba(255,255,255,0.1); font-weight: 600; font-size: 0.68rem; text-transform: uppercase; letter-spacing: 0.06em; }
.uni-table th:not(:first-child) { text-align: right; }
.uni-table td { padding: 0.7rem 1rem; border-bottom: 1px solid rgba(255,255,255,0.06); color: rgba(255,255,255,0.85); vertical-align: middle; }
.uni-table td:not(:first-child) { text-align: right; }
.uni-table tbody tr { cursor: pointer; transition: background 0.12s; }
.uni-table tbody tr:hover td { background: rgba(255,255,255,0.04); }
.uni-badge-inrange { background: rgba(74,222,128,0.1); color: #4ade80; border: 1px solid rgba(74,222,128,0.25); padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.68rem; font-weight: 600; white-space: nowrap; }
.uni-badge-outrange { background: rgba(248,113,113,0.1); color: #f87171; border: 1px solid rgba(248,113,113,0.25); padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.68rem; font-weight: 600; white-space: nowrap; }
${RANGE_GAUGE_CSS}.uni-badge-closed { background: rgba(255,255,255,0.05); color: rgba(255,255,255,0.35); border: 1px solid rgba(255,255,255,0.1); padding: 0.15rem 0.55rem; border-radius: 999px; font-size: 0.68rem; white-space: nowrap; }
.uni-badge-v4 { background: rgba(111,219,230,0.12); color: #6fdbe6; border: 1px solid rgba(111,219,230,0.25); padding: 0.12rem 0.4rem; border-radius: 4px; font-size: 0.62rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-left: 0.35rem; }
.uni-badge-v3 { background: rgba(56,192,207,0.1); color: #38c0cf; border: 1px solid rgba(56,192,207,0.25); padding: 0.12rem 0.4rem; border-radius: 4px; font-size: 0.62rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-left: 0.35rem; }
.uni-expand-row td { background: rgba(0,0,0,0.25); border-bottom: 1px solid rgba(255,255,255,0.08); }
.uni-detail-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.25rem; font-size: 0.78rem; }
@media (max-width: 640px) { .uni-detail-grid { grid-template-columns: 1fr; } }
.uni-detail-section .dlabel { font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(255,255,255,0.4); margin-bottom: 0.5rem; }
.uni-detail-row { display: flex; justify-content: space-between; margin-bottom: 0.3rem; color: rgba(255,255,255,0.7); }
.uni-detail-row .dval { color: #fafafa; font-weight: 500; font-variant-numeric: tabular-nums; }
.uni-pnl-section { border-top: 1px solid rgba(255,255,255,0.08); margin-top: 1rem; padding-top: 1rem; }
.uni-pnl-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1rem; font-size: 0.78rem; }
@media (max-width: 640px) { .uni-pnl-grid { grid-template-columns: repeat(2, 1fr); } }
.uni-pnl-item .plabel { font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(255,255,255,0.4); margin-bottom: 0.3rem; }
.uni-pnl-item .pval { font-size: 0.95rem; font-weight: 700; color: #fafafa; }
.uni-pnl-item .psub { font-size: 0.7rem; color: rgba(255,255,255,0.35); margin-top: 0.15rem; }
.uni-collect-btn { font-size: 0.72rem; padding: 0.3rem 0.75rem; border-radius: 6px; border: 1px solid rgba(168,241,247,0.3); color: #A8F1F7; background: transparent; cursor: pointer; transition: background 0.15s; white-space: nowrap; }
.uni-collect-btn:hover:not(:disabled) { background: rgba(168,241,247,0.08); }
.uni-collect-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.uni-fees-box { margin-top: 0.75rem; padding: 0.75rem; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.07); border-radius: 8px; font-size: 0.75rem; color: rgba(255,255,255,0.6); }
.uni-fees-box .flabel { font-size: 0.62rem; text-transform: uppercase; letter-spacing: 0.08em; color: rgba(255,255,255,0.35); margin-bottom: 0.4rem; margin-top: 0.6rem; }
.uni-fees-box .flabel:first-child { margin-top: 0; }
.uni-fees-row { display: flex; gap: 1.5rem; flex-wrap: wrap; }
.pos-avatar { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 50%; font-size: 9px; font-weight: 700; color: #fff; flex-shrink: 0; }
.uni-loading-row td { text-align: center; padding: 3rem; color: rgba(255,255,255,0.4); font-size: 0.85rem; }
.uni-chevron { color: rgba(255,255,255,0.3); transition: transform 0.2s; display: inline-block; font-size: 0.7rem; }
.uni-chevron.open { transform: rotate(180deg); }
/* 2026-11-27: the same look as the Portfolio's Wallets tab. No outlines, rows parted by one faint line. */
.uni-stat { border: 0; background: rgba(255,255,255,0.045); }
.uni-table th { background: none; border: 0; font-weight: 500; font-size: 0.66rem; letter-spacing: 0.08em; color: rgba(255,255,255,0.38); }
.uni-table td { border: 0; border-top: 1px solid rgba(255,255,255,0.06); font-variant-numeric: tabular-nums; }
.uni-table th:first-child, .uni-table td:first-child { padding-left: 1rem; }
.uni-table th:last-child, .uni-table td:last-child { padding-right: 1rem; }
.uni-table tbody tr:hover td { background: rgba(255,255,255,0.03); }
.uni-expand-row td { border-top: 0; }
.uni-fees-box { border: 0; background: rgba(255,255,255,0.04); }
.uni-wallet { display: inline-block; margin-left: 0.45rem; border-radius: 999px; background: rgba(255,255,255,0.07); padding: 0.04rem 0.45rem; font-size: 0.62rem; color: rgba(255,255,255,0.55); }
.yl-chain { background: rgba(255,255,255,0.045); border-radius: 10px; margin-bottom: 0.65rem; overflow: hidden; }
.yl-chain > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 0.75rem; padding: 0.8rem 1rem; user-select: none; }
.yl-chain > summary::-webkit-details-marker { display: none; }
.yl-chain > summary:hover { background: rgba(255,255,255,0.025); }
.yl-chain .yl-chev { flex: none; width: 0.8rem; color: rgba(255,255,255,0.4); font-size: 0.7rem; transition: transform 0.15s; }
.yl-chain[open] .yl-chev { transform: rotate(90deg); }
.yl-chain .yl-name { font-size: 0.92rem; font-weight: 600; color: #fff; }
.yl-chain .yl-meta { font-size: 0.72rem; color: rgba(255,255,255,0.4); }
.yl-chain .yl-fees { margin-left: auto; font-size: 0.74rem; color: #A8F1F7; font-variant-numeric: tabular-nums; white-space: nowrap; }
.yl-chain .yl-total { min-width: 7.5rem; text-align: right; font-size: 1.02rem; font-weight: 600; color: #fff; font-variant-numeric: tabular-nums; white-space: nowrap; }
.yl-chain .yl-total.zero { color: rgba(255,255,255,0.3); font-weight: 500; }
.yl-chain .yl-body { border-top: 1px solid rgba(255,255,255,0.07); }
${VAULT_DIALOG_CSS}
${LP_PAGE_CSS}
${STAKING_CSS}
${TOKEN_ICON_CSS}
${RAYDIUM_CSS}
${COSMOS_ACTIONS_CSS}
</style>

<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1.5rem">
  <div>
    <h1 style="font-size:1.5rem;font-weight:700;color:#fafafa;letter-spacing:-0.03em">Yield</h1>
    <p id="uniWalletLine" style="font-size:0.78rem;color:rgba(255,255,255,0.4);margin-top:0.25rem">Uniswap V3 + V4</p>
  </div>
  <a href="${getSignalUrl()}/lp-backtest" target="_blank" rel="noopener"
    title="Test rotating a pool position into a long on a pullback, on past prices"
    style="margin-left:auto;margin-right:0.6rem;padding:0.4rem 0.9rem;border-radius:6px;border:1px solid rgba(168,241,247,0.3);color:#A8F1F7;font-size:0.8rem;text-decoration:none">
    Backtest an LP strategy ↗
  </a>
  <button onclick="lpAddPool()" title="Add a liquidity pool by its contract address, to open a position in it"
    style="margin-right:0.6rem;padding:0.4rem 0.8rem;border-radius:6px;border:1px solid rgba(168,241,247,0.3);background:transparent;color:#A8F1F7;cursor:pointer;font-size:0.95rem;line-height:1;white-space:nowrap" aria-label="Add a pool">
    +
  </button>
  <button onclick="loadPositions()" id="uniRefreshBtn" title="Read the positions again" aria-label="Refresh"
    style="display:flex;align-items:center;gap:0.4rem;padding:0.4rem 0.9rem;border-radius:6px;border:1px solid rgba(255,255,255,0.12);background:transparent;color:rgba(255,255,255,0.6);cursor:pointer;font-size:0.8rem;transition:all 0.15s"
    onmouseover="this.style.borderColor='rgba(255,255,255,0.25)';this.style.color='#fafafa'"
    onmouseout="this.style.borderColor='rgba(255,255,255,0.12)';this.style.color='rgba(255,255,255,0.6)'">
    <span id="uniRefreshIcon">↻</span>
  </button>
</div>

<div id="uniSummary" class="uni-summary" style="display:none">
  <div class="uni-stat"><div class="label">Positions</div><div class="value" id="sumCount" style="color:#fafafa">—</div></div>
  <div class="uni-stat"><div class="label">In Range</div><div class="value" id="sumInRange" style="color:#4ade80">—</div></div>
  <div class="uni-stat"><div class="label">Total Liquidity</div><div class="value" id="sumLiquidity" style="color:#6fdbe6">—</div></div>
  <div class="uni-stat"><div class="label">Uncollected Fees</div><div class="value" id="sumFees" style="color:#A8F1F7">—</div></div>
  <div class="uni-stat" id="sumStakedWrap" style="display:none"><div class="label">Total Staked</div><div class="value" id="sumStaked" style="color:#4ade80">—</div></div>
  <div class="uni-stat" id="sumClaimableWrap" style="display:none"><div class="label">Claimable Rewards</div><div class="value" id="sumClaimable" style="color:#A8F1F7">—</div></div>
</div>

<div id="uniError" style="display:none;align-items:center;gap:0.75rem;padding:0.85rem 1rem;background:rgba(248,113,113,0.08);border:1px solid rgba(248,113,113,0.25);border-radius:8px;color:#f87171;font-size:0.82rem;margin-bottom:1rem">
  <span id="uniErrorMsg"></span>
</div>

<details class="yl-chain" id="ychain-base" open>
  <summary><span class="yl-chev">▶</span><span class="yl-name">Base</span><span class="yl-meta" id="ymeta-base">V3 + V4 · loading…</span><span class="yl-fees" id="yfees-base"></span><span class="yl-total zero" id="ytotal-base">…</span></summary>
  <div class="yl-body" id="uniTableWrap">
    <table class="uni-table">
      <thead>
        <tr>
          <th style="text-align:left">Pair</th>
          <th style="text-align:left">Status</th>
          <th>Liquidity</th>
          <th>Fees</th>
          <th>Return</th>
          <th style="width:2rem"></th>
        </tr>
      </thead>
      <tbody id="uniTableBody">
        <tr class="uni-loading-row"><td colspan="6">Loading positions…</td></tr>
      </tbody>
    </table>
  </div>
</details>
<div id="yOtherChains"></div>
<div id="yCosmosPools"></div>

<script>${tokenIconScript()}</script>
<script>${vaultDialogScript()}</script>
<script>${lpPageScript()}</script>
<script>
const _uniPositions = [];
let _uniAddress = '';

function uFmt(n, prefix) {
  if (n === null || n === undefined) return '—';
  const p = prefix !== undefined ? prefix : '$';
  return p + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
}
function uFmtPnl(n) {
  if (n === null || n === undefined) return '—';
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
  return (n >= 0 ? '+$' : '-$') + abs;
}
function uColorClass(n) { return n === null ? '' : n >= 0 ? 'color:#4ade80' : 'color:#f87171'; }
function uStatusBadge(pos) {
  if (!pos.hasLiquidity) return '<span class="uni-badge-closed">Closed</span>';
  if (pos.inRange === null) return '<span class="uni-badge-closed">Unknown</span>';
  return rangeGauge(pos) || (pos.inRange ? '<span class="uni-badge-inrange">In Range</span>' : '<span class="uni-badge-outrange">Out of Range</span>');
}
${rangeGauge.toString()}
function uVersionBadge(v) {
  return v === 'v4' ? '<span class="uni-badge-v4">v4</span>' : '<span class="uni-badge-v3">v3</span>';
}

// One line per chain in its accordion header, and the tiles above add every chain together.
const _chainTotals = {};
const yUsd = n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function ySetChain(chain, positions, note) {
  const liq = positions.reduce((s, p) => s + (p.totalLiquidityUsd ?? 0), 0);
  const fees = positions.reduce((s, p) => s + (p.totalFeesUsd ?? 0), 0);
  const inRange = positions.filter(p => p.inRange).length;
  _chainTotals[chain] = { count: positions.length, inRange, liq, fees, priced: positions.some(p => p.totalLiquidityUsd !== null) };
  const meta = document.getElementById('ymeta-' + chain), total = document.getElementById('ytotal-' + chain), feesEl = document.getElementById('yfees-' + chain);
  if (meta) meta.textContent = note || (positions.length ? positions.length + ' position' + (positions.length > 1 ? 's' : '') + ' · ' + inRange + ' in range' : 'No positions');
  if (total) { total.textContent = positions.length ? yUsd(liq) : '$0.00'; total.classList.toggle('zero', !positions.length); }
  if (feesEl) feesEl.textContent = fees > 0.005 ? '+' + yUsd(fees) + ' fees' : '';
  const all = Object.values(_chainTotals);
  const count = all.reduce((s, c) => s + c.count, 0);
  document.getElementById('sumCount').textContent = count;
  document.getElementById('sumInRange').textContent = all.reduce((s, c) => s + c.inRange, 0);
  document.getElementById('sumLiquidity').textContent = all.some(c => c.priced) ? yUsd(all.reduce((s, c) => s + c.liq, 0)) : '—';
  document.getElementById('sumFees').textContent = all.some(c => c.priced) ? yUsd(all.reduce((s, c) => s + c.fees, 0)) : '—';
  if (count || (typeof _cosmosStakeTotals !== 'undefined' && _cosmosStakeTotals)) document.getElementById('uniSummary').style.display = 'grid';
}

// Which wallet a position belongs to, by the name it has in Settings
let _walletNames = null;
async function yLoadWalletNames() {
  if (_walletNames) return;
  _walletNames = {};
  try {
    const d = await fetch('/api/wallet-book').then(r => r.json());
    for (const w of (d.wallets || [])) if (w.address) _walletNames[w.address.toLowerCase()] = { name: w.name, canKey: w.signs_with === 'key', signsWith: w.signs_with, isShare: !!w.is_vault };
  } catch {}
}
function uWallet(address) {
  if (!address) return '';
  const w = _walletNames && _walletNames[String(address).toLowerCase()];
  const label = w ? w.name : String(address).slice(0, 6) + '…' + String(address).slice(-4);
  const span = document.createElement('span'); span.className = 'uni-wallet'; span.textContent = label; span.title = address;
  return span.outerHTML;
}

// A position is worth showing while it holds liquidity or has uncollected fees.
// Closed positions (liquidity withdrawn, nothing owed) stay in the wallet as
// empty NFTs forever — those are hidden.
function uniHasValue(p) { return !!(p.hasLiquidity || p.hasFees); }

async function loadPositions() {
  const btn = document.getElementById('uniRefreshBtn');
  const icon = document.getElementById('uniRefreshIcon');
  icon.style.display = 'inline-block';
  icon.style.animation = 'spin 1s linear infinite';
  btn.disabled = true;
  document.getElementById('uniError').style.display = 'none';
  document.getElementById('uniSummary').style.display = 'none';
  document.getElementById('uniTableBody').innerHTML = '<tr class="uni-loading-row"><td colspan="6">Loading positions…</td></tr>';

  try {
    await yLoadWalletNames();
    const [v3Res, v4Res] = await Promise.allSettled([
      fetch('/uniswap/positions').then(r => r.json()),
      fetch('/uniswap/v4/positions').then(r => r.json()),
    ]);

    const v3Positions = (v3Res.status === 'fulfilled' && v3Res.value.positions) ? v3Res.value.positions : [];
    const v4Positions = (v4Res.status === 'fulfilled' && v4Res.value.positions) ? v4Res.value.positions : [];
    // Hide empty positions: no liquidity left and no fees to collect
    const allPositions = [...v3Positions, ...v4Positions].filter(uniHasValue);

    yKeep('base', allPositions);

    // Get wallet addresses for display
    try {
      const addrData = await fetch('/uniswap/wallet').then(r => r.json());
      const addrs = addrData.addresses || (addrData.address ? [addrData.address] : []);
      _uniAddress = addrs[0] || '';
      const walletLabel = addrs.length > 1 ? addrs.length + ' wallets' : addrs[0] ? addrs[0].slice(0,6) + '…' + addrs[0].slice(-4) : '';
      document.getElementById('uniWalletLine').textContent = 'Uniswap V3 + V4' + (walletLabel ? ' · ' + walletLabel : '');
    } catch {}

    if (allPositions.length === 0) {
      const noAlchemy = v4Res.status === 'fulfilled' && v4Res.value.noAlchemy;
      document.getElementById('uniTableBody').innerHTML =
        '<tr><td colspan="6" style="text-align:center;padding:3rem;color:rgba(255,255,255,0.35);font-size:0.85rem">' +
        'No Uniswap positions on Base' +
        (noAlchemy ? '<br><span style="font-size:0.72rem;color:rgba(255,255,255,0.25)">Add ALCHEMY_API_KEY to .env to also check V4 positions</span>' : '') +
        '</td></tr>';
      ySetChain('base', []);
      return;
    }

    // Header of the Base accordion, and the tiles above (every chain added together)
    ySetChain('base', allPositions);

    // Render table
    renderUniTable(allPositions);
  } catch (e) {
    document.getElementById('uniErrorMsg').textContent = e.message || 'Failed to load positions';
    document.getElementById('uniError').style.display = 'flex';
    document.getElementById('uniTableBody').innerHTML = '<tr class="uni-loading-row"><td colspan="6" style="color:rgba(248,113,113,0.6)">Failed to load</td></tr>';
  } finally {
    icon.style.animation = '';
    btn.disabled = false;
  }
}

// Every position drawn, on any chain. A position number repeats across chains and versions, so rows are
// named by all three.
function yKeep(chain, positions) {
  for (let i = _uniPositions.length - 1; i >= 0; i--) if (_uniPositions[i].chain === chain) _uniPositions.splice(i, 1);
  positions.forEach(p => {
    p.chain = chain;
    p.version = p.version || 'v3';
    p.uid = chain + '-' + p.version + '-' + p.tokenId;
    delete _pnlCache[p.uid];
    _uniPositions.push(p);
  });
}

function renderUniTable(positions, tbodyId) {
  const tbody = document.getElementById(tbodyId || 'uniTableBody');
  if (!positions.length) {
    tbody.innerHTML = '<tr class="uni-loading-row"><td colspan="6">No positions found</td></tr>';
    return;
  }
  tbody.innerHTML = positions.map((p, idx) => {
    const liqVal = p.totalLiquidityUsd !== null ? uFmt(p.totalLiquidityUsd) : '—';
    const liqSub = p.totalLiquidityUsd !== null && (p.amount0 > 0 || p.amount1 > 0)
      ? '<div style="font-size:0.68rem;color:rgba(255,255,255,0.35);margin-top:0.1rem">' +
        p.amount0.toFixed(3) + ' ' + p.token0.symbol + ' + ' + p.amount1.toFixed(3) + ' ' + p.token1.symbol + '</div>'
      : '';
    const feesColor = p.hasFees ? '#A8F1F7' : 'rgba(255,255,255,0.3)';
    const feesSub = p.hasFees
      ? '<div style="font-size:0.68rem;color:rgba(255,255,255,0.35);margin-top:0.1rem">' +
        parseFloat(p.fees0).toFixed(3) + ' ' + p.token0.symbol + ' + ' + parseFloat(p.fees1).toFixed(3) + ' ' + p.token1.symbol + '</div>'
      : '';

    return '<tr id="urow-' + p.uid + '" data-id="' + p.uid + '" onclick="toggleUniRow(this.dataset.id)">' +
      '<td><div style="display:flex;align-items:center;gap:0.6rem">' +
      tokPair(p.chain, [[p.token0.symbol, p.token0.address], [p.token1.symbol, p.token1.address]]) +
      '<div><div style="font-weight:600;color:#fafafa">' + p.token0.symbol + '/' + p.token1.symbol + uVersionBadge(p.version) + '</div>' +
      '<div style="font-size:0.68rem;color:rgba(255,255,255,0.35)">' + p.feeDisplay + ' · #' + p.tokenId + uWallet(p.walletAddress) + '</div></div>' +
      '</div></td>' +
      '<td>' + uStatusBadge(p) + '</td>' +
      '<td style="text-align:right"><div style="color:#fafafa;font-weight:500">' + liqVal + '</div>' + liqSub + '</td>' +
      '<td style="text-align:right"><div style="color:' + feesColor + ';font-weight:500">' + uFmt(p.totalFeesUsd) + '</div>' + feesSub + '</td>' +
      '<td style="text-align:right"><span id="upct-' + p.uid + '" style="color:rgba(255,255,255,0.3);font-size:0.8rem">—</span></td>' +
      '<td style="text-align:center"><span class="uni-chevron" id="uchev-' + p.uid + '">▾</span></td>' +
      '</tr>' +
      '<tr id="uexp-' + p.uid + '" style="display:none"><td colspan="6" style="padding:0">' +
      '<div style="padding:1.25rem 1.25rem 1.5rem" id="uexpbody-' + p.uid + '">Loading…</div>' +
      '</td></tr>';
  }).join('');
}

const _pnlCache = {};

function toggleUniRow(uid) {
  const row = document.getElementById('uexp-' + uid);
  const chev = document.getElementById('uchev-' + uid);
  // The row itself says whether it is open: a refresh redraws every row closed.
  if (row.style.display !== 'none') {
    row.style.display = 'none';
    chev.classList.remove('open');
  } else {
    row.style.display = '';
    chev.classList.add('open');
    const pos = _uniPositions.find(p => p.uid === uid);
    if (pos) renderExpandedRow(pos);
  }
}

// The app can collect only for a wallet whose key it holds. A vault or a watched address is shown, not signed for.
function yCanCollect(pos) {
  const w = _walletNames && pos.walletAddress && _walletNames[String(pos.walletAddress).toLowerCase()];
  return !w || w.canKey;
}
// "Swap all fees to USDC": off unless ticked; the choice is remembered on this computer. Ticked, the Collect button
// opens the Manage dialog's Collect tab with the swap chosen (lp/actions.mjs: collect, then tousd), which shows every step first.
const Y_WETH = '0x4200000000000000000000000000000000000006';
function ySwapChoice(pos) {
  let on = false;
  try { on = localStorage.getItem('collectSwapWeth') === '1'; } catch {}
  return '<label onclick="event.stopPropagation()" title="After collecting, swap each fee token that has a Uniswap V3 route to USDC. Opens a preview first." style="display:inline-flex;align-items:center;gap:0.3rem;font-size:0.7rem;color:rgba(255,255,255,0.55);cursor:pointer;margin-right:0.5rem;white-space:nowrap">' +
    '<input type="checkbox" id="uswap-' + pos.tokenId + '"' + (on ? ' checked' : '') + ' onchange="try{localStorage.setItem(&quot;collectSwapWeth&quot;, this.checked ? &quot;1&quot; : &quot;0&quot;)}catch(e){}" style="accent-color:#A8F1F7">Swap all fees to USDC</label>';
}
function yWhyNoCollect(pos) {
  const w = _walletNames && pos.walletAddress && _walletNames[String(pos.walletAddress).toLowerCase()];
  if (!w || w.canKey || !pos.hasFees) return '';
  // A vault share added in Settings (it has an id of its own) can collect a V3 position with its other device
  if (w.isShare && pos.version === 'v3') {
    return '<div style="margin:0.2rem 0 0.5rem"><button class="uni-collect-btn" data-tid="' + pos.tokenId + '" onclick="event.stopPropagation();lpManage({ chain: &quot;' + pos.chain + '&quot;, version: &quot;v3&quot;, tokenId: this.dataset.tid }, &quot;collect&quot;)">Collect fees</button></div>';
  }
  const why = w.isShare ? 'Collecting a V4 position with a vault is not built yet.' : w.signsWith === 'password' ? 'This is the older vault from Settings; collecting with it is not built.' : 'This wallet is watched: the app holds no key for it.';
  return '<div style="font-size:0.7rem;color:rgba(255,255,255,0.4);margin:0.2rem 0 0.4rem">' + why + '</div>';
}

// Collect a position's fees with the vault that owns it: preview, QR code, the other device approves and sends.
async function yVaultCollect(e, tokenId) {
  e.stopPropagation();
  const pos = _uniPositions.find(p => p.tokenId === tokenId);
  if (!pos) return;
  const btn = e.currentTarget || e.target;
  btn.disabled = true; const was = btn.textContent; btn.textContent = 'Checking…';
  const ask = { walletAddress: pos.walletAddress, tokenId, token0: { address: pos.token0.address, symbol: pos.token0.symbol, decimals: pos.token0.decimals }, token1: { address: pos.token1.address, symbol: pos.token1.symbol, decimals: pos.token1.decimals } };
  const post = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json()).catch(err => ({ ok: false, error: err.message }));
  const d = await post('/api/vaults/collect-preview', ask);
  btn.disabled = false; btn.textContent = was;
  if (!d.ok) { if (typeof showToast === 'function') showToast(d.error || 'Could not prepare the collection', 'err'); else alert(d.error); return; }
  const p = d.preview, num = n => String(+Number(n).toPrecision(4));
  const txt = v => { const s = document.createElement('span'); s.textContent = v; return s.innerHTML; };
  const parts = [[p.amount0, p.sym0], [p.amount1, p.sym1]].filter(x => x[0] > 0).map(x => num(x[0]) + ' ' + txt(x[1])).join(' + ');
  const short = a => a.slice(0, 6) + '…' + a.slice(-4);
  vaultSign({
    title: 'Collect fees with ' + p.share.name,
    intro: '<dl><dt>Position</dt><dd>' + txt(p.pool) + ' #' + txt(p.token_id) + ' on Base</dd><dt>Fees now</dt><dd>' + parts + '</dd><dt>Paid to</dt><dd>' + txt(p.share.name) + ' (' + short(p.recipient) + ')</dd></dl>'
      + '<p>The fees stay as they are collected. Nothing is swapped.</p>',
    expect: 'It should show a <strong>contract call on Base to ' + short(p.contract) + '</strong> (the Uniswap position manager), sending <strong>0 ETH</strong>. If it shows a transfer of funds, or any other address, do not approve.',
    share: p.share,
    start: password => post('/api/vaults/collect', Object.assign({ password }, ask)),
    result: j => j.result.seen
      ? '<h3 class="vd-good">Fees collected</h3><dl><dt>Received</dt><dd>' + [[j.result.collected0, j.result.sym0], [j.result.collected1, j.result.sym1]].filter(x => x[0] > 0).map(x => num(x[0]) + ' ' + txt(x[1])).join(' + ') + '</dd>'
        + '<dt>Worth</dt><dd>' + (j.result.value_usd != null ? '$' + j.result.value_usd.toFixed(2) : 'no price available') + '</dd>'
        + '<dt>Transaction</dt><dd><a href="https://basescan.org/tx/' + j.result.tx_hash + '" target="_blank" rel="noopener noreferrer" style="color:#A8F1F7">' + short(j.result.tx_hash) + ' ↗</a></dd>'
        + '<dt>Sent by</dt><dd>' + txt(j.result.sent_by) + '</dd></dl><p>It is in the trade history.</p>'
      : '<h3 class="vd-warn">Signed, not yet seen on chain</h3><p>' + txt(j.result.note) + '</p>',
    onDone: () => loadPositions(),
  });
}

// The position's page on Uniswap's own site, where it has one.
function yUniswapLink(pos) {
  if (pos.chain !== 'arbitrum' && pos.chain !== 'ethereum') return '';
  return ' <a href="https://app.uniswap.org/positions/' + pos.version + '/' + pos.chain + '/' + pos.tokenId + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" style="color:#A8F1F7;font-size:0.72rem;text-decoration:none;margin-left:0.6rem">Uniswap ↗</a>';
}

function renderExpandedRow(pos) {
  const container = document.getElementById('uexpbody-' + pos.uid);
  container.innerHTML =
    '<div class="uni-detail-grid">' +
    // Price Range
    '<div class="uni-detail-section">' +
    '<div class="dlabel">Price Range</div>' +
    '<div class="uni-detail-row"><span>Min</span><span class="dval" style="font-size:0.75rem;font-family:monospace">' + pos.priceLower + ' <span style="color:rgba(255,255,255,0.3)">' + pos.token1.symbol + '/' + pos.token0.symbol + '</span></span></div>' +
    '<div class="uni-detail-row"><span>Max</span><span class="dval" style="font-size:0.75rem;font-family:monospace">' + pos.priceUpper + ' <span style="color:rgba(255,255,255,0.3)">' + pos.token1.symbol + '/' + pos.token0.symbol + '</span></span></div>' +
    '</div>' +
    // Liquidity Breakdown
    '<div class="uni-detail-section">' +
    '<div class="dlabel">Liquidity Breakdown</div>' +
    '<div class="uni-detail-row"><span>' + pos.token0.symbol + '</span><span class="dval">' + pos.amount0.toFixed(4) + (pos.amount0Usd !== null ? ' <span style="color:rgba(255,255,255,0.35);font-size:0.72rem">(' + uFmt(pos.amount0Usd) + ')</span>' : '') + '</span></div>' +
    '<div class="uni-detail-row"><span>' + pos.token1.symbol + '</span><span class="dval">' + pos.amount1.toFixed(4) + (pos.amount1Usd !== null ? ' <span style="color:rgba(255,255,255,0.35);font-size:0.72rem">(' + uFmt(pos.amount1Usd) + ')</span>' : '') + '</span></div>' +
    '</div>' +
    // Fees Breakdown + Collect
    '<div class="uni-detail-section">' +
    '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:0.5rem">' +
    '<div class="dlabel">Uncollected Fees</div>' +
    (pos.hasFees && pos.version === 'v3' && yCanCollect(pos) ? '<button class="uni-collect-btn" id="ucollect-' + pos.uid + '" data-tid="' + pos.tokenId + '" onclick="event.stopPropagation();lpManage({ chain: &quot;' + pos.chain + '&quot;, version: &quot;v3&quot;, tokenId: this.dataset.tid }, &quot;collect&quot;)" title="Collect the fees of this position with the wallet that owns it">Collect fees</button>' : '') +
    (pos.hasFees && pos.version === 'v4' ? '<button class="uni-collect-btn" data-tid="' + pos.tokenId + '" onclick="event.stopPropagation();lpManage({ chain: &quot;' + pos.chain + '&quot;, version: &quot;v4&quot;, tokenId: this.dataset.tid }, &quot;collect&quot;)" title="Collect the fees of this position with the wallet that owns it">Collect fees</button>' : '') +
    '</div>' + yWhyNoCollect(pos) +
    '<div class="uni-detail-row"><span>' + pos.token0.symbol + '</span><span class="dval" style="color:#A8F1F7">' + parseFloat(pos.fees0).toFixed(4) + (pos.fees0Usd !== null ? ' <span style="color:rgba(255,255,255,0.35);font-size:0.72rem">(' + uFmt(pos.fees0Usd) + ')</span>' : '') + '</span></div>' +
    '<div class="uni-detail-row"><span>' + pos.token1.symbol + '</span><span class="dval" style="color:#A8F1F7">' + parseFloat(pos.fees1).toFixed(4) + (pos.fees1Usd !== null ? ' <span style="color:rgba(255,255,255,0.35);font-size:0.72rem">(' + uFmt(pos.fees1Usd) + ')</span>' : '') + '</span></div>' +
    '</div>' +
    '</div>' +
    '<div style="margin-top:0.9rem"><button class="lp-manage-btn" data-tid="' + pos.tokenId + '" data-ver="' + (pos.version === 'v4' ? 'v4' : 'v3') + '" onclick="event.stopPropagation();lpManage({ chain: &quot;' + pos.chain + '&quot;, version: this.dataset.ver, tokenId: this.dataset.tid })" title="Remove, add, put fees back in or move the range. Each shows a preview first">Manage position</button>' + yUniswapLink(pos) + '</div>' +
    '<div class="uni-pnl-section"><div id="upnl-' + pos.uid + '" style="color:rgba(255,255,255,0.35);font-size:0.8rem">Loading P&L…</div></div>';

  loadPnl(pos);
}

async function loadPnl(pos) {
  const container = document.getElementById('upnl-' + pos.uid);
  if (_pnlCache[pos.uid]) {
    renderPnl(pos, _pnlCache[pos.uid]);
    return;
  }
  try {
    const params = new URLSearchParams({
      chain: pos.chain, version: pos.version, tokenId: pos.tokenId,
      token0: pos.token0.address, token1: pos.token1.address,
      decimals0: pos.token0.decimals, decimals1: pos.token1.decimals,
      walletAddress: pos.walletAddress || _uniAddress, fee: pos.fee,
    });
    if (pos.version === 'v4') {
      params.set('tickLower', pos.tickLower); params.set('tickUpper', pos.tickUpper);
      params.set('tickSpacing', pos.tickSpacing ?? 0); params.set('hooks', pos.hooks ?? '0x0000000000000000000000000000000000000000');
      params.set('liquidity', pos.liquidity);
    }
    const res = await fetch('/uniswap/pnl?' + params.toString());
    const data = await res.json();
    if (data.error) { container.textContent = 'P&L: ' + data.error; return; }
    _pnlCache[pos.uid] = data;
    renderPnl(pos, data);
  } catch (e) { container.textContent = 'P&L error: ' + e.message; }
}

function renderPnl(pos, pnl) {
  const container = document.getElementById('upnl-' + pos.uid);
  if (!container) return;

  const current = pos.totalLiquidityUsd;
  // Liquidity removed but not collected sits with the uncollected fees. It is principal, not fees.
  const waiting = pnl.waitingUsd;
  const uncollected = Math.max(0, (pos.totalFeesUsd ?? 0) - (waiting ?? 0));
  // What the position is worth now, plus what was taken out, less what was put in.
  const unrealized = current !== null && pnl.entryTotalUsd != null && pnl.withdrawnUsd != null && waiting != null ? current + waiting + pnl.withdrawnUsd - pnl.entryTotalUsd : null;
  const collected = pnl.feesCollectedUsd ?? 0;
  const totalReturn = unrealized !== null ? unrealized + collected + uncollected : null;
  const pctReturn = totalReturn !== null && pnl.entryTotalUsd ? (totalReturn / pnl.entryTotalUsd) * 100 : null;
  const daysIn = pnl.mintTimestamp ? (Date.now() / 1000 - pnl.mintTimestamp) / 86400 : null;
  // Yearly rates are on the money that was in it over that time, not on everything ever put in.
  const base = pnl.averageInvestedUsd;
  const annualized = totalReturn !== null && base && daysIn ? (totalReturn / base) * (365 / daysIn) * 100 : null;
  const feeApr = base && daysIn ? ((collected + uncollected) / base) * (365 / daysIn) * 100 : null;
  const deposited = pnl.deposits > 1 ? pnl.deposits + ' deposits since ' : '';

  const entryDate = pnl.mintTimestamp ? new Date(pnl.mintTimestamp * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';

  // Update return column in table
  if (pctReturn !== null) {
    const pctEl = document.getElementById('upct-' + pos.uid);
    if (pctEl) {
      pctEl.textContent = (pctReturn >= 0 ? '+' : '') + pctReturn.toFixed(2) + '%';
      pctEl.style.color = pctReturn >= 0 ? '#4ade80' : '#f87171';
      pctEl.style.fontWeight = '600';
    }
  }

  const openCols = pos.hasLiquidity
    ? '<div class="uni-pnl-grid">' +
      '<div class="uni-pnl-item"><div class="plabel">Deposited</div><div class="pval">' + uFmt(pnl.entryTotalUsd) + '</div><div class="psub">' + deposited + entryDate + '</div>' +
      (pnl.entryAmount0 > 0 ? '<div class="psub">' + pnl.entryAmount0.toFixed(3) + ' ' + pos.token0.symbol + (pnl.entryPrice0 ? ' @$' + pnl.entryPrice0.toFixed(3) : '') + '</div>' : '') +
      (pnl.entryAmount1 > 0 ? '<div class="psub">' + pnl.entryAmount1.toFixed(3) + ' ' + pos.token1.symbol + (pnl.entryPrice1 ? ' @$' + pnl.entryPrice1.toFixed(3) : '') + '</div>' : '') +
      '</div>' +
      '<div class="uni-pnl-item"><div class="plabel">Current Value</div><div class="pval">' + uFmt(current) + '</div></div>' +
      '<div class="uni-pnl-item"><div class="plabel">Value Change</div><div class="pval" style="' + uColorClass(unrealized) + '">' + uFmtPnl(unrealized) + '</div><div class="psub">(incl. IL)</div></div>' +
      '<div class="uni-pnl-item"><div class="plabel">Total Return</div><div class="pval" style="' + uColorClass(totalReturn) + '">' + uFmtPnl(totalReturn) + '</div>' +
      (pctReturn !== null ? '<div class="psub" style="' + uColorClass(pctReturn) + '">' + (pctReturn >= 0 ? '+' : '') + pctReturn.toFixed(2) + '%</div>' : '') +
      (annualized !== null && daysIn ? '<div class="psub">' + (annualized >= 0 ? '+' : '') + annualized.toFixed(1) + '% APR (total)</div>' : '') +
      (feeApr !== null && daysIn ? '<div class="psub" style="color:#A8F1F7">' + (feeApr >= 0 ? '+' : '') + feeApr.toFixed(1) + '% APR (fees · ' + Math.round(daysIn) + 'd)</div>' : '') +
      '</div></div>'
    : '<div class="uni-pnl-grid" style="grid-template-columns:repeat(3,1fr)">' +
      '<div class="uni-pnl-item"><div class="plabel">Deposited</div><div class="pval">' + uFmt(pnl.entryTotalUsd) + '</div><div class="psub">' + deposited + entryDate + '</div></div>' +
      '<div class="uni-pnl-item"><div class="plabel">Taken Out + Fees</div><div class="pval">' + uFmt((pnl.withdrawnUsd ?? 0) + collected) + '</div></div>' +
      '<div class="uni-pnl-item"><div class="plabel">Net P&L</div><div class="pval" style="' + uColorClass(totalReturn) + '">' + uFmtPnl(totalReturn) + '</div>' +
      (pctReturn !== null ? '<div class="psub" style="' + uColorClass(totalReturn) + '">' + (pctReturn >= 0 ? '+' : '') + pctReturn.toFixed(2) + '%</div>' : '') +
      (annualized !== null && daysIn ? '<div class="psub">' + (annualized >= 0 ? '+' : '') + annualized.toFixed(1) + '% APR · ' + Math.round(daysIn) + 'd</div>' : '') +
      '</div></div>';

  let feesHtml = '';
  if (pnl.collectionsCount > 0 || pnl.principal0 > 0 || pnl.principal1 > 0) {
    feesHtml = '<div class="uni-fees-box">' +
      '<div class="flabel">Fees earned (taxable income)</div>' +
      '<div class="uni-fees-row">' +
      '<span>' + pos.token0.symbol + ': <span style="color:#A8F1F7">' + pnl.fees0.toFixed(4) + (pnl.fees0Usd ? ' (' + uFmt(pnl.fees0Usd) + ')' : '') + '</span></span>' +
      '<span>' + pos.token1.symbol + ': <span style="color:#A8F1F7">' + pnl.fees1.toFixed(4) + (pnl.fees1Usd ? ' (' + uFmt(pnl.fees1Usd) + ')' : '') + '</span></span>' +
      '</div>' +
      '<div class="flabel">Liquidity taken out</div>' +
      '<div class="uni-fees-row">' +
      '<span>' + pos.token0.symbol + ': <span style="color:rgba(255,255,255,0.75)">' + (pnl.principal0 ?? 0).toFixed(4) + (pnl.principal0Usd ? ' (' + uFmt(pnl.principal0Usd) + ')' : '') + '</span></span>' +
      '<span>' + pos.token1.symbol + ': <span style="color:rgba(255,255,255,0.75)">' + (pnl.principal1 ?? 0).toFixed(4) + (pnl.principal1Usd ? ' (' + uFmt(pnl.principal1Usd) + ')' : '') + '</span></span>' +
      '</div>' +
      (pos.hasLiquidity ? '<div class="uni-fees-row" style="margin-top:0.5rem;padding-top:0.5rem;border-top:1px solid rgba(255,255,255,0.06)"><span>Uncollected: <span style="color:#A8F1F7">' + uFmt(uncollected > 0 ? uncollected : null) + '</span></span></div>' : '') +
      '</div>';
  }

  container.innerHTML =
    '<div style="font-size:0.65rem;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.4);margin-bottom:0.75rem">P&L Summary</div>' +
    openCols + feesHtml +
    (pnl.waiting0 > 0 || pnl.waiting1 > 0 ? '<div class="psub" style="margin-top:0.5rem">Removed but not collected yet: ' + [[pnl.waiting0, pos.token0.symbol], [pnl.waiting1, pos.token1.symbol]].filter(x => x[0] > 0).map(x => x[0].toFixed(4) + ' ' + x[1]).join(' + ') + (waiting != null ? ' (' + uFmt(waiting) + ')' : '') + '. It is shown with the uncollected fees above, and counted here as principal.</div>' : '');
}

async function doCollect(e, tokenId) {
  e.stopPropagation();
  const btn = document.getElementById('ucollect-' + tokenId);
  if (!btn) return;
  // With "Swap all fees to USDC" ticked, the dialog does it: it previews the collection and each swap.
  if ((document.getElementById('uswap-' + tokenId) || {}).checked) { lpManage({ chain: 'base', version: 'v3', tokenId: tokenId }, 'collect', { toUsd: 1 }); return; }
  btn.disabled = true;
  btn.textContent = 'Collecting…';
  try {
    const pos = _uniPositions.find(p => p.tokenId === tokenId);
    const body = {
      tokenId,
      walletAddress: pos?.walletAddress || _uniAddress || undefined,
      swap: false,
      token0: pos ? { address: pos.token0.address, symbol: pos.token0.symbol, decimals: pos.token0.decimals } : null,
      token1: pos ? { address: pos.token1.address, symbol: pos.token1.symbol, decimals: pos.token1.decimals } : null,
    };
    const res = await fetch('/uniswap/collect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (data.error) {
      btn.textContent = '✗ ' + (data.error.slice(0, 40));
      btn.style.color = '#f87171';
      btn.style.borderColor = 'rgba(248,113,113,0.4)';
    } else {
      const swapNote = data.swapHash ? ' (swapped ' + data.wethSwapped.toFixed(4) + ' WETH to USDC)' : '';
      const got = [[data.collected0, data.sym0], [data.collected1, data.sym1]].filter(x => x[0] > 0).map(x => (+x[0].toPrecision(4)) + ' ' + x[1]).join(' + ');
      btn.textContent = '✓ ' + (data.valueUsd != null ? '$' + data.valueUsd.toFixed(2) : 'value unknown') + ' collected: ' + got + swapNote;
      if (data.swapNote) { if (typeof showToast === 'function') showToast(data.swapNote, 'err'); else btn.title = data.swapNote; }
      btn.style.color = '#4ade80';
      btn.style.borderColor = 'rgba(74,222,128,0.4)';
      setTimeout(() => loadPositions(), 4000);
    }
  } catch (err) {
    btn.textContent = '✗ Error';
    btn.style.color = '#f87171';
  }
}

// Spin animation for refresh button
const _uniStyle = document.createElement('style');
_uniStyle.textContent = '@keyframes spin { from{transform:rotate(0deg)} to{transform:rotate(360deg)} }';
document.head.appendChild(_uniStyle);

loadPositions();
</script>

<!-- The other chains are drawn into #yOtherChains, under Base, by the script further down. -->

<!-- ── Cosmos staking: one accordion per chain (staking-page.mjs, cosmos/staking-view.mjs) ── -->
<div style="margin-top:2.5rem">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1rem">
    <p class="section-label">Staking <span id="stakingNote" style="text-transform:none;letter-spacing:0;color:rgba(255,255,255,0.4);margin-left:0.5rem"></span></p>
    <button onclick="loadStaking(true); loadPools(true)" style="font-size:0.75rem;padding:0.3rem 0.75rem;border-radius:6px;border:1px solid rgba(255,255,255,0.12);background:transparent;color:rgba(255,255,255,0.6);cursor:pointer" title="Read the staked balances again" aria-label="Refresh">↻</button>
  </div>
  <div id="stakingChains"></div>
</div>
<script>${cosmosActionsScript()}</script>
<script>${stakingScript()}</script>
<script>${raydiumScript()}</script>
<script>${osmosisScript()}</script>
<script>${poolsScript()}</script>

<!-- ── Staking Contracts ──────────────────────────────────────────────────── -->
<div style="margin-top:2.5rem">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1rem">
    <p class="section-label">Staking Contracts</p>
    <button onclick="openAddStakingModal()" style="font-size:0.75rem;padding:0.3rem 0.75rem;border-radius:6px;border:1px solid rgba(168,241,247,0.25);background:transparent;color:#A8F1F7;cursor:pointer">+ Add</button>
  </div>
  <div id="stakingList">
    ${(() => {
      const contracts = listStakingContracts();
      if (!contracts.length) return `<p class="hint">No staking contracts. Add one above.</p>`;
      const CHAIN_LABELS = { base: 'Base', arbitrum: 'Arbitrum', ethereum: 'Ethereum', robinhood: 'Robinhood Chain' };
      const CHAIN_COLORS = { base: '#A8F1F7', arbitrum: '#38c0cf', ethereum: '#6fdbe6', robinhood: '#d9fbfd' };
      return contracts.map(c => `
        <div id="staking-row-${c.id}" style="display:flex;align-items:center;gap:0.75rem;padding:0.75rem 1rem;border-radius:10px;margin-bottom:0.5rem;background:rgba(255,255,255,0.045)">
          <span style="font-size:0.7rem;background:rgba(255,255,255,0.06);color:${CHAIN_COLORS[c.chain]||'#A8F1F7'};border:1px solid rgba(255,255,255,0.1);border-radius:4px;padding:0.1rem 0.45rem;flex-shrink:0">${CHAIN_LABELS[c.chain]||c.chain}</span>
          <div style="flex:1;min-width:0">
            <div style="font-size:0.82rem;font-weight:600;color:#fafafa">${c.name}${c.token_symbol ? ` <span style="color:rgba(255,255,255,0.4);font-weight:400">(${c.token_symbol})</span>` : ''}</div>
            <div style="font-size:0.7rem;font-family:monospace;color:rgba(255,255,255,0.3)">${c.address.slice(0,6)}…${c.address.slice(-4)}</div>
          </div>
          <div id="staking-balance-${c.id}" style="font-size:0.8rem;color:#A8F1F7;text-align:right;min-width:80px">—</div>
          <div id="staking-earned-${c.id}" style="font-size:0.75rem;color:rgba(168,241,247,0.5);text-align:right;min-width:70px"></div>
          <button onclick="deleteStakingRow('${c.id}')" style="background:none;border:1px solid rgba(248,113,113,0.3);color:#f87171;border-radius:6px;padding:0.2rem 0.55rem;font-size:0.7rem;cursor:pointer;flex-shrink:0">Delete</button>
        </div>`).join("");
    })()}
  </div>
</div>

<script>
// ── Arbitrum, Ethereum and Robinhood Chain: the same accordion as Base ───────
const Y_OTHER = [
  { key: 'arbitrum', name: 'Arbitrum', note: 'V3' },
  { key: 'ethereum', name: 'Ethereum', note: 'V3 + V4' },
  { key: 'robinhood', name: 'Robinhood Chain', note: 'V3 + V4' },
];
document.getElementById('yOtherChains').innerHTML = Y_OTHER.map(c =>
  '<details class="yl-chain" id="ychain-' + c.key + '">' +
  '<summary><span class="yl-chev">▶</span><span class="yl-name">' + c.name + '</span><span class="yl-meta" id="ymeta-' + c.key + '">' + c.note + ' · loading…</span><span class="yl-fees" id="yfees-' + c.key + '"></span><span class="yl-total zero" id="ytotal-' + c.key + '">…</span></summary>' +
  '<div class="yl-body"><table class="uni-table"><thead><tr><th style="text-align:left">Pair</th><th style="text-align:left">Status</th><th>Liquidity</th><th>Fees</th><th>Return</th><th style="width:2rem"></th></tr></thead>' +
  '<tbody id="' + c.key + '-tbody"><tr class="uni-loading-row"><td colspan="6">Loading…</td></tr></tbody></table></div></details>').join('');

async function loadChainPositions(c) {
  const tbody = document.getElementById(c.key + '-tbody');
  const cell = (html, style) => '<tr class="uni-loading-row"><td colspan="6"' + (style ? ' style="' + style + '"' : '') + '>' + html + '</td></tr>';
  try {
    await yLoadWalletNames();
    const data = await fetch('/uniswap/' + c.key + '/positions').then(r => r.json());
    if (data.error) { tbody.innerHTML = cell(data.error, 'color:#f87171'); ySetChain(c.key, [], 'Could not be read'); return; }
    const positions = (data.positions ?? []).filter(uniHasValue).sort((a, b) => (b.totalLiquidityUsd ?? 0) - (a.totalLiquidityUsd ?? 0));
    yKeep(c.key, positions);
    ySetChain(c.key, positions);
    if (!positions.length) { tbody.innerHTML = cell('No positions on ' + c.name + '.'); return; }
    renderUniTable(positions, c.key + '-tbody');
  } catch (e) {
    tbody.innerHTML = cell('Error: ' + e.message, 'color:#f87171');
    ySetChain(c.key, [], 'Could not be read');
  }
}
Y_OTHER.forEach(c => loadChainPositions(c));

// ── Staking balance loader ────────────────────────────────────────────────────
async function loadStakingBalances() {
  // Every EVM address on the wallet list: key wallets, vault shares, the Vultisig vault, smart wallets and watched
  // addresses. (It used to ask /api/wallets, which lists key wallets only, so a stake held by a vault read as nothing.)
  // A Hyperliquid trading-only key holds nothing on chain and is left out.
  const book = await fetch('/api/wallet-book').then(r => r.json()).catch(() => null);
  let walletAddresses = book && book.ok ? book.wallets.filter(w => w.kind !== 'hl_agent').map(w => w.address) : null;
  if (!walletAddresses) walletAddresses = (await fetch('/api/wallets').then(r => r.json()).catch(() => [])).map(w => w.address);
  walletAddresses = [...new Set(walletAddresses.filter(a => /^0x[0-9a-fA-F]{40}$/.test(a || '')).map(a => a.toLowerCase()))];
  if (!walletAddresses.length) return;

  for (const sc of (_stakingContracts || [])) {
    const balEl = document.getElementById('staking-balance-' + sc.id);
    const earnEl = document.getElementById('staking-earned-' + sc.id);
    if (!balEl) continue;
    balEl.textContent = '…';

    // Try every wallet, sum non-zero results
    let totalStaked = 0, totalEarned = 0, totalStakedUsd = null, totalEarnedUsd = null, gotResult = false, lastError = null;
    const rewardSum = {};                                   // rewards paid in several tokens, added up by symbol
    for (const wallet of walletAddresses) {
      try {
        const params = new URLSearchParams({ chain: sc.chain, address: sc.address, wallet });
        if (sc.token_symbol) params.set('tokenSymbol', sc.token_symbol);
        if (sc.token_address) params.set('tokenAddress', sc.token_address);
        const res = await fetch('/api/staking-balance?' + params.toString());
        const d = await res.json();
        if (d.error) { lastError = d.error; continue; }
        totalStaked += parseFloat(d.staked) || 0;
        totalEarned += parseFloat(d.earned) || 0;
        if (d.stakedUsd !== null && d.stakedUsd !== undefined) { totalStakedUsd = (totalStakedUsd || 0) + d.stakedUsd; }
        if (d.earnedUsd !== null && d.earnedUsd !== undefined) { totalEarnedUsd = (totalEarnedUsd || 0) + d.earnedUsd; }
        (d.rewards || []).forEach(r => { if (r.amount > 0) rewardSum[r.symbol] = (rewardSum[r.symbol] || 0) + r.amount; });
        gotResult = true;
      } catch (e) { lastError = e.message; }
    }
    _stakingTotals[sc.id] = { stakedUsd: totalStakedUsd, earnedUsd: totalEarnedUsd };

    const sym = sc.token_symbol ? ' ' + sc.token_symbol : '';
    if (!gotResult) {
      balEl.textContent = '—'; balEl.title = lastError || 'No response';
      if (earnEl) { earnEl.textContent = lastError?.slice(0, 60) || ''; earnEl.style.color = '#f87171'; }
    } else {
      const usdSuffix = (n) => n !== null && n !== undefined ? ' <span style="color:rgba(255,255,255,0.4);font-size:0.7em">($' + n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}) + ')</span>' : '';
      balEl.innerHTML = totalStaked.toLocaleString('en-US', {maximumFractionDigits: 4}) + sym + usdSuffix(totalStakedUsd);
      if (earnEl) {
        earnEl.style.color = '';
        const parts = Object.keys(rewardSum).map(k => '+' + rewardSum[k].toLocaleString('en-US', {maximumFractionDigits: 6}) + ' ' + k);
        earnEl.innerHTML = parts.length
          ? parts.join(' ') + usdSuffix(totalEarnedUsd) + ' claimable'
          : totalEarned > 0
          ? '+' + totalEarned.toLocaleString('en-US', {maximumFractionDigits: 4}) + sym + usdSuffix(totalEarnedUsd) + ' claimable'
          : '';
      }
    }
  }

  yStakeTiles();
}

// The "Total Staked" and "Claimable Rewards" tiles at the top: staking contracts plus Cosmos chains.
// Cosmos totals arrive from staking-page.mjs when its read finishes; either may come first.
let _cosmosStakeTotals = null, _thorStakeTotals = null;
function yThorStake(totals) { _thorStakeTotals = totals; yStakeTiles(); }
function yStakeTiles(cosmos) {
  if (cosmos !== undefined) _cosmosStakeTotals = cosmos;
  // Cosmos chains and THORChain together
  const added = [_cosmosStakeTotals, _thorStakeTotals].filter(Boolean);
  const c = added.length ? { staked_usd: added.reduce((s, v) => s + (v.staked_usd ?? 0), 0), rewards_usd: added.reduce((s, v) => s + (v.rewards_usd ?? 0), 0) } : null;
  const contracts = Object.values(_stakingTotals);
  if (!contracts.some(v => v.stakedUsd !== null) && !c) return;
  const staked = contracts.reduce((s, v) => s + (v.stakedUsd ?? 0), 0) + (c ? c.staked_usd ?? 0 : 0);
  const earned = contracts.reduce((s, v) => s + (v.earnedUsd ?? 0), 0) + (c ? c.rewards_usd ?? 0 : 0);
  const fmt = (n) => '$' + n.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  document.getElementById('sumStaked').textContent = fmt(staked);
  document.getElementById('sumClaimable').textContent = fmt(earned);
  document.getElementById('sumStakedWrap').style.display = '';
  document.getElementById('sumClaimableWrap').style.display = '';
  document.getElementById('uniSummary').style.display = 'grid';
}

// Preload staking contracts for balance lookups
let _stakingContracts = [], _stakingTotals = {};
fetch('/api/staking-contracts').then(r => r.json()).then(d => { _stakingContracts = d; loadStakingBalances(); }).catch(() => {});

// ── Add staking modal ─────────────────────────────────────────────────────────
function openAddStakingModal() {
  document.getElementById('modalTitle').textContent = 'Add Staking Contract';
  document.getElementById('modalBody').innerHTML = \`
    <div style="display:flex;flex-direction:column;gap:0.75rem;margin-top:0.5rem">
      <div><label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Name</label>
        <input id="sc_name" type="text" placeholder="e.g. VVV Staking" style="width:100%" /></div>
      <div><label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Chain</label>
        <select id="sc_chain" style="width:100%">
          <option value="ethereum">Ethereum Mainnet</option>
          <option value="arbitrum" selected>Arbitrum</option>
          <option value="base">Base</option>
          <option value="robinhood">Robinhood Chain</option>
        </select></div>
      <div><label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Contract Address</label>
        <input id="sc_address" type="text" placeholder="0x…" style="width:100%;font-family:monospace" /></div>
      <div><label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Token Symbol (optional)</label>
        <input id="sc_symbol" type="text" placeholder="e.g. VVV" style="width:100%" /></div>
      <div><label style="font-size:0.72rem;color:rgba(255,255,255,0.4);display:block;margin-bottom:0.25rem">Token Contract Address (for USD price)</label>
        <input id="sc_token_address" type="text" placeholder="0x… (optional — enables USD pricing)" style="width:100%;font-family:monospace" /></div>
    </div>
  \`;
  const confirmBtn = document.getElementById('modalConfirm');
  confirmBtn.textContent = 'Add Contract'; confirmBtn.className = 'modal-confirm-green';
  confirmBtn.onclick = async () => {
    const name = document.getElementById('sc_name').value.trim();
    const chain = document.getElementById('sc_chain').value;
    const address = document.getElementById('sc_address').value.trim();
    const token_symbol = document.getElementById('sc_symbol').value.trim() || undefined;
    const token_address = document.getElementById('sc_token_address')?.value.trim() || undefined;
    if (!name || !address) { showToast('Name and address required', 'err'); return; }
    if (!address.startsWith('0x') || address.length !== 42) { showToast('Invalid address', 'err'); return; }
    document.getElementById('toggleModal').classList.remove('open');
    const res = await fetch('/api/staking-contracts', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ name, chain, address, token_symbol, token_address }) });
    const d = await res.json();
    if (d.ok) { showToast('Staking contract added', 'ok'); setTimeout(() => location.reload(), 800); }
    else showToast(d.error || 'Failed', 'err');
  };
  document.getElementById('toggleModal').classList.add('open');
}

async function deleteStakingRow(id) {
  document.getElementById('modalTitle').textContent = 'Remove Staking Contract';
  document.getElementById('modalBody').innerHTML = 'Remove this staking contract from the dashboard?';
  const confirmBtn = document.getElementById('modalConfirm');
  confirmBtn.textContent = 'Remove'; confirmBtn.className = 'modal-confirm-red';
  confirmBtn.onclick = async () => {
    document.getElementById('toggleModal').classList.remove('open');
    const res = await fetch('/api/staking-contracts/' + id, { method: 'DELETE' });
    const d = await res.json();
    if (d.ok) { showToast('Removed', 'ok'); setTimeout(() => location.reload(), 800); }
    else showToast(d.error || 'Failed', 'err');
  };
  document.getElementById('toggleModal').classList.add('open');
}
</script>
`, "uniswap");
}

// ── Server ────────────────────────────────────────────────────────────────────

const server = createServer(async (req, res) => {
  const url = req.url ?? "/";
  const method = req.method ?? "GET";

  const send = (html) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(html); };
  const json = (data, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
  const redirect = (to) => { res.writeHead(302, { Location: to }); res.end(); };

  const readBody = () => new Promise(r => { let b = ""; req.on("data", d => b += d); req.on("end", () => r(b)); });

  // Only the app's own window may use the dashboard (dashboard-access.mjs).
  {
    const gate = accessDecision({ url, headers: req.headers, port: server.address()?.port ?? PORT, token: ACCESS_TOKEN });
    if (!gate.allow) {
      if (gate.redirect) { res.writeHead(302, { Location: gate.redirect, "Set-Cookie": gate.setCookie }); res.end(); return; }
      res.writeHead(gate.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(gate.message);
      return;
    }
  }

  try {
    if (url.startsWith("/public/") && method === "GET") {
      const filePath = resolve(__dirname, "." + url);
      if (existsSync(filePath) && filePath.startsWith(resolve(__dirname, "public"))) {
        const ext = url.split(".").pop();
        const mime = { png: "image/png", svg: "image/svg+xml", ico: "image/x-icon" }[ext] ?? "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=86400" });
        res.end(readFileSync(filePath));
        return;
      }
    }

    if (url === "/" || url === "") return redirect("/portfolio");

    if (url === "/portfolio") return send((await import("./loading-page.mjs")).loadingPage("/portfolio?ready=1"));
    if (url === "/portfolio?ready=1") return send(await portfolioPage());
    if (url === "/positions") return redirect("/strategies?tab=positions");          // positions are a tab of Strategies
    if (url === "/strategies") return send(await strategiesPage());
    if (url === "/strategies?tab=positions") return send(await positionsPage());
    if (url === "/signals") return send(await signalsPage());
    if (url === "/history") return send(await historyPage());
    // The exchanges' own trade history, read into this app's database (trade-import.mjs). Reads only.
    if (url === "/api/history/import") {
      const ti = await import("./trade-import.mjs");
      if (method === "POST") {
        const { importSettings } = await import("./import-settings.mjs");
        ti.importTrades({ venues: importSettings().venues }).catch(e => console.error("[import]", e.message));
      }
      return json({ ok: true, job: ti.importStatus() });
    }
    if (method === "POST" && ["/api/history/settings", "/api/history/correct", "/api/history/delete"].includes(url)) {
      try {
        const body = JSON.parse((await readBody()) || "{}"), is = await import("./import-settings.mjs");
        if (url.endsWith("/settings")) return json({ ok: true, settings: is.saveImportSettings(body) });
        if (url.endsWith("/correct")) { is.correctFill(body); return json({ ok: true }); }
        if (body.confirm !== "DELETE") return json({ ok: false, error: "Not confirmed." });
        if ((await import("./trade-import.mjs")).importStatus()?.running) return json({ ok: false, error: "An import is running. Try again when it has finished." });
        return json({ ok: true, deleted: (await import("./db.mjs")).deleteExchangeFills(String(body.venue)) });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    // ── Strategy review (review.mjs reads; it never trades or changes a rule) ──
    if (url.startsWith("/review") && method === "GET") {
      const q = new URL("http://x" + url).searchParams;
      const strategy = getStrategy(q.get("id") ?? "");
      if (!strategy) return redirect("/strategies");
      const { getReview, getLatestReview, listReviews, getActiveChange } = await import("./db.mjs");
      const { renderReviewBody } = await import("./review-page.mjs");
      const { skillEnabled, claudeStatus } = await import("./analyst.mjs");
      const wanted = q.get("review") ? getReview(Number(q.get("review"))) : null;
      const review = wanted?.strategy_id === strategy.id ? wanted : getLatestReview(strategy.id);
      resolveAlert(strategy.id, "review_ready");       // opening the page is reading it
      const builderUrl = strategy.risk_mode === "scalp"
        ? `${getSignalUrl()}/scalper?load=${encodeURIComponent(strategy.id)}`
        : `${getSignalUrl()}/strategies/${encodeURIComponent(strategy.id)}`;
      return send(shell(`Review — ${escHtml(strategy.name)}`, renderReviewBody({
        strategy, review, history: listReviews(strategy.id, 12),
        isLatest: !review || getLatestReview(strategy.id)?.id === review.id,
        outdated: !!review && (review.facts?.format ?? 0) < (await import("./review.mjs")).REVIEW_FORMAT,
        activeChange: (() => {
          const r = getActiveChange(strategy.id);
          return r ? { review_id: r.id, at: r.applied.at, changes: r.applied.changes } : null;
        })(),
        reviewerOn: skillEnabled("strategy_reviewer"), claudeFound: claudeStatus().found, siteSummary: !!process.env.AGENT_API_KEY?.trim(), builderUrl,
      }), "strategies"));
    }

    if (url === "/api/review" && method === "POST") {
      try {
        const { id } = JSON.parse(await readBody());
        const { reviewStrategy } = await import("./review.mjs");
        const review = await reviewStrategy(String(id), { trigger: "manual" });
        return json({ ok: true, review_id: review.id });
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }

    // Applying a tested variation: only ever on the owner's click, after a preview
    // of exactly what changes. See review-apply.mjs.
    if (url.startsWith("/api/review/apply-preview") && method === "GET") {
      try {
        const q = new URL("http://x" + url).searchParams;
        const { previewApply } = await import("./review-apply.mjs");
        const row = q.get("row") === "watch" ? "watch" : Number(q.get("row"));
        return json({ ok: true, preview: await previewApply(Number(q.get("review")), row) });
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }

    if (url === "/api/review/apply" && method === "POST") {
      try {
        const { review_id, index } = JSON.parse(await readBody());
        const { applyVariation } = await import("./review-apply.mjs");
        return json({ ok: true, applied: await applyVariation(Number(review_id), index === "watch" ? "watch" : Number(index)) });
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }

    // Watching changes nothing: it only marks a variation to be followed on live prices.
    if (url === "/api/review/watch" && method === "POST") {
      try {
        const { review_id, index } = JSON.parse(await readBody());
        const { watchVariation } = await import("./review-apply.mjs");
        return json({ ok: true, watching: watchVariation(Number(review_id), Number(index)) });
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }

    if (url === "/api/review/stop-watching" && method === "POST") {
      try {
        const { review_id } = JSON.parse(await readBody());
        const { stopWatching } = await import("./review-apply.mjs");
        return json({ ok: true, watching: stopWatching(Number(review_id)) });
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }

    if (url === "/api/review/undo" && method === "POST") {
      try {
        const { review_id } = JSON.parse(await readBody());
        const { undoApply } = await import("./review-apply.mjs");
        return json({ ok: true, applied: await undoApply(Number(review_id)) });
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }

    if (url === "/api/review/summarise" && method === "POST") {
      try {
        const { review_id } = JSON.parse(await readBody());
        const { summariseReview } = await import("./analyst.mjs");
        return json({ ok: true, summary: await summariseReview(Number(review_id)) });
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }
    if (url.startsWith("/settings") && method === "GET") {
      const schwabOk = new URL("http://x" + url).searchParams.get("schwab") === "authorized";
      return send(await settingsPage(false, "", schwabOk));
    }
    if (url === "/settings" && method === "POST") {
      const body = await readBody();
      const params = new URLSearchParams(body);
      const updates = {};
      for (const key of ["HL_POSITION_SIZE_USD",
                          "KRAKEN_API_KEY","KRAKEN_API_SECRET",
                          "ALPACA_API_KEY","ALPACA_API_SECRET",
                          "COINBASE_API_KEY","COINBASE_API_SECRET","COINBASE_API_PASSPHRASE",
                          "CRYPTOCOM_API_KEY","CRYPTOCOM_API_SECRET",
                          "X402_PAYMENT_NETWORK","ALCHEMY_API_KEY",
                          "SCHWAB_API_KEY","SCHWAB_APP_SECRET","SCHWAB_REDIRECT_URI",
                          "AGENT_API_KEY","CLAUDE_ANALYST_MODEL","CLAUDE_ANALYST_DAILY_CAP"]) {
        let v = params.get(key)?.trim();
        if (!v) continue;
        if (key === "COINBASE_API_SECRET" && v.includes("\n")) v = v.replace(/\r?\n/g, "\\n");
        updates[key] = v;
      }
      updates["ALPACA_PAPER"] = params.get("ALPACA_PAPER") === "true" ? "true" : "false";
      if (params.get("CLAUDE_ANALYST_PRESENT")) updates["CLAUDE_ANALYST"] = params.get("CLAUDE_ANALYST") === "true" ? "true" : "false";
      if (params.get("CLAUDE_SKILL_REVIEWER_PRESENT")) updates["CLAUDE_SKILL_REVIEWER"] = params.get("CLAUDE_SKILL_REVIEWER") === "true" ? "true" : "false";
      if (params.get("REVIEW_SCHEDULE_PRESENT")) updates["REVIEW_SCHEDULE"] = params.get("REVIEW_SCHEDULE") === "weekly" ? "weekly" : "off";
      try {
        writeEnvValues(updates);
        return send(await settingsPage(true));
      } catch (e) {
        return send(await settingsPage(false, e.message));
      }
    }

    if (url === "/add-strategy" && method === "GET") return send(addStrategyPage());
    if (url === "/add-strategy" && method === "POST") {
      const body = await readBody();
      const params = new URLSearchParams(body);
      const id = params.get("id")?.trim();
      if (!id) return send(addStrategyPage("Strategy ID is required"));
      const tooMuch = await leverageProblem(params.get("symbol") || "BTC-USD", params.get("exchange") || "hyperliquid", parseInt(params.get("leverage") ?? "1") || 1);
      if (tooMuch) return send(addStrategyPage(tooMuch));
      const addVenue = { id, name: params.get("name") || "My Strategy", symbol: (params.get("symbol") || "BTC-USD").toUpperCase(), exchange: params.get("exchange") || "hyperliquid",
        leverage: parseInt(params.get("leverage") ?? "1") || 1, token_address: params.get("token_address")?.trim() || null, wallet_id: params.get("wallet_id") || null };
      const addVenueProblem = await uniswapVenueProblem(addVenue);
      if (addVenueProblem) return send(addStrategyPage(addVenueProblem));
      upsertStrategy({
        id,
        name: params.get("name") || "My Strategy",
        symbol: (params.get("symbol") || "BTC-USD").toUpperCase(),
        leverage: parseInt(params.get("leverage") ?? "1") || 1,
        position_size_usd: params.get("position_size_usd") ? parseFloat(params.get("position_size_usd")) : null,
        exchange: params.get("exchange") || "hyperliquid",
        interval_minutes: parseInt(params.get("interval_minutes") ?? "60") || 60,
        tp_pct: params.get("tp_pct") ? parseFloat(params.get("tp_pct")) : null,
        trail_pct: params.get("trail_pct") ? parseFloat(params.get("trail_pct")) : null,
      });
      if (addVenue.exchange === "uniswap") setStrategyVenue(id, { chain: "base", token_address: addVenue.token_address, wallet_id: addVenue.wallet_id });
      return redirect("/strategies");
    }

    // API routes
    if (url === "/api/close" && method === "POST") {
      const body = await readBody();
      return json(pushPositions(await handleClose(body).catch(e => ({ ok: false, error: e.message }))));
    }
    if (url === "/api/toggle" && method === "POST") {
      const body = await readBody();
      return json(await handleToggle(body).catch(e => ({ ok: false, error: e.message })));
    }
    if (url === "/api/hl/funding-info" && method === "GET") {
      return json(await handleHlFundingInfo().catch(e => ({ ok: false, error: e.message })));
    }
    if (url === "/api/hl/deposit" && method === "POST") {
      const body = await readBody();
      return json(await handleHlDeposit(body).catch(e => ({ ok: false, error: e.message })));
    }
    if (url === "/api/hl/withdraw" && method === "POST") {
      const body = await readBody();
      return json(await handleHlWithdraw(body).catch(e => ({ ok: false, error: e.message })));
    }
    if (url === "/api/hl/sweep" && method === "POST") {
      const body = await readBody();
      return json(await handleHlSweep(body).catch(e => ({ ok: false, error: e.message })));
    }
    if (url === "/api/subscribe-strategy" && method === "POST") {
      const body = await readBody();
      return json(await handleSubscribeStrategy(body).catch(e => ({ ok: false, error: e.message })));
    }
    if (url === "/api/execute" && method === "POST") {
      const body = await readBody();
      return json(await handleExecute(body).catch(e => ({ ok: false, error: e.message })));
    }
    if (url === "/api/run" && method === "POST") {
      const body = await readBody();
      return json(await handleRun(body).catch(e => ({ ok: false, error: e.message })));
    }
    if (url === "/api/add-to-position" && method === "POST") {
      const body = await readBody();
      return json(pushPositions(await handleAddToPosition(body).catch(e => ({ ok: false, error: e.message }))));
    }

    if (url.startsWith("/api/open-advice") && method === "GET") {
      try {
        const strategy = getStrategy(new URL("http://x" + url).searchParams.get("id") ?? "");
        if (!strategy) return json({ ok: false, error: "Strategy not found" });
        const { stopAdvice } = await import("./manual-orders.mjs");
        return json({ ok: true, advice: stopAdvice(strategy) });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    if (url === "/api/open" && method === "POST") {
      const body = await readBody();
      return json(pushPositions(await handleOpen(body).catch(e => ({ ok: false, error: e.message }))));
    }

    if (url === "/api/vault/create" && method === "POST") {
      const body = await readBody();
      try {
        const { name, email, password } = JSON.parse(body);
        const { createVaultStart } = await import("./vultisig-vault.mjs");
        const r = await createVaultStart({ name, email, password });
        return json({ ok: true, ...r });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/vault/verify" && method === "POST") {
      const body = await readBody();
      try {
        const { code, password } = JSON.parse(body);
        const { verifyVaultFinish, VAULT_PATH } = await import("./vultisig-vault.mjs");
        const r = await verifyVaultFinish({ code });
        // Persist so the trader (separate PM2 process) can load + sign unattended.
        writeEnvValues({ VULT_FILE_PATH: VAULT_PATH, ...(saveVaultPassword(password) === "env" ? { VULTISIG_PASS: password } : {}), VAULT_ADDRESS: r.address, ...(r.cosmosAddress ? { VAULT_COSMOS_ADDRESS: r.cosmosAddress } : {}), ...(r.akashAddress ? { VAULT_AKASH_ADDRESS: r.akashAddress } : {}), ...(r.thorAddress ? { VAULT_THOR_ADDRESS: r.thorAddress } : {}) });
        return json({ ok: true, ...r });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/vault/import" && method === "POST") {
      const body = await readBody();
      try {
        const { content, password } = JSON.parse(body);
        const { importVaultFile, VAULT_PATH } = await import("./vultisig-vault.mjs");
        const r = await importVaultFile({ content, password });
        writeEnvValues({ VULT_FILE_PATH: VAULT_PATH, ...(saveVaultPassword(password) === "env" ? { VULTISIG_PASS: password } : {}), VAULT_ADDRESS: r.address, ...(r.cosmosAddress ? { VAULT_COSMOS_ADDRESS: r.cosmosAddress } : {}), ...(r.akashAddress ? { VAULT_AKASH_ADDRESS: r.akashAddress } : {}), ...(r.thorAddress ? { VAULT_THOR_ADDRESS: r.thorAddress } : {}) });
        return json({ ok: true, ...r });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/vault/activate" && method === "POST") {
      try {
        const { vaultStatus } = await import("./vultisig-vault.mjs");
        const st = await vaultStatus(vaultPassword());
        if (!st.exists) return json({ ok: false, error: "no vault on disk — create or import one first" });
        if (st.error) return json({ ok: false, error: "vault failed to load: " + st.error });
        if (!st.isDeviceShare) return json({ ok: false, error: "this is a server share — cannot co-sign" });
        writeEnvValues({ VAULT_ACTIVE: "true", VAULT_ADDRESS: st.address, ...(st.cosmosAddress ? { VAULT_COSMOS_ADDRESS: st.cosmosAddress } : {}), ...(st.akashAddress ? { VAULT_AKASH_ADDRESS: st.akashAddress } : {}), ...(st.thorAddress ? { VAULT_THOR_ADDRESS: st.thorAddress } : {}) });
        clearTradingWallet(); // vault is now the signer — no raw-key wallet trades
        return json({ ok: true, address: st.address });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/vault/flags" && method === "POST") {
      try {
        const { flag, value } = JSON.parse(await readBody());
        const key = flag === "portfolio" ? "VAULT_SHOW_ON_PORTFOLIO"
                  : flag === "uniswap"   ? "VAULT_SHOW_ON_UNISWAP" : null;
        if (!key) return json({ ok: false, error: "unknown flag" });
        writeEnvValues({ [key]: value ? "true" : "false" });
        return json({ ok: true });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/vault/watchlist" && method === "POST") {
      try {
        const { chain, contractAddress } = JSON.parse(await readBody());
        if (!VAULT_CHAINS.includes(chain)) return json({ ok: false, error: "unsupported chain" });
        if (!contractAddress?.match(/^0x[0-9a-fA-F]{40}$/)) return json({ ok: false, error: "invalid contract address" });
        const rpc = vaultRpc(chain);
        const { symbol, decimals } = await resolveTokenMeta(contractAddress, rpc);
        const { randomUUID } = await import("crypto");
        addVaultToken({ id: randomUUID(), chain, contractAddress, symbol, decimals });
        return json({ ok: true, symbol, decimals });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url.startsWith("/api/vault/watchlist/") && method === "DELETE") {
      const id = decodeURIComponent(url.replace("/api/vault/watchlist/", ""));
      removeVaultToken(id);
      return json({ ok: true });
    }
    // A limit order by hand on Kraken or Coinbase (exchange-orders.mjs). The owner's click only.
    if (url.startsWith("/api/limit-order/info") && method === "GET") {
      try {
        const q = new URL(url, "http://x").searchParams;
        return json({ ok: true, ...(await (await import("./exchange-orders.mjs")).limitOrderInfo({ exchange: q.get("exchange"), asset: q.get("asset") })) });
      } catch (e) { return json({ ok: false, error: String(e.message).split("\n")[0] }); }
    }
    if (url === "/api/limit-order" && method === "POST") {
      try { return json({ ok: true, ...(await (await import("./exchange-orders.mjs")).placeLimitOrder(JSON.parse((await readBody()) || "{}"))) }); }
      catch (e) { return json({ ok: false, error: String(e.message).split("\n")[0] }); }
    }

    if (url === "/api/sell-for-usdc" && method === "POST") {
      const body = await readBody();
      try {
        const { exchange, asset, amount } = JSON.parse(body);
        if (!exchange || !asset || !amount) return json({ ok: false, error: "exchange, asset, amount required" });
        const { KrakenExchange }   = await import("./exchanges/kraken.mjs");
        const { CoinbaseExchange } = await import("./exchanges/coinbase.mjs");
        const exch = exchange === "kraken"
          ? new KrakenExchange(process.env.KRAKEN_API_KEY, process.env.KRAKEN_API_SECRET)
          : new CoinbaseExchange(process.env.COINBASE_API_KEY, process.env.COINBASE_API_SECRET, process.env.COINBASE_API_PASSPHRASE);
        const result = await exch.placeMarketOrder(asset, "sell", amount);
        return json({ ok: true, result });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    if (url === "/api/set-subscription-period" && method === "POST") {
      const body = await readBody();
      try {
        const { strategy_id, period, expires_at } = JSON.parse(body);
        if (!strategy_id) return json({ ok: false, error: "strategy_id required" });
        setSubscriptionPeriod(strategy_id, period ?? null);
        if (expires_at) setSubscriptionExpiry(strategy_id, expires_at);
        return json({ ok: true });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    if (url.startsWith("/api/max-leverage") && method === "GET") {
      const q = new URL(url, "http://x").searchParams;
      if (q.get("exchange") === "cryptocom") return json({ max: 1, venue: "Crypto.com (spot)" });
      if (q.get("exchange") === "uniswap") return json({ max: 1, venue: "Uniswap (spot)" });
      if ((q.get("exchange") || "hyperliquid") !== "hyperliquid") return json({ max: null });
      try {
        const { getMaxLeverage } = await import("./hyperliquid.mjs");
        return json({ max: await getMaxLeverage(String(q.get("symbol") ?? "").toUpperCase().replace(/-USD$/, "").replace(/\/USD$/, "")) });
      } catch { return json({ max: null }); }
    }
    if (url === "/api/upsert-strategy" && method === "POST") {
      const body = await readBody();
      try {
        const s = JSON.parse(body);
        if (!s.id) return json({ ok: false, error: "id required" });
        const old = getStrategy(s.id);
        const tooMuch = await leverageProblem(s.symbol ?? old?.symbol, s.exchange ?? old?.exchange, s.leverage);
        if (tooMuch) return json({ ok: false, error: tooMuch });
        const venueProblem = await uniswapVenueProblem({ ...old, ...s });
        if (venueProblem) return json({ ok: false, error: venueProblem });
        upsertStrategy(s);
        if ((s.exchange ?? old?.exchange) === "uniswap") setStrategyVenue(s.id, { chain: "base", token_address: s.token_address ?? null, wallet_id: s.wallet_id !== undefined ? (s.wallet_id || null) : old?.wallet_id ?? null });
        // If interval changed, adjust subscription expiry on AgentSignal
        if (old && s.interval_minutes && old.interval_minutes !== s.interval_minutes && PRIVATE_KEY) {
          try {
            const { privateKeyToAccount } = await import("viem/accounts");
            const account = privateKeyToAccount(PRIVATE_KEY);
            const adjustUrl = getSignalUrl() + '/api/strategy/' + s.id + '/subscription/adjust';
            // The site needs proof of the wallet here (a bare address is public).
            const adjustMessage = 'AgentSignal API request|wallet:' + account.address + '|ts:' + Date.now();
            const r = await fetch(adjustUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Wallet-Address': account.address,
                'X-Wallet-Message': adjustMessage,
                'X-Wallet-Signature': await account.signMessage({ message: adjustMessage }),
              },
              body: JSON.stringify({ new_interval_minutes: s.interval_minutes }),
            });
            const adj = await r.json();
            if (r.status === 402 && adj.upcharge_required) {
              console.warn('[adjust-sub] upcharge required: $' + adj.upcharge_usd + ' — ' + adj.message);
              return json({ ok: false, error: 'Faster interval requires upcharge of $' + adj.upcharge_usd.toFixed(2) + '. Purchase a new subscription at ' + s.interval_minutes + '-min interval to upgrade.' });
            }
            if (r.ok) {
              console.log('[adjust-sub] interval', old.interval_minutes, '→', s.interval_minutes,
                '| expiry', adj.old_expires_at, '→', adj.new_expires_at);
            }
          } catch (e) { console.warn('[adjust-sub] skipped:', e.message); }
        }
        return json({ ok: true });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    if (url === "/api/cancel-order" && method === "POST") {
      const body = await readBody();
      return json(await handleCancelOrder(body).catch(e => ({ ok: false, error: e.message })));
    }

    if (url === "/api/edit-order" && method === "POST") {
      const body = await readBody();
      return json(await handleEditOrder(body).catch(e => ({ ok: false, error: e.message })));
    }

    if (url === "/api/alerts" && method === "GET") {
      return json({ alerts: getOpenAlerts() });
    }

    if (url === "/api/alerts/explain" && method === "POST") {
      try {
        const { id } = JSON.parse(await readBody());
        const { analyzeAlert } = await import("./analyst.mjs");
        return json({ ok: true, analysis: await analyzeAlert(Number(id)) });
      } catch (e) {
        return json({ ok: false, error: e.message });
      }
    }

    if (url === "/api/analyst/status" && method === "GET") {
      const { analystStatus } = await import("./analyst.mjs");
      return json(analystStatus());
    }

    if (url === "/api/alerts/dismiss" && method === "POST") {
      const { id } = JSON.parse(await readBody());
      resolveAlertById(Number(id));
      return json({ ok: true });
    }

    // Runner status. Inside the desktop app the built-in scheduler answers;
    // otherwise PM2 is asked.
    if (url === "/api/pm2-status" && method === "GET" && _scheduler) {
      const st = _scheduler.status();
      return json({ app: true, running: !st.paused, scheduled: false, ...st });
    }

    if (url === "/api/pm2-start" && method === "POST" && _scheduler) {
      _scheduler.setPaused(false);
      return json({ ok: true });
    }

    if (url === "/api/pm2-status" && method === "GET") {
      try {
        const { exec } = await import("child_process");
        const out = await new Promise((resolve, reject) => {
          exec("/opt/homebrew/bin/pm2 jlist", { timeout: 5000 }, (err, stdout) => {
            if (err) reject(err); else resolve(stdout);
          });
        });
        const list = JSON.parse(out);
        const scheduled = list.some(p =>
          (p.name === "trader" || p.name === "trader-crypto")
        );
        const running = list.some(p =>
          (p.name === "trader" || p.name === "trader-crypto") &&
          p.pm2_env?.status === "online"
        );
        return json({ scheduled, running });
      } catch {
        return json({ running: false });
      }
    }

    if (url === "/api/pm2-start" && method === "POST") {
      try {
        const { exec } = await import("child_process");
        await new Promise((resolve, reject) => {
          exec(`/opt/homebrew/bin/pm2 restart trader trader-crypto`, { timeout: 15000 }, (err) => {
            if (err) reject(err); else resolve();
          });
        });
        exec("/opt/homebrew/bin/pm2 save");
        return json({ ok: true });
      } catch (e) {
        return json({ ok: false, error: e.message }, 500);
      }
    }

    if (url.startsWith("/api/strategy/") && method === "DELETE") {
      const id = url.replace("/api/strategy/", "");
      deleteStrategy(id);
      return json({ ok: true });
    }

    if (url.startsWith("/api/funding-rate/") && method === "GET") {
      const asset = decodeURIComponent(url.replace("/api/funding-rate/", "")).toUpperCase();
      try {
        const { getFundingRate } = await import("./hyperliquid.mjs");
        const data = await getFundingRate(asset);
        if (!data) return json({ error: "Asset not found" }, 404);
        return json(data);
      } catch (e) { return json({ error: e.message }, 500); }
    }

    if (url.startsWith("/api/strategy-details/") && method === "GET") {
      const id = url.replace("/api/strategy-details/", "");
      try {
        const r = await fetch(`${getSignalUrl()}/api/strategy/${id}`);
        const data = await r.json();
        return json(data, r.status);
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    if (url === "/api/wallet-address" && method === "POST") {
      try {
        const { pk } = JSON.parse(await readBody());
        const { privateKeyToAccount } = await import("viem/accounts");
        const account = privateKeyToAccount(pk);
        return json({ address: account.address });
      } catch { return json({ error: "Invalid key" }, 400); }
    }

    // ── Wallet management ─────────────────────────────────────────────────────

    if (url === "/api/wallets" && method === "GET") {
      const { privateKeyToAccount } = await import("viem/accounts");
      const activeKey = getTradingWallet()?.key ?? null;
      const wallets = listWallets().map(w => {
        let address = null;
        try { address = privateKeyToAccount(w.key).address; } catch {}
        return { id: w.id, name: w.name, address, use_for_trading: w.use_for_trading,
                 show_on_portfolio: w.show_on_portfolio, show_on_uniswap: w.show_on_uniswap,
                 isActive: w.key === activeKey };
      });
      return json(wallets);
    }

    if (url === "/api/wallets" && method === "POST") {
      const { name, key } = JSON.parse(await readBody());
      if (!name?.trim()) return json({ ok: false, error: "Name required" }, 400);
      if (!key?.startsWith("0x") || key.length !== 66) return json({ ok: false, error: "Invalid key — must be 0x + 64 hex chars" }, 400);
      const { privateKeyToAccount } = await import("viem/accounts");
      let address;
      try { address = privateKeyToAccount(key).address; } catch (e) { return json({ ok: false, error: "Invalid key: " + e.message }, 400); }
      const id = "wallet-" + Date.now();
      insertWallet({ id, name: name.trim(), key });
      return json({ ok: true, id, address });
    }

    if (url.startsWith("/api/wallets/") && method === "DELETE") {
      const id = decodeURIComponent(url.replace("/api/wallets/", ""));
      const wallet = listWallets().find(w => w.id === id);
      if (!wallet) return json({ ok: false, error: "Wallet not found" }, 404);
      if (wallet.use_for_trading) return json({ ok: false, error: "Cannot delete the active trading wallet" }, 400);
      deleteWallet(id);
      return json({ ok: true });
    }

    // ── Hyperliquid trading-only key (agent-wallet.mjs; security-plan.md step 1) ──
    // Each of these is started by the owner from Settings. None runs on a timer.
    if (url.startsWith("/api/hl-agent/preview") && method === "GET") {
      try {
        const { previewTradingOnlyKey, WITHOUT_MAIN_KEY } = await import("./agent-wallet.mjs");
        const id = new URL("http://x" + url).searchParams.get("wallet") ?? "";
        return json({ ok: true, preview: await previewTradingOnlyKey(id), without_main_key: WITHOUT_MAIN_KEY });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/hl-agent/create" && method === "POST") {
      try {
        const { wallet_id } = JSON.parse(await readBody());
        const { createTradingOnlyKey } = await import("./agent-wallet.mjs");
        const out = await createTradingOnlyKey(String(wallet_id));
        // The trading key changed: keep the env copy and the live binding in step,
        // as choosing a trading wallet does. A raw-key signer turns the vault off.
        const tw = getTradingWallet();
        writeEnvValues({ VAULT_ACTIVE: "false" });
        removeEnvLines(["AGENT_PRIVATE_KEY"]);      // the copy in .env named the old signer; no key is written there any more
        PRIVATE_KEY = tw.key;
        return json({ ok: true, agent_address: out.agent_address, account: out.account });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/hl-agent/remove-main" && method === "POST") {
      try {
        const { wallet_id, confirm } = JSON.parse(await readBody());
        if (confirm !== "REMOVE") return json({ ok: false, error: "Type REMOVE to confirm" });
        const { removeMainKey } = await import("./agent-wallet.mjs");
        const removedKey = listWallets().find(w => w.id === String(wallet_id))?.key ?? null;
        const out = await removeMainKey(String(wallet_id));
        // No copy may be left in the env file either.
        if (removedKey && getEnvValue("AGENT_PRIVATE_KEY") === removedKey) removeEnvLines(["AGENT_PRIVATE_KEY"]);
        PRIVATE_KEY = getTradingWallet()?.key ?? PRIVATE_KEY;
        const { compactDatabase } = await import("./db.mjs");
        compactDatabase();          // so the deleted key does not linger in the database file
        return json({ ok: true, ...out });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    // ── Wallet list: kinds, roles, watched addresses (wallet-book.mjs) ──
    if (url.startsWith("/api/wallet-book") && (method === "GET" || method === "POST")) {
      try {
        const wb = await import("./wallet-book.mjs");
        if (url === "/api/wallet-book" && method === "GET") return json({ ok: true, wallets: wb.walletBook() });
        const body = method === "POST" ? JSON.parse((await readBody()) || "{}") : {};
        if (url === "/api/wallet-book/role") return json({ ok: true, ...wb.setRole(String(body.id), String(body.role)) });
        if (url === "/api/wallet-book/daily-limit") return json({ ok: true, ...wb.setDailyBuyLimit(String(body.id), body.usd) });
        if (url === "/api/wallet-book/remove") return json({ ok: true, ...wb.removeWatched(String(body.id)) });
        if (url === "/api/wallet-book/rename") return json({ ok: true, ...wb.renameWallet(String(body.id), body.name) });
        if (url === "/api/wallet-book/order") return json({ ok: true, ...wb.reorderWallets(body.ids) });
        if (url === "/api/wallet-book/watch" || url === "/api/wallet-book/find-smart") {
          // A Cosmos address needs no Alchemy key; an EVM one does (to tell a smart wallet from a plain one)
          const onlyCosmos = url === "/api/wallet-book/watch" && !/0x[0-9a-fA-F]{40}/.test(String(body.text ?? ""));
          if (!process.env.ALCHEMY_API_KEY && !onlyCosmos) return json({ ok: false, error: "An Alchemy API key is needed to read wallets on chain. Add it in Settings first." });
          const { fetchSmartWalletLinks } = await import("./evm/smart-wallets.mjs");
          if (url === "/api/wallet-book/watch") return json({ ok: true, ...(await wb.addWatchAddresses(String(body.text ?? ""), { label: String(body.label ?? ""), links: fetchSmartWalletLinks })) });
          return json({ ok: true, ...(await wb.findSmartWallets({ links: fetchSmartWalletLinks })) });
        }
        return json({ ok: false, error: "Not found" }, 404);
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    // ── Solana key wallets (solana/keys.mjs). Started by the owner from Settings. ──
    if (url.startsWith("/api/solana/key-") && method === "POST") {
      try {
        const body = JSON.parse((await readBody()) || "{}");
        const keys = await import("./solana/keys.mjs");
        if (url === "/api/solana/key-preview") return json({ ok: true, ...(await keys.previewSolanaKey(body.key, { account: body.account ?? 0 })) });
        if (url === "/api/solana/key-add") {
          const wb = await import("./wallet-book.mjs");
          return json({ ok: true, ...(await keys.addSolanaKey({ name: body.name, key: body.key, account: body.account ?? 0, known: wb.walletBook().map(e => e.address).filter(Boolean) })) });
        }
        if (url === "/api/solana/key-remove") {
          if (body.confirm !== "REMOVE") return json({ ok: false, error: "Not confirmed." });
          const { getSolanaKeyRow, deleteWallet: del, compactDatabase } = await import("./db.mjs");
          if (!getSolanaKeyRow(String(body.id))) return json({ ok: false, error: "No Solana key wallet with that id." });
          del(String(body.id));
          compactDatabase();
          return json({ ok: true });
        }
        return json({ ok: false, error: "Not found" }, 404);
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    // ── Bitcoin key wallets (bitcoin/keys.mjs). Started by the owner from Settings. ──
    if (url.startsWith("/api/bitcoin/key-") && method === "POST") {
      try {
        const body = JSON.parse((await readBody()) || "{}");
        const keys = await import("./bitcoin/keys.mjs");
        if (url === "/api/bitcoin/key-preview") return json({ ok: true, ...(await keys.previewBitcoinKey(body.key, { account: body.account ?? 0 })) });
        if (url === "/api/bitcoin/key-add") {
          const wb = await import("./wallet-book.mjs");
          return json({ ok: true, ...(await keys.addBitcoinKey({ name: body.name, key: body.key, account: body.account ?? 0, known: wb.walletBook().map(e => e.address).filter(Boolean) })) });
        }
        if (url === "/api/bitcoin/key-remove") {
          if (body.confirm !== "REMOVE") return json({ ok: false, error: "Not confirmed." });
          const { getBitcoinKeyRow, deleteWallet: del, compactDatabase } = await import("./db.mjs");
          if (!getBitcoinKeyRow(String(body.id))) return json({ ok: false, error: "No Bitcoin key wallet with that id." });
          del(String(body.id));
          compactDatabase();
          return json({ ok: true });
        }
        return json({ ok: false, error: "Not found" }, 404);
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    // ── Cosmos key wallets (cosmos/keys.mjs) and what they can do (cosmos/actions.mjs) ──
    // Every one of these is started by the owner from a screen. None runs on a timer.
    // A claim and swap in progress (cosmos/claim-swap.mjs): the page asks how far it is
    if (url.startsWith("/api/cosmos/claim-swap-job") && method === "GET") {
      const cs = await import("./cosmos/claim-swap.mjs");
      const job = cs.getJob(new URL(url, "http://local").searchParams.get("id"));
      if (job?.status === "done") import("./cosmos/staking-view.mjs").then(m => m._clearStakingCache()).catch(() => {});
      return json({ ok: true, job });
    }
    if (url.startsWith("/api/cosmos/") && method === "POST") {
      // A claim, move or swap changes what is staked or waiting: the Yield page must read it again.
      if (url.endsWith("/claim") || url.endsWith("/claim-swap") || url.endsWith("/ibc") || url.endsWith("/swap") || url.endsWith("/stake")) import("./cosmos/staking-view.mjs").then(m => m._clearStakingCache()).catch(() => {});
      try {
        const body = JSON.parse((await readBody()) || "{}");
        const keys = await import("./cosmos/keys.mjs");
        if (url === "/api/cosmos/key-preview") return json({ ok: true, ...(await keys.previewCosmosKey(body.key, { account: body.account ?? 0 })) });
        if (url === "/api/cosmos/key-add") {
          const wb = await import("./wallet-book.mjs");
          const added = await keys.addCosmosKey({ name: body.name, key: body.key, account: body.account ?? 0, known: wb.walletBook().map(e => e.address).filter(Boolean) });
          return json({ ok: true, ...added });
        }
        if (url === "/api/cosmos/key-remove") {
          if (body.confirm !== "REMOVE") return json({ ok: false, error: "Not confirmed." });
          const { getCosmosKeyRow, deleteWallet: del, compactDatabase } = await import("./db.mjs");
          if (!getCosmosKeyRow(String(body.id))) return json({ ok: false, error: "No Cosmos key wallet with that id." });
          del(String(body.id));
          compactDatabase();
          return json({ ok: true });
        }
        // Who signs: a key from the Keychain, or the vault with its server (wallet id "vultisig")
        const signerFor = async (wallet, chainKey) => {
          if (wallet.startsWith("vault-")) {
            const { loadForCosmos } = await import("./vaults.mjs");
            const { vaultCosmosSigner } = await import("./cosmos/vault-signer.mjs");
            const got = await loadForCosmos({ id: wallet, password: String(body.password ?? "") });
            return vaultCosmosSigner(chainKey, { load: async () => got, expected: got.expected, name: got.name });
          }
          if (wallet !== "vultisig") return keys.cosmosSigner(wallet, chainKey);
          const expected = getEnvValue("VAULT_COSMOS_ADDRESS");
          if (!expected) throw new Error("The vault has no Cosmos address on record.");
          const { vaultCosmosSigner } = await import("./cosmos/vault-signer.mjs");
          const load = async () => {
            const { loadVultisigAccount } = await import("./vultisig-account.mjs");
            const { Chain } = await import("@vultisig/sdk");
            const acct = await loadVultisigAccount({ vultPath: getEnvValue("VULT_FILE_PATH"), password: vaultPassword() });
            return { vault: acct.vault, Chain };
          };
          return vaultCosmosSigner(chainKey, { load, expected });
        };
        // The staking dialog's list: reads only, so no password and no signer
        if (url === "/api/cosmos/staking-state") {
          const [{ walletBook }, sv, st, { cosmosAddressFor }] = await Promise.all([import("./wallet-book.mjs"), import("./cosmos/staking-view.mjs"), import("./cosmos/stake.mjs"), import("./cosmos/address.mjs")]);
          const entry = sv.cosmosEntries(walletBook()).find(e => String(e.id) === String(body.wallet));
          if (!entry) throw new Error("That wallet is not on the list.");
          const chain = st.stakeChain(String(body.chain));
          return json({ ok: true, wallet: entry.name, ...(await st.stakingState(chain, cosmosAddressFor(entry.address, chain.prefix))) });
        }
        // Osmosis concentrated positions (cosmos/cl-actions.mjs): the wallets that can sign there, a pool, a preview, the action itself
        if (url === "/api/cosmos/cl-wallets") {
          await (await import("./vaults.mjs")).fillCosmosAddresses();
          const [{ walletBook }, { cosmosEntries }, { cosmosAddressFor }] = await Promise.all([import("./wallet-book.mjs"), import("./cosmos/staking-view.mjs"), import("./cosmos/address.mjs")]);
          return json({ ok: true, wallets: cosmosEntries(walletBook()).filter(e => e.signs).map(e => ({ id: e.id, name: e.name, address: cosmosAddressFor(e.address, "osmo"), signs: e.signs })).filter(w => w.address) });
        }
        if (url === "/api/cosmos/cl-pool" || url === "/api/cosmos/cl-preview" || url === "/api/cosmos/cl-run") {
          const cl = await import("./cosmos/cl-actions.mjs");
          const action = String(body.action ?? ""), ask = body.ask && typeof body.ask === "object" ? body.ask : {};
          if (url === "/api/cosmos/cl-run" && body.confirm !== "CONFIRM") return json({ ok: false, error: "Not confirmed." });
          const signer = await signerFor(String(body.wallet), "osmosis");
          if (url === "/api/cosmos/cl-pool") return json(await cl.poolFor(signer, String(body.pool ?? "")));
          if (url === "/api/cosmos/cl-preview") return json(await cl.preview(action, signer, ask));
          const out = await cl.run(action, signer, ask);
          import("./cosmos/pools-view.mjs").then(m => m._clearPoolsCache()).catch(() => {});
          if (out.done) try {
            const r = out.record;
            insertTrade({ strategy_id: "cosmos", action: r.action, asset: out.pair, size: r.value_usd ?? 0, price: 1, leverage: 1, pnl: r.income ? r.value_usd ?? null : null,
              result: { chain: "Osmosis", venue: "osmosis", wallet: out.wallet, hash: out.hash, ...r.extra, fee: out.fee, feeSymbol: "OSMO", feeUsd: out.fee_usd, valueUsd: r.value_usd ?? null, signedWith: signer.signs_with === "vault" ? "vault and its server" : "key in the Keychain" } });
          } catch (e) { console.error("[cosmos] could not record the position change:", e.message); }
          const { record, ...told } = out;
          return json(told);
        }
        if (url === "/api/cosmos/stake-preview" || url === "/api/cosmos/stake") {
          const st = await import("./cosmos/stake.mjs");
          const ask = { action: String(body.action), validator: String(body.validator ?? ""), to: String(body.to ?? ""), amount: String(body.amount ?? "") };
          if (url === "/api/cosmos/stake" && body.confirm !== "STAKE") return json({ ok: false, error: "Not confirmed." });
          if (url === "/api/cosmos/stake" && process.env.TRADER_DRY_RUN === "1") return json({ ok: false, error: "Dry run: nothing is signed." });
          st.stakeChain(String(body.chain));                      // refuse before the vault is unlocked
          const signer = await signerFor(String(body.wallet), String(body.chain));
          if (url === "/api/cosmos/stake-preview") return json({ ok: true, ...(await st.previewStake(signer, ask)) });
          const out = await st.runStake(signer, ask);
          const done = out.confirmed && out.ok;
          const label = { stake: "STAKE", unstake: "UNSTAKE", redelegate: "REDELEGATE", claim: "CLAIM REWARDS", compound: "COMPOUND REWARDS" }[out.action];
          if (done) try {
            const income = out.action === "claim" || out.action === "compound";
            insertTrade({
              strategy_id: "cosmos", action: label, asset: out.symbol, size: out.amount, price: out.value_usd != null && out.amount > 0 ? out.value_usd / out.amount : 0, leverage: 1, pnl: income && out.value_usd != null ? out.value_usd - (out.action === "claim" ? out.service_fee_usd ?? 0 : 0) : null,
              result: { serviceFee: out.service_fee ?? 0, serviceFeePct: out.service_fee_pct ?? 0, chain: out.chain, wallet: out.wallet, hash: out.hash, validator: out.from, to: out.to, validators: out.validators, fee: out.fee, feeUsd: out.fee_usd ?? null, signedWith: signer.signs_with === "vault" ? "vault and its server" : "key in the Keychain" },
            });
          } catch (e) { console.error("[cosmos] could not record the staking:", e.message); }
          return json({ ok: true, done, confirmed: out.confirmed, hash: out.hash, error: out.error ?? null, amount: out.amount, symbol: out.symbol });
        }
        if (url === "/api/cosmos/ibc-preview" || url === "/api/cosmos/ibc") {
          const ibc = await import("./cosmos/ibc.mjs");
          const ask = { to: String(body.to), amount: String(body.amount ?? "") };
          ibc.routeFor(String(body.from), ask.to);                 // refuse a bad pair before the vault is unlocked
          const signer = await signerFor(String(body.wallet), String(body.from));
          if (url === "/api/cosmos/ibc-preview") return json({ ok: true, ...(await ibc.previewTransfer(signer, ask)) });
          if (body.confirm !== "SEND") return json({ ok: false, error: "Not confirmed." });
          const out = await ibc.transfer(signer, ask);
          const done = out.confirmed && out.ok;
          // In the history once the source chain has confirmed it; whether it has arrived is said beside it
          if (done) try {
            insertTrade({
              strategy_id: "cosmos", action: "IBC SEND", asset: out.symbol, size: out.amount, price: out.value_usd != null && out.amount > 0 ? out.value_usd / out.amount : 0, leverage: 1, pnl: null,
              result: { from: out.from, to: out.to, wallet: out.wallet, hash: out.hash, channel: out.channel, arrived: out.arrived, fee: out.fee, feeSymbol: out.fee_symbol, feeUsd: out.fee_usd ?? null, signedWith: out.signs_with === "vault" ? "vault and its server" : "key in the Keychain" },
            });
          } catch (e) { console.error("[cosmos] could not record the transfer:", e.message); }
          return json({ ok: true, done, confirmed: out.confirmed, arrived: out.arrived, hash: out.hash, error: out.error ?? null, amount: out.amount, symbol: out.symbol });
        }
        if (url === "/api/cosmos/swap-preview" || url === "/api/cosmos/swap") {
          const swap = await import("./cosmos/swap.mjs");
          const ask = { denom: String(body.denom), amount: String(body.amount ?? "") };
          const signer = await signerFor(String(body.wallet), "osmosis");
          if (url === "/api/cosmos/swap-preview") return json({ ok: true, ...(await swap.previewSwap(signer, ask)) });
          if (body.confirm !== "SWAP") return json({ ok: false, error: "Not confirmed." });
          const out = await swap.swapToUsdc(signer, ask);
          const done = out.confirmed && out.ok;
          if (done) try {
            const got = out.received ?? out.receive;
            insertTrade({
              strategy_id: "cosmos", action: "SWAP TO USDC", asset: out.symbol, size: out.amount, price: out.amount > 0 ? got / out.amount : 0, leverage: 1, pnl: null,
              result: { chain: "Osmosis", wallet: out.wallet, hash: out.hash, receivedUsdc: out.received, quotedUsdc: out.receive, minUsdc: out.receive_min, pools: out.pools, fee: out.fee, feeSymbol: out.fee_symbol, feeUsd: out.fee_usd ?? null, signedWith: out.signs_with === "vault" ? "vault and its server" : "key in the Keychain" },
            });
          } catch (e) { console.error("[cosmos] could not record the swap:", e.message); }
          return json({ ok: true, done, confirmed: out.confirmed, hash: out.hash, error: out.error ?? null, amount: out.amount, symbol: out.symbol, received: out.received, receive: out.receive });
        }
        // Claim, move to Osmosis, swap to USDC: one job the page follows
        if (url === "/api/cosmos/claim-swap-preview" || url === "/api/cosmos/claim-swap") {
          const cs = await import("./cosmos/claim-swap.mjs");
          const wallet = String(body.wallet), chainKey = String(body.chain), percent = Number(body.percent ?? 100);
          const home = await signerFor(wallet, chainKey);
          if (url === "/api/cosmos/claim-swap-preview") return json(await cs.preview(home, { percent }));
          const osmosis = chainKey === "osmosis" ? home : await signerFor(wallet, "osmosis");
          const by = s => (s.signs_with === "vault" ? "vault and its server" : "key in the Keychain");
          // Each step goes into the history once its chain has confirmed it, as the same rows the separate buttons write
          const record = (kind, out) => {
            try {
              if (kind === "claim") insertTrade({ strategy_id: "cosmos", action: "CLAIM REWARDS", asset: out.symbol, size: out.amount, price: out.value_usd != null && out.amount > 0 ? out.value_usd / out.amount : 0, leverage: 1, pnl: out.net_usd ?? out.value_usd ?? null,
                result: { chain: out.chain, wallet: out.wallet, hash: out.hash, validators: out.validators, fee: out.fee, feeUsd: out.fee_usd ?? null, valueUsd: out.value_usd ?? null, serviceFee: out.service_fee ?? 0, serviceFeePct: out.service_fee_pct ?? 0, signedWith: by(home), part: "claim and swap" } });
              if (kind === "ibc") insertTrade({ strategy_id: "cosmos", action: "IBC SEND", asset: out.symbol, size: out.amount, price: out.value_usd != null && out.amount > 0 ? out.value_usd / out.amount : 0, leverage: 1, pnl: null,
                result: { from: out.from, to: out.to, wallet: out.wallet, hash: out.hash, channel: out.channel, arrived: out.arrived, fee: out.fee, feeSymbol: out.fee_symbol, feeUsd: out.fee_usd ?? null, signedWith: by(home), part: "claim and swap" } });
              if (kind === "swap") { const got = out.received ?? out.receive; insertTrade({ strategy_id: "cosmos", action: "SWAP TO USDC", asset: out.symbol, size: out.amount, price: out.amount > 0 ? got / out.amount : 0, leverage: 1, pnl: null,
                result: { chain: "Osmosis", wallet: out.wallet, hash: out.hash, receivedUsdc: out.received, quotedUsdc: out.receive, minUsdc: out.receive_min, pools: out.pools, fee: out.fee, feeSymbol: out.fee_symbol, feeUsd: out.fee_usd ?? null, signedWith: by(osmosis), part: "claim and swap" } }); }
            } catch (e) { console.error("[cosmos] could not record a claim-and-swap step:", e.message); }
          };
          return json({ ok: true, job: await cs.start({ home, osmosis }, { percent, confirm: body.confirm }, { record }) });
        }
        if (url === "/api/cosmos/claim-preview" || url === "/api/cosmos/claim") {
          const actions = await import("./cosmos/actions.mjs");
          const signer = await signerFor(String(body.wallet), String(body.chain));
          if (url === "/api/cosmos/claim-preview") return json({ ok: true, ...(await actions.previewClaim(signer)) });
          if (body.confirm !== "CLAIM") return json({ ok: false, error: "Not confirmed." });
          const out = await actions.claimRewards(signer);
          const done = out.confirmed && out.ok;
          // In the trade history only once the chain has confirmed it
          if (done) try {
            insertTrade({
              strategy_id: "cosmos", action: "CLAIM REWARDS", asset: out.symbol, size: out.amount, price: out.value_usd != null && out.amount > 0 ? out.value_usd / out.amount : 0, leverage: 1, pnl: out.net_usd ?? out.value_usd ?? null,
              result: { chain: out.chain, wallet: out.wallet, hash: out.hash, validators: out.validators, fee: out.fee, feeUsd: out.fee_usd ?? null, valueUsd: out.value_usd ?? null, serviceFee: out.service_fee ?? 0, serviceFeePct: out.service_fee_pct ?? 0, signedWith: signer.signs_with === "vault" ? "vault and its server" : "key in the Keychain" },
            });
          } catch (e) { console.error("[cosmos] could not record the claim:", e.message); }
          return json({ ok: true, done, confirmed: out.confirmed, hash: out.hash, error: out.error ?? null, amount: out.amount, symbol: out.symbol });
        }
        return json({ ok: false, error: "Not found" }, 404);
      } catch (e) { return json({ ok: false, error: e.message, code: e.code }); }
    }

    // ── Vault shares signed with another device (vaults.mjs) ──
    if (url.startsWith("/api/vaults/") && (method === "GET" || method === "POST")) {
      try {
        const v = await import("./vaults.mjs");
        if (url.startsWith("/api/vaults/job") && method === "GET") {
          const job = v.getJob(new URL("http://x" + url).searchParams.get("id") ?? "");
          return json(job ? { ok: true, job } : { ok: false, error: "No such signing request" });
        }
        const body = method === "POST" ? JSON.parse((await readBody()) || "{}") : {};
        if (url === "/api/vaults/preview") return json({ ok: true, preview: await v.previewShare({ content: String(body.content ?? ""), password: String(body.password ?? "") }) });
        if (url === "/api/vaults/add") return json({ ok: true, share: await v.addShare({ content: String(body.content ?? ""), password: String(body.password ?? ""), name: body.name }) });
        if (url === "/api/vaults/remove") return json({ ok: true, ...v.removeShare(String(body.id)) });
        if (url === "/api/vaults/test") return json({ ok: true, job: v.startPairingTest({ id: String(body.id), password: String(body.password ?? "") }) });
        if (url === "/api/vaults/cancel") return json({ ok: true, job: v.cancelJob(String(body.id)) });
        // Unattended signing with a Fast Vault (vaults.mjs storePassword): the password is proved, kept in the Keychain,
        // and the vault becomes Automated in one step, because that is the one thing the owner is agreeing to.
        if (url === "/api/vaults/read-cosmos") {
          const out = await v.readCosmosAddress({ id: String(body.id), password: String(body.password ?? "") });
          (await import("./cosmos/staking-view.mjs"))._clearStakingCache();
          return json({ ok: true, ...out });
        }
        if (url === "/api/vaults/allow-unattended") {
          const out = await v.storePassword({ id: String(body.id), password: String(body.password ?? "") });
          (await import("./wallet-book.mjs")).setRole(String(body.id), "automated");
          return json({ ok: true, ...out });
        }
        if (url === "/api/vaults/stop-unattended") return json({ ok: true, ...v.removeStoredPassword(String(body.id)) });
        if (url === "/api/vaults/touch") return json({ ok: true, ...(await v.storeTouchPassword({ id: String(body.id), password: String(body.password ?? "") })) });
        if (url === "/api/vaults/touch-stop") return json({ ok: true, ...v.removeTouchPassword(String(body.id)) });
        if (url === "/api/vaults/forget") return json({ ok: true, ...v.forgetPassword(String(body.id)) });
        if (url === "/api/vaults/collect-preview" || url === "/api/vaults/collect") {
          // Collect a Uniswap position's fees with a vault and its other device (vault-actions.mjs)
          const a = await import("./vault-actions.mjs");
          const ask = { walletAddress: String(body.walletAddress ?? ""), tokenId: String(body.tokenId ?? ""), token0: body.token0 ?? null, token1: body.token1 ?? null };
          if (!/^[0-9]+$/.test(ask.tokenId)) return json({ ok: false, error: "tokenId required" });
          if (url === "/api/vaults/collect-preview") return json({ ok: true, preview: await a.previewCollect(ask) });
          return json({ ok: true, job: await a.startCollectFees({ ...ask, password: String(body.password ?? "") }) });
        }
        return json({ ok: false, error: "Not found" }, 404);
      } catch (e) { return json({ ok: false, error: e.message, code: e.code ?? null }); }
    }

    // Pools the owner listed on the Yield page (lp/pools.mjs). Read only.
    if ((url === "/api/lp/pools" || url.startsWith("/api/lp/pools/stats?")) && method === "GET") {
      try { return json({ ok: true, ...(await (await import("./lp/routes.mjs")).handlePools(url, "GET")) }); }
      catch (e) { return json({ ok: false, error: e.message }); }
    }

    // ── Liquidity positions: remove, add, move (lp/actions.mjs). Owner's click only. ──
    if (url.startsWith("/api/lp/") && method === "POST") {
      try {
        const { handleLp, handlePools, handleLimit } = await import("./lp/routes.mjs");
        const body = JSON.parse((await readBody()) || "{}");
        if (url.startsWith("/api/lp/limit/")) return json({ ok: true, ...(await handleLimit(url, body)) });
        if (url.startsWith("/api/lp/pools/")) return json({ ok: true, ...(await handlePools(url, "POST", body)) });
        return json({ ok: true, ...(await handleLp(url, body)) });
      } catch (e) { return json({ ok: false, error: e.message, code: e.code ?? null }, e.status ?? 200); }
    }

    // ── Keys out of files (key-migration.mjs) ──
    if (url === "/api/keys/status" && method === "GET") {
      try { return json({ ok: true, status: migrationStatus() }); }
      catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/keys/move" && method === "POST") {
      try {
        const { confirm } = JSON.parse(await readBody());
        if (confirm !== "MOVE") return json({ ok: false, error: "Type MOVE to confirm" });
        const out = moveKeysToKeychain();
        PRIVATE_KEY = getTradingWallet()?.key ?? PRIVATE_KEY;
        return json({ ok: true, ...out });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }
    // ── Touch ID for wallet keys (owner's click only; each of these asks for a touch) ──
    if (url === "/api/keys/fingerprint" && method === "GET") {
      try { return json({ ok: true, status: fingerprintStatus() }); }
      catch (e) { return json({ ok: false, error: e.message }); }
    }
    if (url === "/api/keys/fingerprint" && method === "POST") {
      try {
        const { on, confirm } = JSON.parse(await readBody());
        if (on === true) {
          if (confirm !== "TOUCH") return json({ ok: false, error: "Type TOUCH to confirm" });
          return json({ ok: true, ...turnOnFingerprint() });
        }
        if (on === false) {
          if (confirm !== "OFF") return json({ ok: false, error: "Type OFF to confirm" });
          const out = turnOffFingerprint();
          PRIVATE_KEY = getTradingWallet()?.key ?? PRIVATE_KEY;
          return json({ ok: true, ...out });
        }
        return json({ ok: false, error: "Say on or off" });
      } catch (e) { return json({ ok: false, error: e.message, code: e.code ?? null }); }
    }
    if (url === "/api/keys/unlock" && method === "POST") {
      try {
        const out = unlockWalletKeys();
        PRIVATE_KEY = getTradingWallet()?.key ?? PRIVATE_KEY;
        return json({ ok: true, ...out });
      } catch (e) { return json({ ok: false, error: e.message, code: e.code ?? null }); }
    }
    if (url === "/api/hl-agent/status" && method === "GET") {
      try {
        const { checkTradingKey } = await import("./agent-wallet.mjs");
        return json({ ok: true, status: await checkTradingKey() });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    if (url.startsWith("/api/wallets/") && method === "PATCH") {
      const id = decodeURIComponent(url.replace("/api/wallets/", ""));
      const updates = JSON.parse(await readBody());
      const wallet = listWallets().find(w => w.id === id);
      if (!wallet) {
        // A watched address: it has no key, so only its display flags can change.
        const watched = (await import("./db.mjs")).listWalletBookRows().find(r => r.id === id && !r.has_key);
        if (!watched || updates.use_for_trading) return json({ ok: false, error: watched ? "A watched address has no key, so it cannot trade." : "Wallet not found" }, watched ? 400 : 404);
        updateWalletFlags(id, updates);
        return json({ ok: true });
      }
      if (updates.use_for_trading) {
        // Only a wallet the owner has marked Automated may trade unattended.
        try { (await import("./wallet-book.mjs")).chooseTradingWallet(id); }
        catch (e) { return json({ ok: false, error: e.message }); }
        // Selecting a raw-key wallet turns off the Vultisig signer.
        writeEnvValues({ VAULT_ACTIVE: "false" });
        removeEnvLines(["AGENT_PRIVATE_KEY"]);      // was a copy of the previous trading wallet's key
        PRIVATE_KEY = wallet.key; // keep the live binding in sync
      } else {
        updateWalletFlags(id, updates);
      }
      return json({ ok: true });
    }

    // ── Staking contracts ─────────────────────────────────────────────────────

    if (url === "/api/staking-contracts" && method === "GET") {
      return json(listStakingContracts());
    }

    if (url === "/api/staking-contracts" && method === "POST") {
      const { name, chain, address, token_symbol, token_address } = JSON.parse(await readBody());
      if (!name?.trim()) return json({ ok: false, error: "Name required" }, 400);
      if (!address?.startsWith("0x") || address.length !== 42) return json({ ok: false, error: "Invalid address" }, 400);
      const validChains = ["base", "arbitrum", "ethereum", "robinhood"];
      if (!validChains.includes(chain)) return json({ ok: false, error: "Invalid chain" }, 400);
      insertStakingContract({ id: "sc-" + Date.now(), name: name.trim(), chain, address,
        token_symbol: token_symbol?.trim() || null,
        token_address: token_address?.trim() || null });
      return json({ ok: true });
    }

    if (url.startsWith("/api/staking-contracts/") && method === "DELETE") {
      const id = decodeURIComponent(url.replace("/api/staking-contracts/", ""));
      deleteStakingContract(id);
      return json({ ok: true });
    }

    if (url.startsWith("/api/staking-balance") && method === "GET") {
      const qp = new URL("http://x" + url).searchParams;
      const preferredChain = qp.get("chain") || "base";
      const contractAddress = qp.get("address");
      const walletAddress = qp.get("wallet");
      if (!contractAddress || !walletAddress) return json({ ok: false, error: "address and wallet required" }, 400);
      try {
        const { formatUnits } = await import("viem");
        // The same chains, and the same clients, as the liquidity tools (lp/chains.mjs): Base, Ethereum, Arbitrum, Robinhood Chain.
        const { lpClient } = await import("./lp/chains.mjs");
        const STAKING_CHAINS = ["base", "arbitrum", "ethereum", "robinhood"];

        // Single uint256 return
        const viewU = (name) => ({ name, type: "function", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }], stateMutability: "view" });
        // Struct return — take first uint256 field (staked amount)
        const viewStruct = (name) => ({ name, type: "function", inputs: [{ type: "address" }],
          outputs: [{ type: "tuple", components: [{ name: "amountStaked", type: "uint256" }, { name: "misc", type: "uint256" }] }], stateMutability: "view" });

        const STAKED_FNS = [
          { fn: "stakeOf",          abi: viewU("stakeOf") },
          { fn: "stakedOf",         abi: viewU("stakedOf") },
          { fn: "balanceOf",        abi: viewU("balanceOf") },
          { fn: "getUserStake",     abi: viewU("getUserStake") },
          { fn: "stakedBalanceOf",  abi: viewU("stakedBalanceOf") },
          { fn: "stakedBalance",    abi: viewU("stakedBalance") },
          { fn: "staked",           abi: viewU("staked") },
          { fn: "depositOf",        abi: viewU("depositOf") },
          { fn: "stakes",           abi: viewStruct("stakes"),  struct: true },
          { fn: "userInfo",         abi: viewStruct("userInfo"), struct: true },
        ];
        const EARNED_FNS = ["earned", "pendingRewards", "rewardOf", "pendingReward", "claimable", "getPendingReward", "rewards"];

        // Try preferred chain first, then others
        const chainOrder = [...new Set([preferredChain, ...STAKING_CHAINS])].filter(c => STAKING_CHAINS.includes(c));
        let client, usedChain;
        for (const c of chainOrder) {
          const cl = lpClient(c);
          const code = await cl.getBytecode({ address: contractAddress }).catch(() => null);
          if (code && code !== "0x") { client = cl; usedChain = c; break; }
        }
        if (!client) return json({ ok: false, error: "Contract not found on Base, Arbitrum, Ethereum or Robinhood Chain" }, 400);

        const DEC_ABI = [{ name: "decimals", type: "function", inputs: [], outputs: [{ type: "uint8" }], stateMutability: "view" }];
        const SYM_ABI = [{ name: "symbol", type: "function", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" }];
        const addrGetter = fn => [{ name: fn, type: "function", inputs: [], outputs: [{ type: "address" }], stateMutability: "view" }];
        // The token that is staked: named by the owner, else asked of the contract under the names such contracts use.
        const STAKE_TOKEN_FNS = ["stakingToken", "stakeToken", "token", "asset", "imdo", "rewardToken"];
        let stakeToken = /^0x[0-9a-fA-F]{40}$/.test(qp.get("tokenAddress") ?? "") ? qp.get("tokenAddress") : null;
        for (const fn of stakeToken ? [] : STAKE_TOKEN_FNS) {
          try { stakeToken = await client.readContract({ address: contractAddress, abi: addrGetter(fn), functionName: fn }); break; } catch {}
        }
        // Decimals: the staking contract's own when it is itself a token, else the staked token's, else 18.
        let decimals = 18;
        try { decimals = Number(await client.readContract({ address: contractAddress, abi: DEC_ABI, functionName: "decimals" })); }
        catch { if (stakeToken) { try { decimals = Number(await client.readContract({ address: stakeToken, abi: DEC_ABI, functionName: "decimals" })); } catch {} } }

        let rawStaked = null, stakedFn = null;
        for (const { fn, abi, struct } of STAKED_FNS) {
          try {
            const result = await client.readContract({ address: contractAddress, abi: [abi], functionName: fn, args: [walletAddress] });
            rawStaked = struct ? result.amountStaked : result;
            stakedFn = fn;
            break;
          } catch {}
        }
        if (rawStaked === null) return json({ ok: false, error: `No staked balance function found on ${usedChain}` }, 400);

        let rawEarned = null;
        for (const fn of EARNED_FNS) {
          try {
            rawEarned = await client.readContract({ address: contractAddress, abi: [viewU(fn)], functionName: fn, args: [walletAddress] });
            break;
          } catch {}
        }

        // A contract that pays rewards in several tokens: rewardTokens() and earned(account, token).
        // The zero address in that list is the chain's own coin (ETH). Each is priced on its own; one without a price is listed without dollars.
        let rewards = null;
        if (rawEarned === null) {
          try {
            const ZERO = "0x0000000000000000000000000000000000000000";
            const tokens = await client.readContract({ address: contractAddress, abi: [{ name: "rewardTokens", type: "function", inputs: [], outputs: [{ type: "address[]" }], stateMutability: "view" }], functionName: "rewardTokens" });
            const earned2 = [{ name: "earned", type: "function", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }], stateMutability: "view" }];
            const list = [];
            for (const t of tokens.slice(0, 12)) {
              const raw = await client.readContract({ address: contractAddress, abi: earned2, functionName: "earned", args: [walletAddress, t] });
              const native = t.toLowerCase() === ZERO;
              const [symbol, dec] = native ? ["ETH", 18] : await Promise.all([
                client.readContract({ address: t, abi: SYM_ABI, functionName: "symbol" }).catch(() => t.slice(0, 6) + "…"),
                client.readContract({ address: t, abi: DEC_ABI, functionName: "decimals" }).then(Number).catch(() => 18),
              ]);
              let price = null;
              if (raw > 0n) {
                try {
                  const key = native ? "coingecko:ethereum" : `${usedChain}:${t.toLowerCase()}`;
                  const entry = Object.values((await (await fetch(`https://coins.llama.fi/prices/current/${key}`, { signal: AbortSignal.timeout(8000) })).json()).coins ?? {})[0];
                  if (entry?.price) price = entry.price;
                } catch {}
              }
              const amount = parseFloat(formatUnits(raw, dec));
              list.push({ token: t, symbol, amount, usd: price !== null ? amount * price : null });
            }
            rewards = list;
          } catch {}
        }

        // Get token USD price — prioritize: explicit token_address param → contract lookup → HL mid-price by symbol
        const explicitTokenAddr = qp.get("tokenAddress");
        const tokenSymbol = qp.get("tokenSymbol");
        let tokenPriceUsd = null;

        // 1. Try DeFiLlama with explicit token address
        if (explicitTokenAddr) {
          try {
            const pr = await fetch(`https://coins.llama.fi/prices/current/${usedChain}:${explicitTokenAddr.toLowerCase()}`);
            const entry = Object.values((await pr.json()).coins ?? {})[0];
            if (entry?.price) tokenPriceUsd = entry.price;
          } catch {}
        }

        // 2. Try resolving token address from contract, then DeFiLlama
        if (tokenPriceUsd === null) {
          if (stakeToken && !explicitTokenAddr) {
            try {
              const pr = await fetch(`https://coins.llama.fi/prices/current/${usedChain}:${stakeToken.toLowerCase()}`);
              const entry = Object.values((await pr.json()).coins ?? {})[0];
              if (entry?.price) tokenPriceUsd = entry.price;
            } catch {}
          }
        }

        // 3. Fall back to Hyperliquid mid-price by token symbol
        if (tokenPriceUsd === null && tokenSymbol) {
          try {
            const hlRes = await fetch("https://api.hyperliquid.xyz/info", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ type: "allMids" }),
            });
            const mids = await hlRes.json();
            const midKey = Object.keys(mids).find(k => k.toUpperCase() === tokenSymbol.toUpperCase());
            if (midKey) tokenPriceUsd = parseFloat(mids[midKey]);
          } catch {}
        }

        const stakedNum = parseFloat(formatUnits(rawStaked, decimals));
        const earnedNum = rawEarned !== null ? parseFloat(formatUnits(rawEarned, decimals)) : null;
        return json({
          staked: formatUnits(rawStaked, decimals),
          earned: earnedNum !== null ? String(earnedNum) : null,
          stakedUsd: tokenPriceUsd !== null ? stakedNum * tokenPriceUsd : null,
          earnedUsd: rewards ? (rewards.some(r => r.usd !== null) ? rewards.reduce((sum, r) => sum + (r.usd ?? 0), 0) : null)
            : tokenPriceUsd !== null && earnedNum !== null ? earnedNum * tokenPriceUsd : null,
          rewards,                       // set when rewards come in several tokens: [{ token, symbol, amount, usd }]
          tokenPriceUsd, chain: usedChain, stakedFn,
        });
      } catch (e) { return json({ ok: false, error: e.message }, 500); }
    }

    // ── Schwab option writing ─────────────────────────────────────────────────

    if (url === "/api/schwab/signin" && method === "GET") {
      const { signInStatus } = await import("./schwab-signin.mjs");
      const status = signInStatus();
      if (status.state === "done") {        // clear an expiry warning at once
        const { checkSchwabSignIn } = await import("./schwab-expiry.mjs");
        checkSchwabSignIn(getSchwabClient()?.tokenStatus(), await import("./db.mjs"));
      }
      return json(status);
    }
    if (url === "/api/schwab/signin" && method === "POST") {
      const client = getSchwabClient();
      if (!client) return json({ ok: false, error: "Enter the API Key and App Secret above and save first." });
      try {
        const { startSignIn } = await import("./schwab-signin.mjs");
        return json({ ok: true, ...await startSignIn(client) });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    if (url.startsWith("/api/schwab/info") && method === "GET" || (url === "/api/schwab/order-preview" || url === "/api/schwab/order") && method === "POST") {
      try {
        const client = getSchwabClient();
        if (!client?.isAuthorized()) return json({ ok: false, error: "Schwab not authorized" });
        const so = await import("./schwab-orders.mjs");
        if (method === "GET") return json({ ok: true, ...await so.symbolInfo(new URL("http://x" + url).searchParams.get("symbol"), { client }) });
        const input = JSON.parse(await readBody());
        if (url === "/api/schwab/order") return json({ ok: true, ...await so.placeOrder(input, { client }) });
        const { summary, warnings } = await so.previewOrder(input, { client });
        return json({ ok: true, summary, warnings });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    if (url.startsWith("/schwab/option-mid") && method === "GET") {
      try {
        const sc = getSchwabClient();
        if (!sc?.isAuthorized()) return json({ error: "Schwab not authorized" }, 401);
        const qs     = new URL("http://x" + url).searchParams;
        const ticker = qs.get("ticker");
        const type   = (qs.get("type") || "CALL").toUpperCase();
        const strike = parseFloat(qs.get("strike") || "0");
        const expiry = qs.get("expiry"); // YYYY-MM-DD
        if (!ticker || !strike || !expiry) return json({ error: "ticker, strike, expiry required" }, 400);
        const raw = await sc.getOptionChain(ticker, { contractType: type, strikeCount: 100, fromDate: expiry, toDate: expiry });
        const map = type === "PUT" ? raw?.putExpDateMap : raw?.callExpDateMap;
        if (!map) return json({ error: "No chain data for " + ticker }, 404);
        for (const strikes of Object.values(map)) {
          for (const contracts of Object.values(strikes)) {
            for (const c of contracts) {
              if (Math.abs(c.strikePrice - strike) < 0.01 && !c.nonStandard) {
                const mid = parseFloat((((c.bid ?? 0) + (c.ask ?? 0)) / 2).toFixed(2));
                return json({ symbol: c.symbol, mid, bid: c.bid ?? 0, ask: c.ask ?? 0, dte: c.daysToExpiration ?? null });
              }
            }
          }
        }
        return json({ error: "Contract not found for " + ticker + " $" + strike + " " + type + " " + expiry }, 404);
      } catch (e) { return json({ error: e.message }, 500); }
    }

    if (url.startsWith("/schwab/chains") && method === "GET") {
      try {
        const sc = getSchwabClient();
        if (!sc?.isAuthorized()) return json({ error: "Schwab not authorized" }, 401);
        const qs = new URL("http://x" + url).searchParams;
        const symbol = qs.get("symbol");
        const type   = (qs.get("type") || "CALL").toUpperCase();
        if (!symbol) return json({ error: "symbol required" }, 400);
        // Fetch ~60 DTE window
        const from = new Date(); from.setDate(from.getDate() + 1);
        const to   = new Date(); to.setDate(to.getDate() + 90);
        const fmt  = d => d.toISOString().slice(0, 10);
        const raw  = await sc.getOptionChain(symbol, { contractType: type, strikeCount: 20, fromDate: fmt(from), toDate: fmt(to) });
        if (!raw) return json({ error: "No chain data" }, 404);
        const map  = type === "PUT" ? raw.putExpDateMap : raw.callExpDateMap;
        if (!map) return json({ expirations: [], byExpiry: {} });
        const byExpiry = {};
        for (const [expKey, strikes] of Object.entries(map)) {
          const expDate = expKey.split(":")[0]; // "2026-06-12:18" → "2026-06-12"
          const contracts = [];
          for (const [, ctrs] of Object.entries(strikes)) {
            for (const c of ctrs) {
              if (c.nonStandard) continue;
              contracts.push({
                symbol: c.symbol,
                strike: c.strikePrice,
                bid:    c.bid ?? 0,
                ask:    c.ask ?? 0,
                mid:    parseFloat(((( c.bid ?? 0) + (c.ask ?? 0)) / 2).toFixed(2)),
                delta:  c.delta ?? null,
                dte:    c.daysToExpiration ?? null,
              });
            }
          }
          if (contracts.length) byExpiry[expDate] = contracts.sort((a, b) => a.strike - b.strike);
        }
        const expirations = Object.keys(byExpiry).sort();
        return json({ expirations, byExpiry, underlying: raw.underlyingPrice ?? null });
      } catch (e) { return json({ error: e.message }, 500); }
    }

    if (url === "/schwab/write" && method === "POST") {
      try {
        const sc = getSchwabClient();
        if (!sc?.isAuthorized()) return json({ error: "Schwab not authorized" }, 401);
        const { optionSymbol, contracts, limitPrice, instruction = "SELL_TO_OPEN" } = JSON.parse(await readBody());
        if (!optionSymbol || !contracts || !limitPrice) return json({ error: "optionSymbol, contracts, limitPrice required" }, 400);
        const validInstructions = ["SELL_TO_OPEN", "BUY_TO_CLOSE"];
        if (!validInstructions.includes(instruction)) return json({ error: "invalid instruction" }, 400);
        const nums = await sc.getAccountNumbers();
        const hash = process.env.SCHWAB_ACCOUNT_HASH || nums?.[0]?.hashValue;
        if (!hash) return json({ error: "No account hash found" }, 500);
        await sc.placeOrder(hash, {
          orderType:          "LIMIT",
          session:            "NORMAL",
          duration:           "GOOD_TILL_CANCEL",
          price:              parseFloat(parseFloat(limitPrice).toFixed(2)),
          orderStrategyType:  "SINGLE",
          orderLegCollection: [{
            instruction,
            quantity:    parseInt(contracts),
            instrument:  { symbol: optionSymbol, assetType: "OPTION" },
          }],
        });
        return json({ ok: true });
      } catch (e) { return json({ error: e.message }, 500); }
    }

    // ── Uniswap ────────────────────────────────────────────────────────────────

    async function getUniswapAddresses() {
      const { privateKeyToAccount } = await import("viem/accounts");
      const uniWallets = listWallets().filter(w => w.show_on_uniswap);
      const list = uniWallets.length
        ? uniWallets.map(w => { try { return { address: privateKeyToAccount(w.key).address, key: w.key }; } catch { return null; } }).filter(Boolean)
        : (PRIVATE_KEY ? [{ address: privateKeyToAccount(PRIVATE_KEY).address, key: PRIVATE_KEY }] : []);
      // Vultisig vault — read-only (no key; fee collection not available for it)
      const va = getEnvValue("VAULT_ADDRESS");
      if (getEnvValue("VAULT_SHOW_ON_UNISWAP") === "true" && va && !list.some(e => e.address.toLowerCase() === va.toLowerCase())) {
        list.push({ address: va, key: null });
      }
      // Vault shares and watched addresses with "Uniswap" ticked (wallet-book.mjs): their
      // positions are shown. The app holds no key for them, so `key` is null.
      try {
        const { walletBook } = await import("./wallet-book.mjs");
        for (const e of walletBook()) {
          if (e.source !== "wallets" || !e.address || !e.address.startsWith("0x") || !e.show_on_uniswap || e.kind === "hl_agent") continue;
          if (!list.some(x => x.address.toLowerCase() === e.address)) list.push({ address: e.address, key: null });
        }
      } catch (e) { console.error("[dashboard] uniswap wallets:", e.message); }
      return list;
    }

    if (url === "/premium-fade" && method === "GET") return send(await premiumFadePage());

    if (url === "/premium-fade/watchlist" && (method === "POST" || method === "DELETE")) {
      try {
        const key = process.env.AGENT_API_KEY?.trim();
        if (!key) return json({ error: "No AgentSignal API key configured" }, 401);
        const { ticker } = JSON.parse((await readBody()) || "{}");
        if (!ticker) return json({ error: "ticker required" }, 400);
        const r = await fetch(`${getSignalUrl()}/api/premium-fade/subscribe`, {
          method,
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
          body: JSON.stringify({ ticker }),
        });
        const d = await r.json().catch(() => ({}));
        return json(d, r.status);
      } catch (e) { return json({ error: e.message }, 500); }
    }
    if (url === "/uniswap" && method === "GET") return send(renderUniswapPage());

    // Swap page: one card for every network the app can swap on (swap/engine.mjs). A swap starts only on the owner's click.
    if (url === "/swap" && method === "GET") return send(shell("Swap", `<style>${SWAP_CSS}</style>${renderSwapPage()}`, "swap"));
    if (url.startsWith("/api/swap/")) {
      try {
        const engine = await import("./swap/engine.mjs");
        const path = url.split("?")[0], query = new URL(url, "http://localhost").searchParams;
        if (method === "GET") {
          if (path === "/api/swap/config") return json({ ok: true, ...(await engine.config()) });
          if (path === "/api/swap/tokens") return json({ ok: true, ...(await (await import("./swap/tokens.mjs")).searchTokens(query.get("chain"), query.get("q") ?? "")) });
          if (path === "/api/swap/job") { const job = engine.getJob(query.get("id")); return json(job ? { ok: true, job } : { ok: false, error: "No such swap." }); }
          return json({ ok: false, error: "Not found" }, 404);
        }
        if (method !== "POST") return json({ ok: false, error: "Not found" }, 404);
        const body = JSON.parse((await readBody()) || "{}");
        if (path === "/api/swap/quote") return json(await engine.quote(body));
        if (path === "/api/swap/balance") return json({ ok: true, ...(await engine.balance(body)) });
        if (path === "/api/swap/start") return json({ ok: true, job: await engine.start(body) });
        if (path === "/api/swap/cancel") { const job = engine.cancelJob(body.id); return json(job ? { ok: true, job } : { ok: false, error: "No such swap." }); }
        if (path === "/api/swap/resume") { const job = engine.resume(); return json(job ? { ok: true, job } : { ok: false, error: "Nothing to follow." }); }
        if (path === "/api/swap/dismiss") return json(engine.dismissPending());
        return json({ ok: false, error: "Not found" }, 404);
      } catch (e) {
        return json({ ok: false, error: String(e?.message ?? e).split("\n")[0].slice(0, 300) });
      }
    }

    // Move to cash: a plan of what leaving every position would take. Read only (cash-plan.mjs).
    if (url === "/cash" && method === "GET") {
      try {
        const cp = await import("./cash-plan.mjs");
        return send(shell("Move to cash", cp.renderCashPlan(cp.buildPlan(await cp.gatherSources())), "cash"));
      } catch (e) {
        return send(shell("Move to cash", `<p class="hint" style="color:#f87171">The plan could not be built: ${escHtml(e.message)}</p>`, "cash"));
      }
    }

    // What every listed wallet has staked on Cosmos chains, chain by chain. Read only.
    if ((url === "/api/yield/pools" || url.startsWith("/api/yield/pools?")) && method === "GET") {
      try {
        await (await import("./vaults.mjs")).fillCosmosAddresses();
        await fillVaultThorAddress();
        const [{ walletBook }, pv] = await Promise.all([import("./wallet-book.mjs"), import("./cosmos/pools-view.mjs")]);
        return json({ ok: true, ...(await pv.poolsView(walletBook(), { fresh: url.includes("fresh=1") })) });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    // ── Raydium positions on Solana (raydium/actions.mjs). Started by the owner from the Yield page. ──
    if (url.startsWith("/api/raydium/")) {
      try {
        const ray = await import("./raydium/actions.mjs");
        const q = new URL(url, "http://local").searchParams, path = url.split("?")[0];
        if (method === "GET" && path === "/api/raydium/wallets") { await (await import("./vaults.mjs")).fillCosmosAddresses(); return json({ ok: true, wallets: await ray.wallets() }); }
        if (method === "GET" && path === "/api/raydium/pool") return json(await ray.info({ wallet: q.get("wallet"), nft: q.get("nft") || null, pool: q.get("address") || null }));
        if (method === "GET" && path === "/api/raydium/job") return json({ ok: true, job: ray.getJob(q.get("id")) });
        if (method === "POST") {
          const body = JSON.parse((await readBody()) || "{}");
          if (path === "/api/raydium/preview") return json(await ray.preview(body));
          if (path === "/api/raydium/start") {
            const job = await ray.start(body);
            try { (await import("./cosmos/pools-view.mjs"))._clearPoolsCache(); } catch {}
            return json({ ok: true, job });
          }
          if (path === "/api/raydium/cancel") return json({ ok: true, job: ray.cancelJob(body.id) });
        }
        return json({ ok: false, error: "Not found" }, 404);
      } catch (e) { return json({ ok: false, error: String(e.message).split("\n")[0] }); }
    }

    // A token's logo for the Yield page (token-icons.mjs): a redirect, or 404 and the initials stay
    if (url.startsWith("/api/token-icon?") && method === "GET") {
      const q = new URL(url, "http://local").searchParams;
      const logo = await tokenIcon({ chain: q.get("chain") ?? "", symbol: q.get("symbol") ?? "", address: q.get("address") ?? "" });
      res.writeHead(logo ? 302 : 404, { ...(logo ? { Location: logo } : {}), "Cache-Control": "private, max-age=86400" });
      return res.end();
    }

    if (url.startsWith("/api/yield/staking") && method === "GET") {
      try {
        const [{ walletBook }, sv] = await Promise.all([import("./wallet-book.mjs"), import("./cosmos/staking-view.mjs")]);
        await (await import("./vaults.mjs")).fillCosmosAddresses();
        const entries = sv.cosmosEntries(walletBook());
        const view = await sv.stakingByChain(entries, { fresh: url.includes("fresh=1") });
        return json({ ok: true, wallets: entries.length, ...view });
      } catch (e) { return json({ ok: false, error: e.message }); }
    }

    if (url === "/uniswap/wallet" && method === "GET") {
      try {
        const addresses = (await getUniswapAddresses()).map(a => a.address);
        return json({ address: addresses[0] ?? null, addresses });
      } catch { return json({ address: null, addresses: [] }); }
    }

    if (url === "/uniswap/positions" && method === "GET") {
      try {
        const addresses = await getUniswapAddresses();
        if (!addresses.length) return json({ error: "No wallets configured" }, 400);
        const all = await Promise.all(addresses.map(({ address }) => getV3Positions(address).then(r => r.positions.map(p => ({ ...p, walletAddress: address })))));
        return json({ positions: all.flat() });
      } catch (e) { return json({ error: e.message }, 500); }
    }

    if ((url === "/uniswap/arbitrum/positions" || url === "/uniswap/ethereum/positions") && method === "GET") {
      try {
        const addresses = await getUniswapAddresses();
        if (!addresses.length) return json({ error: "No wallets configured" }, 400);
        const chain = url.includes("/arbitrum/") ? "arbitrum" : "ethereum";
        const all = await Promise.all(addresses.map(({ address }) => getV3PositionsForChain(address, chain).then(r => r.positions.map(p => ({ ...p, version: "v3", walletAddress: address })))));
        // V4 on Ethereum, read with evm/uniswap.mjs (it knows Ethereum's V4 contracts; Arbitrum's are not in it yet)
        let v4 = [];
        if (chain === "ethereum" && process.env.ALCHEMY_API_KEY) {
          const { fetchV4Positions } = await import("./evm/uniswap.mjs");
          v4 = (await Promise.all(addresses.map(({ address }) => fetchV4Positions(1, address).then(ps => ps.map(p => ({ ...p, version: "v4", walletAddress: address }))).catch(() => [])))).flat();
        }
        return json({ positions: [...all.flat(), ...v4] });
      } catch (e) { return json({ error: e.message }, 500); }
    }

    if (url === "/uniswap/robinhood/positions" && method === "GET") {
      try {
        const addresses = await getUniswapAddresses();
        if (!addresses.length) return json({ error: "No wallets configured" }, 400);
        if (!process.env.ALCHEMY_API_KEY) return json({ error: "An Alchemy API key is needed to read Robinhood Chain (Settings)" }, 400);
        const { fetchV3Positions, fetchV4Positions } = await import("./evm/uniswap.mjs");
        const all = await Promise.all(addresses.map(async ({ address }) => {
          const [v3, v4] = await Promise.all([fetchV3Positions(4663, address).catch(() => []), fetchV4Positions(4663, address).catch(() => [])]);
          return [...v3.map(x => ({ ...x, version: "v3" })), ...v4.map(x => ({ ...x, version: "v4" }))].map(x => ({ ...x, walletAddress: address }));
        }));
        return json({ positions: all.flat() });
      } catch (e) { return json({ error: e.message }, 500); }
    }

    if (url === "/uniswap/v4/positions" && method === "GET") {
      try {
        const addresses = await getUniswapAddresses();
        if (!addresses.length) return json({ error: "No wallets configured" }, 400);
        const all = await Promise.all(addresses.map(({ address }) => getV4Positions(address).then(r => r.positions.map(p => ({ ...p, walletAddress: address })))));
        return json({ positions: all.flat() });
      } catch (e) { return json({ error: e.message }, 500); }
    }

    if (url.startsWith("/uniswap/pnl") && method === "GET") {
      try {
        const qp = Object.fromEntries(new URL("http://x" + url).searchParams.entries());
        // walletAddress passed by client per-position; fall back to active key
        const walletAddr = qp.walletAddress || (PRIVATE_KEY ? (await import("viem/accounts")).privateKeyToAccount(PRIVATE_KEY).address : null);
        if (!walletAddr) return json({ error: "No wallet" }, 400);
        qp.token0Raw = qp.token0; qp.token1Raw = qp.token1; qp.walletRaw = walletAddr;
        return json(await getPnl(qp));
      } catch (e) { return json({ error: e.message }, 500); }
    }

    if (url === "/uniswap/collect" && method === "POST") {
      try {
        const { tokenId, token0, token1, walletAddress, swap } = JSON.parse(await readBody());
        if (!tokenId) return json({ error: "tokenId required" }, 400);
        // Find the key for the wallet that owns this position
        const { privateKeyToAccount } = await import("viem/accounts");
        const wallets = listWallets().filter(w => w.show_on_uniswap);
        let useKey = PRIVATE_KEY;
        if (walletAddress && wallets.length) {
          const match = wallets.find(w => { try { return privateKeyToAccount(w.key).address.toLowerCase() === walletAddress.toLowerCase(); } catch { return false; } });
          if (match) useKey = match.key;
          // The position's owner is not a wallet the app holds a key for. Falling back to the
          // trading key here would sign as the wrong wallet.
          else return json({ error: "This position belongs to a wallet the app holds no key for (a vault or a watched address). It cannot be collected from here yet." }, 400);
        }
        if (!useKey) return json({ error: "No wallet key found" }, 400);
        const { address } = privateKeyToAccount(useKey);
        const result = await collectAndSwap(tokenId, address, useKey, token0, token1, { swap: swap === true });   // swapping WETH to USDC is the owner's choice, off unless asked
        // Record in trade history
        insertTrade({
          strategy_id: 'uniswap',
          action: 'COLLECT FEES',
          asset: result.pool,
          // Dollar value of everything collected, swapped or not. NULL when nothing could be priced:
          // an unknown amount must not show as $0.00.
          size: result.valueUsd ?? 0,
          price: 1,
          leverage: 1,
          pnl: result.valueUsd,
          result: {
            tokenId,
            collectHash: result.collectHash,
            swapHash: result.swapHash,
            collected0: result.collected0,
            collected1: result.collected1,
            sym0: result.sym0,
            sym1: result.sym1,
            wethSwapped: result.wethSwapped,
            usdcFromSwap: result.usdcFromSwap,
            valueUsd: result.valueUsd,
            unpriced: result.unpriced,
            swapNote: result.swapNote,
            failedSwapHash: result.failedSwapHash,
            directUsdc: result.directUsdc,
            usdcTotal: result.usdcTotal,
          },
        });
        return json(result);
      } catch (e) { return json({ error: e.message }, 500); }
    }

    redirect("/portfolio");
  } catch (err) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end(err.message);
  }
});

// The dashboard has no login, and its routes can trade and move funds, so it
// listens on this machine only — never on the network.
const HOST = "127.0.0.1";
let ACCESS_TOKEN = process.env.DASHBOARD_TOKEN || newAccessToken();

let _scheduler = null;
/** The desktop app hands over its scheduler so status/start routes use it. */
export function attachScheduler(scheduler) { _scheduler = scheduler; }

/**
 * Reads every venue the way the Portfolio page does, which saves the hourly
 * point for the value chart. Called by the app on a timer so the history does
 * not depend on the page being opened.
 */
export async function recordPortfolioValue() { await portfolioPage(); }

// `token`: the secret a request must carry (dashboard-access.mjs). The desktop
// app makes one and gives it to its own window. Run on its own, the dashboard
// makes one and prints a link that carries it.
export function startServer({ port = PORT, token = null } = {}) {
  ACCESS_TOKEN = token ?? ACCESS_TOKEN;
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, HOST, () => {
      console.log(`\nAgentSignal Trader Dashboard`);
      // The link with the token is printed only when no app handed one in.
      console.log(token ? `   http://127.0.0.1:${port} (opened by the app)\n` : `   http://127.0.0.1:${port}/?t=${ACCESS_TOKEN}\n   Open it with that link: the dashboard does not answer without it.\n`);
      resolveListen({ port, host: HOST, token: ACCESS_TOKEN });
    });
  });
}

// Run directly (`node dashboard.mjs`, PM2) → start listening. When imported by
// the desktop app, the app calls startServer() itself.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch(err => { console.error(`[dashboard] ${err.message}`); process.exit(1); });
}
