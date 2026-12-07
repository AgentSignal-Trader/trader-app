/**
 * wallet-book.mjs — one list of every wallet, what kind each is, and what the
 * app may do with it.
 *
 * Two separate things about each entry:
 *
 *   kind — how it signs. Fixed by what the wallet is.
 *     eoa         a private key the app holds (in the Keychain)
 *     hl_agent    a Hyperliquid trading-only key: trades, cannot withdraw
 *     fast_vault  the Vultisig vault: VultiServer co-signs with the password
 *     scw         a smart contract wallet, controlled by another address
 *     address     an EVM address only: nothing here can sign for it
 *     cosmos_key  a Cosmos key the app holds (exported from Keplr), in the Keychain.
 *                 Signs on Cosmos chains only; always manual
 *     cosmos      a Cosmos account address only (cosmos1…, osmo1…): the same
 *                 account on every chain that shares its key
 *     exchange    an exchange account, through its API key
 *
 *   role — what the app may do with it. The owner's choice, within limits.
 *     watch       shown in the Portfolio; no key in the app
 *     manual      the app prepares a transaction and the owner approves it
 *     automated   strategies may use it unattended
 *
 * Rules kept here, not in the pages:
 *   - An entry with no key is always `watch`.
 *   - A wallet with a key is `manual` unless the owner says `automated`.
 *   - Only an `automated` wallet can be chosen as the trading wallet.
 *   - The trading wallet cannot be turned back to `manual` while it is trading.
 *
 * W1 of the wallet plan: the list, the roles and watch-only addresses. Asking
 * for a signature per transaction (vaults) is W2. EVM and Cosmos addresses.
 */

import { privateKeyToAccount } from "viem/accounts";
import { isCosmosAddress, parseCosmosAddresses } from "./cosmos/address.mjs";
import { isThorAddress, parseThorAddresses } from "./thorchain/address.mjs";
import { isBitcoinAddress, BTC_CHAIN_ID } from "./bitcoin/address.mjs";
import { isSolanaAddress, parseSolanaAddresses, SOL_CHAIN_ID } from "./solana/address.mjs";
import { hasSecret, cosmosSecret, bitcoinSecret, solanaSecret, vaultSecret } from "./secrets.mjs";
import { shareInfo } from "./vaults.mjs";
import {
  listWallets, listWalletBookRows, insertWatchWallet, setWalletMeta, setWalletOrder, deleteWallet,
  getTradingWallet, setTradingWallet,
 setWalletDailyBuyLimit } from "./db.mjs";

export const KIND_LABEL = {
  eoa: "Wallet key", hl_agent: "Hyperliquid trading-only key", fast_vault: "Vultisig Fast Vault", secure_vault: "Vultisig Secure Vault",
  scw: "Smart contract wallet", address: "Address only", cosmos: "Cosmos address", cosmos_key: "Cosmos key (Keplr)", thorchain: "THORChain address", bitcoin: "Bitcoin address", bitcoin_key: "Bitcoin key (Keplr)", solana: "Solana address", solana_key: "Solana key", exchange: "Exchange account",
};
export const ROLE_LABEL = { watch: "Watch", manual: "Manual", automated: "Automated" };

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const isEvmAddress = a => typeof a === "string" && EVM_ADDRESS.test(a);
const lower = a => String(a ?? "").toLowerCase();
// 0x1234…abcd, and cosmos1abc…wxyz (the prefix alone would say nothing)
export const shortAddress = a => (!a ? "—" : a.startsWith("0x") ? a.slice(0, 6) + "…" + a.slice(-4) : a.slice(0, a.indexOf("1") + 4) + "…" + a.slice(-4));
export { isCosmosAddress };

/**
 * Every address in a pasted blob, de-duplicated, in order: 0x addresses in
 * lowercase, then Cosmos addresses in their cosmos1 form where the account has one, then thor1.
 */
export function parseAddresses(text) {
  const seen = new Set(), out = [];
  for (const raw of String(text ?? "").match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? []) {
    const a = raw.toLowerCase();
    if (!seen.has(a)) { seen.add(a); out.push(a); }
  }
  const bitcoin = [...new Set((String(text ?? "").toLowerCase().match(/\bbc1[02-9ac-hj-np-z]{11,71}\b/g) ?? []).filter(isBitcoinAddress))];
  const others = [...out, ...parseCosmosAddresses(text), ...parseThorAddresses(text), ...bitcoin];
  // Base58 is a loose shape: a thor1 or cosmos1 address can pass for one, so those are taken first
  const taken = new Set(others.map(a => a.toLowerCase()));
  return [...others, ...parseSolanaAddresses(text).filter(a => !taken.has(a.toLowerCase()) && !isBitcoinAddress(a) && !isCosmosAddress(a) && !isThorAddress(a))];
}

/** The roles an entry may take. */
export function rolesFor(entry) {
  if (!entry.can_sign) return ["watch"];
  // A vault signs only with its other party. For a Fast Vault that party is a server that answers to the password,
  // so once the owner has stored the password for unattended signing (vaults.mjs) it may be Automated.
  if (entry.is_vault) return entry.kind === "fast_vault" && entry.unattended ? ["manual", "automated"] : ["manual"];
  if (entry.kind === "cosmos_key" || entry.kind === "bitcoin_key" || entry.kind === "solana_key") return ["manual"];          // nothing automated runs on Cosmos, Bitcoin or Solana
  if (entry.kind === "hl_agent" || entry.kind === "exchange") return ["automated"];
  return ["manual", "automated"];
}

/**
 * The whole list. Wallets the app holds a key for get their address, kind and
 * role filled in and saved the first time (the address comes from the key, so
 * later listings need no key).
 */
export function walletBook({ env = process.env } = {}) {
  const keyed = new Map(listWallets().map(w => [w.id, w]));
  const entries = [];
  for (const r of listWalletBookRows()) {
    const w = keyed.get(r.id);
    let { kind, role, address } = r;
    const fix = {};
    if (r.is_vault) {
      // A vault share (vaults.mjs): it can sign, but only with its other party. Manual, unless it is a Fast Vault
      // whose password the owner stored for unattended signing; without the password it falls back to Manual.
      if (kind !== "secure_vault" && kind !== "fast_vault") { kind = "secure_vault"; fix.kind = kind; }
      const mayAutomate = kind === "fast_vault" && hasSecret(vaultSecret(r.id));
      if (role !== "manual" && !(role === "automated" && mayAutomate)) { role = "manual"; fix.role = role; }
    } else if (r.is_cosmos_key) {
      if (kind !== "cosmos_key") { kind = "cosmos_key"; fix.kind = kind; }
      if (role !== "manual") { role = "manual"; fix.role = role; }
    } else if (r.is_bitcoin_key) {
      if (kind !== "bitcoin_key") { kind = "bitcoin_key"; fix.kind = kind; }
      if (role !== "manual") { role = "manual"; fix.role = role; }
    } else if (r.is_solana_key) {
      if (kind !== "solana_key") { kind = "solana_key"; fix.kind = kind; }
      if (role !== "manual") { role = "manual"; fix.role = role; }
    } else if (r.has_key) {
      if (!address && w?.key) { try { address = privateKeyToAccount(w.key).address.toLowerCase(); fix.address = address; } catch {} }
      const rightKind = r.hl_account ? "hl_agent" : "eoa";
      if (kind !== rightKind) { kind = rightKind; fix.kind = kind; }
      // Before roles existed, the wallet chosen for trading was the automated one.
      const allowed = kind === "hl_agent" ? ["automated"] : ["manual", "automated"];
      if (!allowed.includes(role)) { role = kind === "hl_agent" || r.use_for_trading ? "automated" : "manual"; fix.role = role; }
    } else {
      // (A watched Cosmos address was being relabelled "address" here until 2026-11-28.)
      const right = isThorAddress(address) ? "thorchain" : isCosmosAddress(address) ? "cosmos" : isBitcoinAddress(address) ? "bitcoin" : kind === "solana" && isSolanaAddress(address) ? "solana" : kind === "scw" ? "scw" : "address";
      if (kind !== right) { kind = right; fix.kind = kind; }
      if (role !== "watch") { role = "watch"; fix.role = role; }
    }
    if (Object.keys(fix).length) setWalletMeta(r.id, fix);
    const entry = {
      id: r.id, name: r.name, kind, role, address: address ?? null,
      controller: r.controller ?? null,
      cosmos_address: r.is_vault ? shareInfo(r.id)?.cosmos_address ?? null : null,
      thor_address: r.is_vault ? shareInfo(r.id)?.thor_address ?? null : null,
      btc_address: r.is_vault ? shareInfo(r.id)?.btc_address ?? null : null,
      sol_address: r.is_vault ? shareInfo(r.id)?.sol_address ?? null : null,
      trades_for: r.hl_account ?? null,                       // hl_agent: the account it trades for
      can_sign: !!r.has_key || !!r.is_vault || !!r.is_cosmos_key || !!r.is_bitcoin_key || !!r.is_solana_key,
      key_missing: r.is_cosmos_key ? !hasSecret(cosmosSecret(r.id)) : r.is_bitcoin_key ? !hasSecret(bitcoinSecret(r.id)) : r.is_solana_key ? !hasSecret(solanaSecret(r.id)) : !!w?.key_missing,
      is_vault: !!r.is_vault,
      unattended: !!r.is_vault && kind === "fast_vault" && hasSecret(vaultSecret(r.id)),   // a Fast Vault whose password is stored
      // What a signature takes: nothing (a key the app holds), the phone, or the vault password
      signs_with: r.is_vault ? (kind === "secure_vault" ? "phone" : "password") : r.has_key || r.is_cosmos_key || r.is_bitcoin_key || r.is_solana_key ? "key" : null,
      is_trading: !!r.use_for_trading && env.VAULT_ACTIVE !== "true",
      show_on_portfolio: !!r.show_on_portfolio, show_on_uniswap: !!r.show_on_uniswap,
      source: "wallets",
    };
    entry.roles = rolesFor(entry);
    entries.push(entry);
  }
  // Controller names, for "controlled by …"
  const byAddr = new Map(entries.filter(e => e.address).map(e => [e.address, e]));
  for (const e of entries) if (e.controller) e.controller_name = byAddr.get(e.controller)?.name ?? null;

  // The Vultisig vault and the exchange accounts are set up elsewhere in Settings; listed here so the list is whole.
  if (env.VAULT_ADDRESS) {
    const active = env.VAULT_ACTIVE === "true";
    entries.push({
      id: "vultisig", name: "Vultisig vault", kind: "fast_vault", role: active ? "automated" : "manual",
      address: lower(env.VAULT_ADDRESS), cosmos_address: env.VAULT_COSMOS_ADDRESS || null, thor_address: env.VAULT_THOR_ADDRESS || null, controller: null, trades_for: null, can_sign: true, key_missing: false,
      is_trading: active, show_on_portfolio: env.VAULT_SHOW_ON_PORTFOLIO === "true", show_on_uniswap: env.VAULT_SHOW_ON_UNISWAP === "true",
      roles: [active ? "automated" : "manual"], source: "vault", signs_with: "password",
    });
  }
  const exchanges = [
    ["Kraken", env.KRAKEN_API_KEY && env.KRAKEN_API_SECRET], ["Coinbase", env.COINBASE_API_KEY && env.COINBASE_API_SECRET], ["Crypto.com", env.CRYPTOCOM_API_KEY && env.CRYPTOCOM_API_SECRET],
    ["Alpaca", env.ALPACA_API_KEY && env.ALPACA_API_SECRET], ["Schwab", env.SCHWAB_API_KEY && env.SCHWAB_APP_SECRET],
  ];
  for (const [name, set] of exchanges) {
    if (!set) continue;
    entries.push({
      id: "exchange-" + name.toLowerCase(), name, kind: "exchange", role: "automated", address: null, controller: null,
      trades_for: null, can_sign: true, key_missing: false, is_trading: false, show_on_portfolio: true, show_on_uniswap: false,
      roles: ["automated"], source: "exchange",
    });
  }
  return entries;
}

const findEntry = (id, env) => {
  const e = walletBook({ env }).find(x => x.id === id);
  if (!e) throw new Error("Wallet not found");
  return e;
};

/** Change what the app may do with a wallet. */
export function setRole(id, role, { env = process.env } = {}) {
  const e = findEntry(id, env);
  if (e.source !== "wallets") throw new Error(`${e.name} is set up in its own section of Settings.`);
  if (!ROLE_LABEL[role]) throw new Error("Unknown role");
  if (!e.roles.includes(role)) {
    throw new Error(!e.can_sign
      ? "This address has no key in the app, so it can only be watched."
      : e.kind === "fast_vault" ? `${e.name} can be Automated once you allow unattended signing with it (Settings → Wallets, on the vault's row).`
      : `${KIND_LABEL[e.kind]} can only be ${e.roles.map(r => ROLE_LABEL[r]).join(" or ")}.`);
  }
  if (role === "manual" && e.is_trading) {
    throw new Error(`${e.name} is the trading wallet, which strategies use unattended. Choose another trading wallet first.`);
  }
  setWalletMeta(id, { role });
  return { id, role };
}

/**
 * The most strategies may buy through a wallet in a day, on chain. Empty (null) = no limit.
 * Only for a wallet that can be Automated: nothing buys unattended through any other.
 */
export function setDailyBuyLimit(id, usd, { env = process.env } = {}) {
  const e = findEntry(id, env);
  if (e.source !== "wallets" || !e.roles.includes("automated") || (e.kind !== "eoa" && e.kind !== "fast_vault")) throw new Error(`${e.name} is not a wallet strategies can buy with, so it has no daily limit.`);
  const n = usd == null || usd === "" ? null : Number(usd);
  if (n != null && !(n > 0 && Number.isFinite(n))) throw new Error("The daily limit is a dollar amount above zero, or empty for no limit.");
  setWalletDailyBuyLimit(id, n);
  return { id, daily_buy_limit_usd: n };
}

/** Make a wallet the one strategies trade with. Only an Automated wallet qualifies. */
export function chooseTradingWallet(id, { env = process.env } = {}) {
  const e = findEntry(id, env);
  if (e.source !== "wallets" || !e.can_sign) throw new Error("That entry has no key in the app, so it cannot trade.");
  if (e.is_vault) throw new Error(`${e.name} needs its other device for every signature, so strategies cannot trade with it unattended.`);
  if (e.role !== "automated") {
    throw new Error(`${e.name} is set to Manual: strategies may not use it unattended. Set it to Automated first if that is what you want.`);
  }
  setTradingWallet(id);
  return { id };
}

/**
 * Add addresses to watch. `links(address)` says whether an address is a smart
 * contract wallet and who controls it (evm/smart-wallets.mjs); a failed lookup
 * still adds the address, as a plain one.
 */
export async function addWatchAddresses(text, { label = "", links = null, env = process.env } = {}) {
  const addresses = parseAddresses(text);
  if (!addresses.length) throw new Error("No address found. Paste one or more 0x, Cosmos (cosmos1…, osmo1…), THORChain (thor1…), Bitcoin (bc1…) or Solana addresses.");
  const known = new Map(walletBook({ env }).filter(e => e.address).map(e => [e.address, e]));
  const added = [], skipped = [];
  for (const [i, address] of addresses.entries()) {
    const there = known.get(address);
    if (there) { skipped.push({ address, reason: `already listed as ${there.name}` }); continue; }
    const cosmos = isCosmosAddress(address);
    const thor = isThorAddress(address), bitcoin = isBitcoinAddress(address), solana = !thor && !cosmos && !bitcoin && isSolanaAddress(address);
    let kind = thor ? "thorchain" : cosmos ? "cosmos" : bitcoin ? "bitcoin" : solana ? "solana" : "address", controller = null;
    if (links && !cosmos && !thor && !bitcoin && !solana) {
      try {
        const l = await links(address);
        if (l?.isContract) { kind = "scw"; controller = l.owners?.[0] ? lower(l.owners[0]) : null; }
      } catch {}
    }
    const base = String(label).trim().slice(0, 40);
    const name = base ? (addresses.length > 1 ? `${base} ${i + 1}` : base) : (kind === "scw" ? "Smart wallet " : "Watched ") + shortAddress(address);
    const id = "watch-" + (cosmos || thor || bitcoin || solana ? address.slice(-12) : address.slice(2, 14));
    insertWatchWallet({ id, name, address, kind, controller });
    known.set(address, { name });
    added.push({ id, name, address, kind, controller });
  }
  return { added, skipped };
}

/**
 * For every wallet the app knows that is not itself a contract, look for the
 * smart wallet it controls and add any that are deployed. Started by the owner.
 */
export async function findSmartWallets({ links, env = process.env } = {}) {
  const book = walletBook({ env });
  const known = new Set(book.filter(e => e.address).map(e => e.address));
  const added = [], failed = [];
  for (const e of book) {
    if (!e.address || !["eoa", "address", "fast_vault", "secure_vault"].includes(e.kind)) continue;
    let l;
    try { l = await links(e.address); } catch (err) { failed.push({ name: e.name, error: String(err.message).slice(0, 120) }); continue; }
    for (const sw of l?.smartWallets ?? []) {
      const address = lower(sw.address);
      if (known.has(address)) continue;
      const id = "watch-" + address.slice(2, 14);
      const name = `${e.name} smart wallet`;
      insertWatchWallet({ id, name, address, kind: "scw", controller: e.address });
      known.add(address);
      added.push({ id, name, address, controlled_by: e.name, wallet_type: sw.kind, chain_ids: sw.chainIds });
    }
  }
  return { added, failed };
}

/** Give a wallet a new name. Works for wallets with a key and for watched addresses. */
export function renameWallet(id, name, { env = process.env } = {}) {
  const e = findEntry(id, env);
  if (e.source !== "wallets") throw new Error(`${e.name} is named in its own section of Settings.`);
  const clean = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!clean) throw new Error("A wallet needs a name.");
  setWalletMeta(id, { name: clean });
  return { id, name: clean };
}

/** Save the owner's order for the list. `ids` is the new order; anything not a wallet row is ignored. */
export function reorderWallets(ids, { env = process.env } = {}) {
  const valid = new Set(walletBook({ env }).filter(e => e.source === "wallets").map(e => e.id));
  const order = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter(id => valid.has(id));
  if (!order.length) throw new Error("No wallets to order.");
  setWalletOrder(order);
  return { order };
}

/** Stop watching an address. Refuses anything the app holds a key for: that has its own, guarded, removal. */
export function removeWatched(id, { env = process.env } = {}) {
  const e = findEntry(id, env);
  if (e.source !== "wallets" || e.can_sign) throw new Error("Only a watched address can be removed here.");
  deleteWallet(id);
  return { removed: id };
}

// ── What each wallet holds ───────────────────────────────────────────────────

// Counted on the Uniswap tab when the wallet is shown there (Uniswap only)
const LP_KINDS = new Set(["lp-v2", "lp-v3", "lp-v4"]);

/**
 * Pure. The dollars in one wallet's holdings that the Portfolio total does not
 * already count somewhere else. Liquidity positions of a wallet shown on the
 * Uniswap tab are counted there, so they are left out here.
 */
// Networks the vault holds on that evm/portfolio.mjs does not read. The ids are
// only labels here (wallets-page.mjs names them); nothing is sent to them.
export const VAULT_EXTRA_CHAINS = { cosmos: ["cosmos", null], akash: ["akash", null] };

/**
 * `balances` is what the dashboard's vault reader returns, keyed by network:
 * { native, nativeUsd, symbol?, tokens: [{ symbol, balance, usd, contract }] }.
 * Returns those networks in the shape of a wallet portfolio's `chains`.
 * Ethereum and Base are left out: the wallet reader covers them, and finds
 * tokens on its own instead of from a typed-in list.
 */
export function vaultExtraChains(balances, { skip = [] } = {}) {
  const chains = [];
  for (const [key, [chainId, nativeSymbol]] of Object.entries(VAULT_EXTRA_CHAINS)) {
    const c = balances?.[key];
    if (!c || skip.includes(key)) continue;
    const holdings = [];
    const sym = c.symbol ?? nativeSymbol;
    if (c.native > 0.000001) holdings.push({ chainId, kind: "native", symbol: sym, name: sym, amount: c.native, priceUsd: c.nativeUsd > 0 ? c.nativeUsd / c.native : null, usdValue: c.nativeUsd > 0 ? c.nativeUsd : null });
    for (const t of c.tokens ?? []) {
      if (!(t.balance > 0.000001)) continue;
      holdings.push({ chainId, kind: "token", symbol: t.symbol, name: t.symbol, address: t.contract, amount: t.balance, priceUsd: t.usd > 0 ? t.usd / t.balance : null, usdValue: t.usd > 0 ? t.usd : null });
    }
    if (holdings.length) chains.push({ chainId, holdings, totalUsd: holdings.reduce((sum, h) => sum + (h.usdValue ?? 0), 0) });
  }
  return chains;
}

/** A copy of `portfolio` with more networks added. The original (it is cached) is not changed. */
export function withExtraChains(portfolio, extra) {
  if (!extra?.length) return portfolio;
  const base = portfolio ?? { chains: [], totalUsd: 0 };
  return { ...base, chains: [...(base.chains ?? []), ...extra], totalUsd: (base.totalUsd ?? 0) + extra.reduce((s, c) => s + c.totalUsd, 0) };
}

/**
 * What each entry holds, keyed by entry id: { data, at, loading, error }.
 * An EVM address is read with evm/portfolio.mjs (needs an Alchemy key), a
 * Cosmos address with cosmos/portfolio.mjs (needs none). An entry with both
 * (the vault) gets one portfolio with every network in it. A half that could
 * not be read is left in as an empty network carrying the error, so the card
 * says so and the totals know the reading is not whole.
 */
/**
 * The wallets the Portfolio reads: the listed ones it is told to show, led by the Vultisig vault.
 * When the vault's Ethereum address is already a listed row, its Cosmos account, Arbitrum and
 * BNB Chain are added to that row (one card). Until 2026-12-04 the whole entry was left out, and those with it.
 */
export function portfolioEntries(book) {
  const listed = book.filter(e => e.source === "wallets" && e.address && e.show_on_portfolio && e.kind !== "hl_agent");
  // One Cosmos account is read once: a vault share's is left off when another row already reads it.
  const taken = new Set([...listed.filter(e => !e.cosmos_address).map(e => e.address), book.find(e => e.source === "vault")?.cosmos_address].filter(Boolean));
  const shown = listed.map(e => {
    if (!e.cosmos_address) return e;
    if (taken.has(e.cosmos_address)) return { ...e, cosmos_address: null };
    taken.add(e.cosmos_address);
    return e;
  });
  const thorTaken = new Set(listed.filter(e => !e.thor_address).map(e => e.address));
  const withThor = e => {
    if (!e.thor_address) return e;
    if (thorTaken.has(e.thor_address)) return { ...e, thor_address: null };
    thorTaken.add(e.thor_address);
    return e;
  };
  const vault = book.find(e => e.source === "vault" && e.address);
  if (!vault) return shown.map(withThor);
  if (!shown.some(e => e.address === vault.address)) return [vault, ...shown].map(withThor);
  // Its Cosmos account and the other networks join that row, so one wallet is one card.
  const cosmosElsewhere = shown.some(e => e.address === vault.cosmos_address || (e.address !== vault.address && e.cosmos_address === vault.cosmos_address));
  return shown.map(e => (e.address !== vault.address ? e : {
    ...e, vault_extras: true,
    cosmos_address: e.cosmos_address || (cosmosElsewhere ? null : vault.cosmos_address) || null,
    thor_address: e.thor_address || vault.thor_address || null,
  })).map(withThor);
}

const missingChainId = a => (a.startsWith("thor") ? 931000 : isCosmosAddress(a) ? 118000 : isBitcoinAddress(a) ? BTC_CHAIN_ID : isEvm(a) ? 1 : isSolanaAddress(a) ? SOL_CHAIN_ID : 1);
const isEvm = a => /^0x[0-9a-fA-F]{40}$/.test(a);

// Two readings of one network (a vault's own THORChain account, and what is recorded under its EVM address) as one
function oneChainEach(chains) {
  const thor = chains.filter(c => c.chainId === 931000);
  if (thor.length < 2) return chains;
  const merged = {
    ...thor[0], holdings: thor.flatMap(c => c.holdings), totalUsd: thor.reduce((s, c) => s + c.totalUsd, 0),
    warnings: thor.flatMap(c => c.warnings ?? []), error: thor.map(c => c.error).filter(Boolean).join("; ") || undefined,
  };
  return [...chains.filter(c => c.chainId !== 931000), merged];
}

// A THORChain position can be found by its thor1 address and again by the other side's address: counted once
function withoutRepeats(out) {
  const seen = new Set();
  for (const [id, h] of out) {
    if (!h?.data) continue;
    let changed = false;
    const chains = h.data.chains.map(c => {
      if (c.chainId !== 931000) return c;
      const holdings = c.holdings.filter(x => !seen.has(x.id) && seen.add(x.id));
      if (holdings.length === c.holdings.length) return c;
      changed = true;
      return { ...c, holdings, totalUsd: holdings.reduce((s, x) => s + (x.usdValue ?? 0), 0) };
    });
    if (changed) out.set(id, { ...h, data: { ...h.data, chains, totalUsd: chains.reduce((s, c) => s + (c.totalUsd ?? 0), 0) } });
  }
  return out;
}

/** `thorSide(address)` reads what THORChain records under an EVM address; left out, that is not asked. */
export async function readEntries(entries, { env = process.env, evm = null, cosmos = null, thor = null, bitcoin = null, solana = null, thorSide = null, vaultBalances = null, maxWaitMs } = {}) {
  const evmRead = evm ?? (async a => {
    if (!env.ALCHEMY_API_KEY) throw new Error("An Alchemy API key is needed to read this address (Settings)");
    return (await import("./evm/portfolio.mjs")).fetchWalletPortfolio(a, []);
  });
  const cosmosRead = cosmos ?? (async a => (await import("./cosmos/portfolio.mjs")).fetchCosmosPortfolio(a));
  const thorRead = thor ?? (async a => (await import("./thorchain/portfolio.mjs")).fetchThorchainPortfolio(a));
  const bitcoinRead = bitcoin ?? (async a => (await import("./bitcoin/portfolio.mjs")).fetchBitcoinPortfolio(a));
  const solanaRead = solana ?? (async a => (await import("./solana/portfolio.mjs")).fetchSolanaPortfolio(a));
  const addressesOf = e => [...new Set([e.address, e.cosmos_address, e.thor_address, e.btc_address, e.sol_address].filter(Boolean))];
  const all = [...new Set(entries.flatMap(addressesOf))];
  const fetcher = a => (isThorAddress(a) ? thorRead(a) : isCosmosAddress(a) ? cosmosRead(a) : isBitcoinAddress(a) ? bitcoinRead(a) : !isEvm(a) && isSolanaAddress(a) ? solanaRead(a) : evmRead(a));
  const evmAddresses = thorSide ? all.filter(a => a.startsWith("0x")) : [];
  const wait = maxWaitMs ? { maxWaitMs } : {};
  const [got, side] = await Promise.all([
    holdingsFor(all, { fetcher, ...wait }),
    holdingsFor(evmAddresses.map(a => "thor-l1:" + a), { fetcher: key => thorSide(key.slice("thor-l1:".length)), ...wait }),
  ]);
  const out = new Map();
  for (const e of entries) {
    const halves = addressesOf(e).map(a => ({ a, h: got.get(a) }));
    for (const a of addressesOf(e)) {
      const h = side.get("thor-l1:" + a.toLowerCase());
      if (!h) continue;
      // Most addresses have nothing there: no empty network is added for them
      const worth = h.data?.chains.filter(c => c.holdings.length || c.error) ?? null;
      if (!h.data) halves.push({ a: "thor", h });
      else if (worth.length) halves.push({ a: "thor", h: { ...h, data: { ...h.data, chains: worth } } });
    }
    let h;
    if (!halves.length) h = { data: { address: e.address, chains: [], totalUsd: 0 }, at: Date.now(), loading: false, error: null };
    else if (halves.length === 1) h = halves[0].h;
    else {
      const read = halves.filter(x => x.h?.data);
      if (!read.length) h = halves.find(x => x.h?.error)?.h ?? halves[0].h;
      else {
        const missing = halves.filter(x => !x.h?.data).map(x => ({
          chainId: missingChainId(x.a), holdings: [], totalUsd: 0,
          error: x.h?.error ?? "still loading",
        }));
        h = {
          data: { address: e.address, chains: oneChainEach([...read.flatMap(x => x.h.data.chains), ...missing]), totalUsd: read.reduce((s, x) => s + (x.h.data.totalUsd ?? 0), 0) },
          at: Math.min(...read.map(x => x.h.at ?? 0)), loading: halves.some(x => x.h?.loading), error: null,
        };
      }
    }
    if ((e.source === "vault" || e.vault_extras) && h?.data) h = { ...h, data: withExtraChains(h.data, vaultExtraChains(vaultBalances, { skip: e.cosmos_address ? ["cosmos", "akash"] : [] })) };
    out.set(e.id, h);
  }
  return withoutRepeats(out);
}

export function countedUsd(portfolio, { lpCountedElsewhere = false } = {}) {
  let usd = 0;
  for (const c of portfolio?.chains ?? []) {
    for (const h of c.holdings ?? []) {
      if (lpCountedElsewhere && LP_KINDS.has(h.kind)) continue;
      if (h.usdValue > 0) usd += h.usdValue;
    }
  }
  return usd;
}

const EVM_CHAIN_IDS = new Set([1, 8453, 4663, 42161, 137, 56, 43114]);
const POOL_KINDS = new Set(["lp-v2", "lp-v3", "lp-v4", "lp-cl", "lp-thor"]);
const STAKING_KINDS = new Set(["staked", "bonded"]);

/**
 * The key a holding is merged under when wallets are combined (same rule as
 * toknwrks). ETH on three chains is one asset. EVM tokens merge by contract
 * only, because anyone can deploy a token with a familiar symbol. Staked and
 * liquid stay apart. A Uniswap V3/V4 position is one NFT, never merged.
 */
export function mergeKey(h, wallet) {
  if (["lp-v3", "lp-v4", "lp-cl", "lp-thor"].includes(h.kind)) return `${wallet}:${h.id}`;
  if (h.solo) return h.id;
  const bySymbol = h.kind === "native" || !EVM_CHAIN_IDS.has(h.chainId);
  if (!bySymbol || h.kind === "bonded") return h.id;
  return `asset:${String(h.symbol).toUpperCase()}:${h.kind === "staked" ? "staked" : "liquid"}`;
}

/**
 * Pure. Every holding across the given wallets, the same asset combined into
 * one row that remembers who holds it. `wallets` is [{ address, portfolio }].
 * Returns { asset, pools, staking }: rows largest first.
 */
export function mergeHoldings(wallets) {
  const merged = new Map();
  for (const { address, portfolio } of wallets) {
    for (const chain of portfolio?.chains ?? []) {
      for (const h of chain.holdings ?? []) {
        const key = mergeKey(h, address);
        const holder = { address, chainId: h.chainId, amount: h.amount, usdValue: h.usdValue };
        const row = merged.get(key);
        if (!row) { merged.set(key, { ...h, parts: h.parts?.map(p => ({ ...p })), rowKey: key, wallets: [holder] }); continue; }
        row.wallets.push(holder);
        if (row.chainId !== h.chainId) {
          // One asset on several networks: no single contract, name or note describes it.
          row.contract = null; row.note = undefined; row.parts = undefined; row.chainId = -1;
          row.name = row.kind === "staked" ? `Staked ${row.symbol}` : row.symbol;
        }
        row.amount = row.amount != null && h.amount != null ? row.amount + h.amount : null;
        row.usdValue = row.usdValue != null && h.usdValue != null ? row.usdValue + h.usdValue : row.usdValue ?? h.usdValue;
        row.parts = row.parts?.map((part, i) => {
          const other = h.parts?.[i];
          return other ? { symbol: part.symbol, amount: part.amount + other.amount, usdValue: part.usdValue != null && other.usdValue != null ? part.usdValue + other.usdValue : null } : part;
        });
      }
    }
  }
  const asset = [...merged.values()].sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1));
  return { asset, pools: asset.filter(r => POOL_KINDS.has(r.kind)), staking: asset.filter(r => STAKING_KINDS.has(r.kind)) };
}

const FRESH_MS = 3 * 60_000;         // served as is
const STALE_MS = 45 * 60_000;        // served while a new read runs behind it
const cache = new Map();             // address → { at, data, pending }

/**
 * Holdings for many addresses at once, from `fetcher(address)` (evm/portfolio.mjs).
 * A recent answer is reused; an older one is shown while it is refreshed; an
 * address read for the first time is waited for, up to `maxWaitMs`.
 * Returns address → { data, at, loading, error }.
 */
export async function holdingsFor(addresses, { fetcher, maxWaitMs = 20_000, now = Date.now } = {}) {
  const out = new Map();
  const waits = [];
  for (const address of [...new Set(addresses.map(lower))]) {
    let c = cache.get(address);
    if (!c) { c = { at: 0, data: null, pending: null, error: null }; cache.set(address, c); }
    const age = now() - c.at;
    if ((!c.data || age > FRESH_MS) && !c.pending) {
      c.pending = Promise.resolve().then(() => fetcher(address))
        .then(data => { c.data = data; c.at = now(); c.error = null; })
        .catch(err => { c.error = String(err?.message ?? err).slice(0, 200); })
        .finally(() => { c.pending = null; });
    }
    if (c.pending && (!c.data || age > STALE_MS)) waits.push(c.pending);
    out.set(address, c);
  }
  if (waits.length) {
    let timer;
    await Promise.race([Promise.all(waits), new Promise(r => { timer = setTimeout(r, maxWaitMs); })]);
    clearTimeout(timer);
  }
  return new Map([...out].map(([a, c]) => [a, { data: c.data, at: c.at, loading: !!c.pending, error: c.data ? null : c.error }]));
}

/** Tests only. */
export function _clearHoldingsCache() { cache.clear(); }
