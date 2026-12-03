#!/usr/bin/env node
/**
 * scripts/uniswap-swap.mjs — one swap by hand, to see the path work before a strategy uses it.
 *
 *   node scripts/uniswap-swap.mjs buy ETH 2            what $2 of USDC would buy. Signs nothing.
 *   node scripts/uniswap-swap.mjs buy ETH 2 --send     buy it.
 *   node scripts/uniswap-swap.mjs sell ETH 0.001 --send
 *   node scripts/uniswap-swap.mjs buy 0xTokenAddress 2 [--wallet <wallet id>] [--slippage 0.5] [--no-market-check]
 *
 * A buy's amount is dollars; a sale's amount is tokens. The wallet is the trading wallet
 * unless --wallet names another one the app holds a key for. Without --send nothing is
 * signed. This is the owner's own action, so the wallet need not be Automated, and the
 * swap is not written into any strategy's holdings.
 *
 * Set TRADER_HOME first when the app keeps its files somewhere other than this folder.
 */
import { parseUnits, formatUnits } from "viem";
import { loadEnv } from "../paths.mjs";
loadEnv();

const args = process.argv.slice(2), flag = n => args.includes(n), opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const [side, what, amount] = args.filter((a, i) => !a.startsWith("--") && !["--wallet", "--slippage", "--chain"].includes(args[i - 1]));
const fail = m => { console.error(m); process.exit(1); };
if (!["buy", "sell"].includes(side) || !what || !(Number(amount) > 0)) fail("Usage: node scripts/uniswap-swap.mjs buy|sell <ETH|BTC|0xToken> <amount> [--send] [--wallet id] [--slippage pct] [--chain base]");

const db = await import("../db.mjs");
const swap = await import("../lp/swap.mjs");
const { tokenFor } = await import("../exchanges/uniswap.mjs");
const { usdToken } = await import("../lp/tousd.mjs");
const { txLink } = await import("../lp/chains.mjs");

const chain = opt("--chain") ?? "base";
const w = opt("--wallet") ? db.getWallet(opt("--wallet")) : db.getTradingWallet();
if (!w?.key) fail(opt("--wallet") ? "That wallet is not in the app, or the app holds no key for it." : "No trading wallet is set. Name one with --wallet <id>.");
if (w.hl_account) fail(`${w.name} is a Hyperliquid trading-only key and holds nothing on chain. Name another wallet with --wallet <id>.`);

try {
  const token = await tokenFor(/^0x[0-9a-fA-F]{40}$/.test(what) ? { chain, symbol: "TOKEN", token_address: what } : { chain, symbol: what });
  const usd = usdToken(chain);
  const amountIn = side === "buy" ? parseUnits(String(amount), usd.decimals) : parseUnits(String(amount), token.decimals);
  // The market price judges the pool only when it is fresh. --no-market-check goes ahead without it (by hand only).
  const market = await swap.marketPrice(chain, token);
  const marketUsd = market?.fresh ? market.price : null;
  const slippageBps = opt("--slippage") ? Math.round(Number(opt("--slippage")) * 100) : undefined;
  const send = flag("--send");
  if (send && !marketUsd && !flag("--no-market-check")) fail(`Not swapped: ${market ? `the market price is ${Math.round(market.ageS / 60)} minutes old` : "there is no market price"}, so the pool cannot be checked against it. Try again in a minute, or add --no-market-check to go on the pool's price and the limit alone.`);
  const r = await swap.runSwap(chain, { token, side, amountIn, slippageBps, marketUsd, key: w.key }, { preview: !send });
  const q = r.quote, show = (raw, t) => `${formatUnits(raw, t.decimals)} ${t.symbol}`;
  console.log(`Wallet   ${w.name}`);
  console.log(`Route    ${q.words}`);
  console.log(`Pay      ${show(q.amountIn, q.tokenIn)}`);
  console.log(`Expect   ${show(q.expectedOut, q.tokenOut)}   (at least ${show(q.minOut, q.tokenOut)}, limit ${q.slippageBps / 100}%)`);
  console.log(`Price    $${q.price.toFixed(4)} per ${token.symbol}${market ? `   market $${market.price.toFixed(4)}, ${market.ageS}s old${market.fresh ? "" : " (too old to judge the pool by)"}` : "   (no market price to compare with)"}`);
  if (r.preview) { console.log("\nNothing was signed. Add --send to do it."); process.exit(0); }
  if (!r.confirmed) { console.log(`\nSent, not seen on chain yet: ${txLink(chain, r.hash)}\nDo not send it again; look at the link first.`); process.exit(0); }
  console.log(`\nDone     paid ${show(r.spent, q.tokenIn)}, received ${show(r.received, q.tokenOut)}`);
  console.log(`         ${txLink(chain, r.hash)}`);
} catch (e) { fail(`Not swapped: ${e.message}`); }
