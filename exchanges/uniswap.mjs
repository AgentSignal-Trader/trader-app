/**
 * exchanges/uniswap.mjs — Uniswap as a strategy's venue: LONG buys the token with the
 * chain's dollar token, FLAT sells it back. Same five methods as the other venues.
 *
 * Owner's decisions, 2026-12-02:
 *   - A strategy may swap unattended, but only from a wallet whose role is Automated. That is a wallet whose key
 *     the app holds, or (2026-12-03) a Fast Vault the owner allowed to sign unattended (vaults.mjs `storePassword`).
 *     Liquidity actions (lp/actions.mjs) stay "owner's click only".
 *   - The position is what THIS strategy bought and still holds (db `swap_holdings`),
 *     never the wallet's whole balance. FLAT sells only that.
 *   - Base first. lp/swap.mjs `SWAP_CHAINS` is the list.
 *
 * What is different from an exchange:
 *   - Spot only: SHORT closes the holding and opens nothing. Leverage must be 1x.
 *   - No resting stop order. A stop-loss is only looked at when the strategy runs.
 *   - The signal is worked out from another venue's price. A swap is refused when the
 *     pool's price is more than 3% from the market price (lp/swap.mjs). That price must be
 *     under fifteen minutes old: a buy without one is refused, a sale goes ahead without the check.
 *   - A swap that was sent and not yet seen on chain is remembered. Nothing else is
 *     traded for the strategy until it is settled, so it can never be sent twice.
 *   - A wallet may carry a daily limit on what strategies buy through it (Settings → Wallets).
 *     There is none unless the owner sets one. A sale is never limited or blocked by a guard.
 */

import { formatUnits, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { lpChain, lpClient } from "../lp/chains.mjs";
import { ERC20_ABI } from "../lp/positions.mjs";
import { usdToken } from "../lp/tousd.mjs";
import * as swap from "../lp/swap.mjs";

/** Tokens a strategy's symbol stands for when it names no contract. Each was read back from its chain (symbol, decimals). */
export const KNOWN_TOKENS = {
  base: {
    ETH: { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 },
    BTC: { address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", symbol: "cbBTC", decimals: 8 },
    VVV: { address: "0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf", symbol: "VVV", decimals: 18 },
  },
};
/**
 * What strategies hold on chain, for showing: each ledger holding with its token, amount, average price paid and price now.
 * The amount is the ledger's, or the wallet's balance when that is less (the owner moved some away). Reads the chain; signs nothing.
 * A holding whose price or balance cannot be read is still listed, with `price: null`, never as zero.
 */
export async function uniswapHoldings(deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const out = [];
  for (const h of db.listSwapHoldings()) {
    try {
      const chain = lpChain(h.chain), client = deps.client ?? lpClient(h.chain), usd = usdToken(h.chain);
      const known = Object.values(KNOWN_TOKENS[chain.key] ?? {}).find(t => t.address.toLowerCase() === h.token);
      const token = known ? { ...known, address: getAddress(known.address) } : await tokenFor({ chain: h.chain, symbol: "TOKEN", token_address: h.token }, deps);
      let raw = BigInt(h.amount_raw), moved = false;
      try {
        const inWallet = await client.readContract({ address: token.address, abi: ERC20_ABI, functionName: "balanceOf", args: [getAddress(h.wallet)] });
        if (inWallet < raw) { raw = inWallet; moved = true; }
      } catch { /* the ledger's amount is shown */ }
      if (raw === 0n) continue;
      const amount = Number(formatUnits(raw, token.decimals)), ledger = Number(formatUnits(BigInt(h.amount_raw), token.decimals));
      const entry = ledger > 0 ? Number(formatUnits(BigInt(h.cost_usd_raw), usd.decimals)) / ledger : 0;
      let price = null;
      try { price = await (deps.poolPriceUsd ?? swap.poolPriceUsd)(h.chain, token, deps); } catch { /* shown as unknown */ }
      out.push({ strategy_id: h.strategy_id, strategy_name: h.strategy_name ?? null, chain: chain.name, symbol: token.symbol, wallet: h.wallet, amount, entry, price,
        value: price != null ? amount * price : null, pnl: price != null && entry > 0 ? (price - entry) * amount : null, moved, pending: !!h.pending });
    } catch (e) { console.warn(`[uniswap] A holding of ${h.strategy_name ?? h.strategy_id} could not be read: ${e.message}`); }
  }
  return out;
}

/** Below this a swap is not worth its network fee. */
export const MIN_TRADE_USD = 1;
/** A swap nobody has heard of after this long was dropped, not delayed. */
const DROPPED_AFTER_MS = 30 * 60_000;

const sqlNow = ms => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const startOfUtcDay = ms => sqlNow(ms).slice(0, 10) + " 00:00:00";
const toRaw = (n, decimals) => BigInt(Math.floor(Number(n) * 10 ** Math.min(decimals, 8))) * 10n ** BigInt(Math.max(0, decimals - 8));
const filled = (tokens, price, extra) => ({ response: { data: { statuses: [{ filled: { totalSz: String(tokens), avgPx: String(price) } }] } }, venue: "uniswap", ...extra });

/** The token a strategy trades: its own contract when it names one, else the known token for its symbol. */
export async function tokenFor(strategy, deps = {}) {
  const chainKey = strategy.chain ?? "base", chain = swap.swapChain(chainKey);
  const asset = String(strategy.symbol ?? "").replace(/[-/]USD$/, "").toUpperCase();
  if (!strategy.token_address) {
    const known = KNOWN_TOKENS[chain.key]?.[asset];
    if (!known) throw new Error(`${asset} has no known token on ${chain.name}. Give the strategy the token's contract address.`);
    return { ...known, address: getAddress(known.address) };
  }
  const address = getAddress(strategy.token_address), client = deps.client ?? lpClient(chainKey);
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address, abi: ERC20_ABI, functionName: "symbol" }).catch(() => asset),
    client.readContract({ address, abi: ERC20_ABI, functionName: "decimals" }),
  ]);
  return { address, symbol, decimals: Number(decimals) };
}

/**
 * The venue for a strategy, or an error that says what is missing. Called by getExchange.
 * The wallet is the strategy's own (`wallet_id`) or the trading wallet; either must be Automated.
 */
export async function uniswapExchangeFor(strategy, deps = {}) {
  const db = deps.db ?? await import("../db.mjs");
  const chainKey = strategy.chain ?? "base";
  swap.swapChain(chainKey);
  if ((strategy.leverage ?? 1) > 1) throw new Error(`${strategy.name} is set to ${strategy.leverage}x. A Uniswap strategy buys the token itself, so there is no leverage: set it to 1x.`);
  const w = strategy.wallet_id ? db.getWallet(strategy.wallet_id) : db.getTradingWallet();
  if (!w) throw new Error(strategy.wallet_id ? "The wallet chosen for this strategy is no longer in the app." : "No trading wallet is set. Pick one in Settings → Wallets.");
  const { walletBook } = deps.walletBook ? deps : await import("../wallet-book.mjs");
  const entry = walletBook().find(e => e.id === w.id);
  let sender = null;
  if (w.vault) {
    // A vault share. Only a Fast Vault whose password the owner stored for this can sign with nobody at the screen.
    if (entry?.kind !== "fast_vault") throw new Error(`${w.name} is a Secure Vault: every signature needs its other device, so a strategy cannot swap with it unattended.`);
    if (!entry.unattended) throw new Error(`${w.name} is a Fast Vault that may not sign unattended yet. Allow it on the vault's row in Settings → Wallets, or choose another wallet.`);
    if (!lpChain(chainKey).vault) throw new Error(`Vultisig cannot sign on ${lpChain(chainKey).name}, so ${w.name} cannot swap there.`);
    sender = (deps.vaultSender ?? vaultSender)(w.id, entry.address);
  } else if (!w.key) throw new Error(`${w.name} cannot sign on its own (a watched address), so a strategy cannot swap with it unattended.`);
  if (w.hl_account) throw new Error(`${w.name} is a Hyperliquid trading-only key. It holds nothing on chain, so it cannot swap. Choose a wallet with funds on ${lpChain(chainKey).name} for this strategy.`);
  if (entry?.role !== "automated") throw new Error(`${w.name} is not set to Automated, so a strategy may not swap with it unattended. Change its role in Settings → Wallets, or choose another wallet.`);
  const token = await tokenFor(strategy, deps);
  return new UniswapExchange({ strategyId: strategy.id, chain: chainKey, token, key: w.key, sender, db, deps, dailyLimitUsd: w.daily_buy_limit_usd ?? null, walletName: w.name });
}

/**
 * How a Fast Vault sends a transaction for a strategy: Vultisig's server co-signs with the stored password and the app
 * sends it (lp/send.mjs `vaultRun`, the path the owner's first vault swap on Base took on 2026-12-01).
 * A transaction that was signed and not seen in time has no hash yet: `confirmed: false, hash: null`.
 */
export function vaultSender(vaultId, address) {
  return {
    owner: getAddress(address), vaultId,
    async send(chainKey, tx, deps = {}) {
      const { signUnattended } = await import("../vaults.mjs");
      const { vaultRun } = await import("../lp/send.mjs");
      const r = await signUnattended(vaultId, vaultRun(chainKey, tx, deps));
      if (r.seen) return { hash: r.hash, receipt: r.receipt, confirmed: !!r.receipt };
      if (r.failed) throw new Error(r.note);
      console.warn(`[uniswap] ${r.note}`);
      return { hash: null, receipt: null, confirmed: false };
    },
  };
}

export class UniswapExchange {
  /** `dailyLimitUsd`: the most strategies may buy through this wallet in a UTC day, set by the owner. Null = no limit. */
  constructor({ strategyId, chain = "base", token, key = null, sender = null, db, deps = {}, dailyLimitUsd = null, walletName = "this wallet" }) {
    this.strategyId = strategyId;
    this.dailyLimitUsd = dailyLimitUsd > 0 ? Number(dailyLimitUsd) : null;
    this.walletName = walletName;
    this.chain = swap.swapChain(chain).key;
    this.token = token;
    this.usd = usdToken(this.chain);
    this.key = key;
    this.sender = sender;                      // a Fast Vault signing unattended, in place of a key
    this.owner = getAddress(sender ? sender.owner : privateKeyToAccount(key).address);
    this.db = db;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this._mid = null;
  }

  get name() { return `Uniswap (${lpChain(this.chain).name})`; }
  /** The engine reads this: a SHORT signal closes the holding and opens nothing. */
  get spotOnly() { return true; }
  get _ref() { return { chain: this.chain, token: this.token.address, wallet: this.owner }; }
  get _client() { return this.deps.client ?? lpClient(this.chain); }

  /** Dollars per token from the token's pools, fees left out. */
  async getMidPrice() {
    this._mid = await (this.deps.poolPriceUsd ?? swap.poolPriceUsd)(this.chain, this.token, this.deps);
    return this._mid;
  }

  /**
   * The market price to judge the pool against, for a buy or a sale.
   * A buy is optional, so it needs one that is fresh: without it nothing is bought.
   * A sale is never blocked: with no fresh price it goes on the pool's own price and the limit.
   */
  async _marketUsd(side) {
    const m = await swap.marketPrice(this.chain, this.token, this.deps);
    if (m?.fresh) return m.price;
    const why = m ? `the market price for ${this.token.symbol} is ${Math.round(m.ageS / 60)} minutes old` : `there is no market price for ${this.token.symbol}`;
    if (side === "buy") throw new Error(`Nothing was bought: ${why}, so the pool's price cannot be checked against it.`);
    console.warn(`[uniswap] Selling without the market check: ${why}. The pool's own price and the limit decide.`);
    return null;
  }

  /** Write a swap that is on chain into the ledger. → the fill in tokens and dollars per token. */
  _record(side, hash, spent, received) {
    const tokenRaw = side === "buy" ? received : spent, usdRaw = side === "buy" ? spent : received;
    this.db.applySwapFill({ strategy_id: this.strategyId, ...this._ref, side, token_raw: tokenRaw.toString(), usd_raw: usdRaw.toString(), hash });
    const tokens = Number(formatUnits(tokenRaw, this.token.decimals)), dollars = Number(formatUnits(usdRaw, this.usd.decimals));
    return { tokens, dollars, price: tokens > 0 ? dollars / tokens : 0 };
  }

  /**
   * A swap sent on an earlier run that had no receipt then. Mined: it goes into the ledger and
   * the trade history. Failed or dropped: forgotten. Still unknown: throws, so nothing else trades.
   */
  async _settlePending() {
    const h = this.db.getSwapHolding(this.strategyId);
    if (!h?.pending) return;
    const p = JSON.parse(h.pending);
    const [tokenIn, tokenOut] = p.side === "buy" ? [this.usd, this.token] : [this.token, this.usd];
    const done = await (this.deps.settleSwap ?? swap.settleSwap)(this.chain, { hash: p.hash, owner: this.owner, tokenIn, tokenOut, find: p.find ?? null }, this.deps);
    const named = p.hash ?? "signed by the vault";
    if (!done) {
      // A vault's transaction has no hash until it is seen; nobody else holds the signed copy, so half an hour unseen is dropped.
      const known = p.hash ? await this._client.getTransaction({ hash: p.hash }).catch(() => null) : null;
      if (!known && this.now() - p.sent_at > DROPPED_AFTER_MS) {
        console.warn(`[uniswap] The swap (${named}) was never mined and the chain no longer knows it. Forgotten; nothing changed.`);
        this.db.setSwapPending(this.strategyId, this._ref, null);
        return;
      }
      throw new Error(`A swap sent earlier (${named}) has not been seen on ${lpChain(this.chain).name} yet. Nothing else is traded for this strategy until it is.`);
    }
    if (done.failed) { this.db.setSwapPending(this.strategyId, this._ref, null); console.warn(`[uniswap] The swap (${named}) failed on chain. Nothing changed but the network fee.`); return; }
    const hash = done.hash ?? p.hash;
    const before = this.db.getSwapHolding(this.strategyId);
    const f = this._record(p.side, hash, done.spent, done.received);
    this.db.setSwapPending(this.strategyId, this._ref, null);
    const cost = before && BigInt(before.amount_raw) > 0n ? Number(formatUnits(BigInt(before.cost_usd_raw), this.usd.decimals)) / Number(formatUnits(BigInt(before.amount_raw), this.token.decimals)) : 0;
    const action = p.side === "buy" ? `ENTERED LONG ${f.tokens} ${this.token.symbol} @ ~$${f.price.toLocaleString()} (1x, seen late)` : `CLOSED ${f.tokens} ${this.token.symbol} @ ~$${f.price.toLocaleString()} (seen late)`;
    this.db.insertTrade({ strategy_id: this.strategyId, action, asset: p.asset ?? this.token.symbol, size: f.tokens, price: f.price, leverage: 1,
      pnl: p.side === "sell" && cost > 0 ? Math.round((f.price - cost) * f.tokens * 100) / 100 : null, result: filled(f.tokens, f.price, { chain: this.chain, hash, side: p.side }) });
  }

  /** What the strategy holds, in the token's smallest unit: its ledger amount, or the wallet's balance when that is less. */
  async _heldRaw() {
    const h = this.db.getSwapHolding(this.strategyId);
    const mine = h && h.chain === this.chain && h.token === this.token.address.toLowerCase() && h.wallet === this.owner.toLowerCase();
    // The strategy was pointed at another token or wallet since it last bought. What it bought before is still in that wallet,
    // and is no longer counted or sold by this strategy: say so, once per run, rather than let it be forgotten quietly.
    if (h && !mine && BigInt(h.amount_raw) > 0n && !this._warnedOther) {
      this._warnedOther = true;
      console.warn(`[uniswap] This strategy still has ${h.amount_raw} units of token ${h.token} in ${h.wallet} from before it was changed. They are not counted or sold by it any more: sell them by hand if you do not want them.`);
    }
    const ledger = mine ? BigInt(h.amount_raw) : 0n;
    if (ledger === 0n) return { amount: 0n, cost: 0n };
    const inWallet = await this._client.readContract({ address: this.token.address, abi: ERC20_ABI, functionName: "balanceOf", args: [this.owner] });
    if (inWallet < ledger) console.warn(`[uniswap] The strategy bought ${formatUnits(ledger, this.token.decimals)} ${this.token.symbol} and the wallet now holds ${formatUnits(inWallet, this.token.decimals)}. Only what is there can be sold.`);
    const amount = inWallet < ledger ? inWallet : ledger;
    return { amount, cost: BigInt(h.cost_usd_raw) * amount / ledger };
  }

  async getPosition() {
    await this._settlePending();
    const { amount, cost } = await this._heldRaw();
    if (amount === 0n) return null;
    const tokens = formatUnits(amount, this.token.decimals);
    const entry = Number(formatUnits(cost, this.usd.decimals)) / Number(tokens);
    return { szi: tokens, entryPx: String(entry), coin: this.token.symbol };
  }

  async setLeverage(_asset, leverage) {
    if (leverage > 1) throw new Error("A Uniswap strategy has no leverage. Set it to 1x.");
  }

  async _swap(side, amountIn, asset) {
    const marketUsd = await this._marketUsd(side);
    const r = await (this.deps.runSwap ?? swap.runSwap)(this.chain, { token: this.token, side, amountIn, marketUsd, key: this.key, sender: this.sender }, this.deps);
    if (!r.confirmed) {
      this.db.setSwapPending(this.strategyId, this._ref, { hash: r.hash ?? null, find: r.find ?? null, side, asset, sent_at: this.now() });
      throw new Error(`The swap was sent (${r.hash ?? "signed by the vault"}) and has not been seen on ${lpChain(this.chain).name} yet. It is looked for again on the next run; nothing is sent twice.`);
    }
    const f = this._record(side, r.hash, r.spent, r.received);
    console.log(`[uniswap] ${side === "buy" ? "Bought" : "Sold"} ${f.tokens} ${this.token.symbol} for $${f.dollars.toFixed(2)} (${r.quote?.words ?? "Uniswap V3"}) ${r.hash}`);
    return filled(f.tokens, f.price, { chain: this.chain, hash: r.hash, side, usd: f.dollars });
  }

  /** `size` is in tokens, as the engine works it out from the mid price; the swap spends that many dollars. */
  async placeMarketOrder(asset, side, size) {
    if (side !== "buy") throw new Error("A Uniswap strategy cannot open a short.");
    await this._settlePending();
    const mid = this._mid ?? await this.getMidPrice();
    let usd = Number(size) * mid;
    // To the cent: the engine hands over tokens, and $1.00 turned into tokens and back is $0.9999999, which is not under a dollar.
    usd = Math.round(usd * 100) / 100;
    if (!(usd >= MIN_TRADE_USD)) throw new Error(`A $${usd.toFixed(2)} buy is under the $${MIN_TRADE_USD} minimum for a swap.`);
    if (this.dailyLimitUsd != null) {
      const spent = Number(formatUnits(this.db.swapBoughtSince(this.owner, startOfUtcDay(this.now())), this.usd.decimals));
      if (spent + usd > this.dailyLimitUsd) throw new Error(`Strategies have bought $${spent.toFixed(2)} through ${this.walletName} today. A further $${usd.toFixed(2)} would pass the daily limit of $${this.dailyLimitUsd} you set for it (Settings → Wallets). Nothing was bought.`);
    }
    return this._swap("buy", toRaw(usd, this.usd.decimals), asset);
  }

  /** Buy this many dollars of the token. Used by an Accumulate plan, which thinks in dollars. Same limits as placeMarketOrder. */
  async buyUsd(asset, usd) {
    await this.getMidPrice();
    return this.placeMarketOrder(asset, "buy", Number(usd) / this._mid);
  }

  /** Sell about this many dollars of what the strategy holds: all of it when it holds less. Never capped. → the fill, or null when nothing is held. */
  async sellUsd(asset, usd) {
    await this._settlePending();
    const { amount } = await this._heldRaw();
    if (amount === 0n) return null;
    const mid = await this.getMidPrice();
    const want = toRaw(Number(usd) / mid, this.token.decimals);
    if (want <= 0n) throw new Error(`A $${Number(usd).toFixed(2)} sale is too small to swap.`);
    return this._swap("sell", want > amount ? amount : want, asset);
  }

  /**
   * Sell a share of what the strategy holds (0.25 = a quarter; 1 or more = all of it, to the last unit).
   * An Accumulate plan sells this way: by share, never by a dollar amount. Never capped. → the fill, or null when nothing is held.
   */
  async sellShare(asset, share) {
    await this._settlePending();
    const { amount } = await this._heldRaw();
    if (amount === 0n) return null;
    if (!(share > 0)) throw new Error("A sale needs a share above zero.");
    const want = share >= 1 ? amount : amount * BigInt(Math.round(share * 1_000_000)) / 1_000_000n;
    if (want <= 0n) throw new Error("That share of what is held is too small to swap.");
    return this._swap("sell", want, asset);
  }

  /** Sell what the strategy holds. Never capped. */
  async closePosition(asset) {
    await this._settlePending();
    const { amount } = await this._heldRaw();
    if (amount === 0n) { console.log(`[uniswap] Nothing of ${this.token.symbol} is held for this strategy.`); return null; }
    return this._swap("sell", amount, asset);
  }
}
