/**
 * swap/engine.mjs — what the Swap page talks to: quotes from every backend that can trade
 * a pair, and a swap as a job the page follows.
 *
 * Backends are in swap/providers/ (the contract is toknwrks lib/swap/types.ts):
 *   { id, label, supports(from, to), quote(req) → [route], execute(route, req, ctx) async generator, resume? }
 * Register one in PROVIDERS and the page quotes it. The page holds no backend-specific logic.
 *
 * Rules (do not regress):
 *   - A swap starts only on the owner's click (`start` needs confirm "SWAP"). Nothing here runs on a timer.
 *   - The page never sends a route. It sends the id of a quote this process made minutes ago and
 *     which route of it; every backend then prices again before it signs (the page's numbers are
 *     never signed).
 *   - A token the page names is rebuilt from its plain facts (cleanAsset).
 *   - A history row is written only for a transaction seen on its chain.
 *   - One swap that signs at a time. A swap paid by deposit, or one already sent and being
 *     tracked, is kept in data/swap-pending.json so a restart can follow it again.
 *   - TRADER_DRY_RUN=1 quotes and signs nothing.
 */

import { randomBytes } from "crypto";
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { DATA_DIR } from "../paths.mjs";
import { CHAINS, getChain, validAddress } from "./chains.mjs";
import { currentFees, swapFeeFor } from "../fees.mjs";
import { ASSETS, SWAP_FEE_BIPS, cleanAsset, findAsset, registerAssets, toUnits, fromUnits, fmtAmount } from "./assets.mjs";
import * as senders from "./senders.mjs";
import { uniswapProvider } from "./providers/uniswap.mjs";
import { swapkitProvider } from "./providers/swapkit.mjs";
import { osmosisProvider } from "./providers/osmosis.mjs";
import { thorchainProvider } from "./providers/thorchain.mjs";
import { jupiterProvider } from "./providers/jupiter.mjs";

/** Every backend the page can use. Add a provider here and it is quoted automatically. */
export const PROVIDERS = [uniswapProvider, swapkitProvider, thorchainProvider, jupiterProvider, osmosisProvider];
/** Share of the input that does not arrive (fees and price impact): the page warns from the first, and a swap needs the owner's tick from the second. */
export const FEE_WARN_PCT = 10, FEE_CONSENT_PCT = 30;
const QUOTE_TIMEOUT_MS = 12_000, QUOTE_TTL_MS = 5 * 60_000;
const DOLLARS = new Set(["USDC", "USDT", "USDG", "DAI"]);
const PENDING_FILE = () => resolve(DATA_DIR, "swap-pending.json");
const HOUR = 3_600_000, MAX_AGE = { deposit: 72 * HOUR, track: 6 * HOUR, continue: 24 * HOUR };

const quotes = new Map(), jobs = new Map();
const firstLine = e => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 300);

/** Quotes every capable backend at once; one slow or failing backend does not block the rest. → { routes (best first), errors } */
export async function quoteAll(req, providers = PROVIDERS, fees = null) {
  const able = providers.filter(p => p.supports(req.from, req.to));
  // Each backend is told its own fee (fees.mjs): the size, and where it pays the fee itself, to whom
  const settled = await Promise.allSettled(able.map(p => Promise.race([p.quote(fees ? { ...req, ...swapFeeFor(fees, p.id) } : req), new Promise((_, reject) => setTimeout(() => reject(new Error("Quote timed out")), QUOTE_TIMEOUT_MS).unref?.())])));
  const routes = [], errors = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") routes.push(...r.value);
    else if (r.reason?.name !== "AbortError") errors.push({ provider: able[i].label ?? able[i].id, message: firstLine(r.reason) });
  });
  routes.sort((a, b) => (b.amountOut > a.amountOut ? 1 : b.amountOut < a.amountOut ? -1 : 0));
  return { routes, errors, asked: able.length };
}

const publicChain = c => ({ key: c.key, name: c.name, kind: c.kind, signs: c.signs, icon: c.icon, addressPattern: c.addressPattern, vault: !!c.vault });
const publicAsset = a => a && ({ id: a.id, chain: a.chain, symbol: a.symbol, name: a.name, decimals: a.decimals, logoURI: a.logoURI ?? null, stock: !!a.stock, swapkit: a.swapkit ?? null });

/** What the page needs to draw itself. No key, no password. */
export async function config(deps = {}) {
  const list = await (deps.listSenders ?? senders.listSenders)(deps);
  // The owner's own addresses per chain, offered as where a swap can be received.
  const own = {};
  for (const c of CHAINS) {
    if (c.kind === "evm") own[c.key] = list.evm.map(s => ({ name: s.name, address: s.address }));
    if (c.kind === "cosmos") own[c.key] = list.cosmos.map(s => ({ name: s.name, address: senders.senderAddress(s, c.key) })).filter(s => s.address);
    if (c.key === "bitcoin") own[c.key] = (list.bitcoin ?? []).map(s => ({ name: s.name, address: s.address }));
    if (c.kind === "solana") own[c.key] = (list.solana ?? []).map(s => ({ name: s.name, address: s.address }));
  }
  const sizes = Object.values((await (deps.currentFees ?? currentFees)(deps)).swaps).map(s => s.bips);
  return {
    chains: CHAINS.map(publicChain), assets: ASSETS.map(publicAsset), senders: list, own,
    fee_bips: Math.max(...sizes), fee_varies: new Set(sizes).size > 1, fee_warn_pct: FEE_WARN_PCT, fee_consent_pct: FEE_CONSENT_PCT, dry_run: process.env.TRADER_DRY_RUN === "1",
    pending: publicPending(loadPending(deps)),
  };
}

function assetFrom(input) {
  if (typeof input === "string") return findAsset(input);
  const clean = input && cleanAsset(input);
  if (!clean) return null;
  registerAssets([clean]);
  return findAsset(clean.id) ?? clean;
}

const publicRoute = (r, i, to) => ({
  index: i, provider: r.provider, label: PROVIDERS.find(p => p.id === r.provider)?.label ?? r.provider, via: r.via,
  amount_out: fromUnits(r.amountOut, to.decimals), amount_out_text: fmtAmount(r.amountOut, to.decimals),
  steps: r.steps.map(s => ({ label: s.label, amount_out: s.amountOut != null && s.asset ? `${fmtAmount(s.amountOut, s.asset.decimals)} ${s.asset.symbol}` : null })),
  gas_usd: r.gasUsd ?? null, price_impact_pct: r.priceImpactPct ?? null,
  our_fee: r.ourFee ? `${fmtAmount(r.ourFee.amount, r.ourFee.asset.decimals)} ${r.ourFee.asset.symbol}` : null,
  fee_pct: r.feePct != null && Number.isFinite(r.feePct) ? Math.round(r.feePct * 10) / 10 : null,
  payout_fee: r.payoutFee ? `${fmtAmount(r.payoutFee.amount, r.payoutFee.asset.decimals)} ${r.payoutFee.asset.symbol}` : null,
  eta_seconds: r.etaSeconds, needs: r.needs.map(n => (n.kind === "gas" ? { kind: "gas", chain: getChain(n.chain).name } : n)),
});

/**
 * Quotes for a pair. `from` / `to` are asset ids or assets the search returned; `amount` is a decimal string.
 * → { ok, quote_id, routes, errors, from, to, amount }
 */
export async function quote({ from, to, amount, slippagePct = 1, wallet = null }, deps = {}) {
  const f = assetFrom(from), t = assetFrom(to);
  if (!f || !t) throw new Error("One of the two tokens is not known to the app.");
  if (f.id === t.id) throw new Error("Pick two different tokens.");
  const slip = Number(slippagePct);
  if (!(slip >= 0.05 && slip <= 5)) throw new Error("The limit must be between 0.05% and 5%.");
  const units = toUnits(amount, f.decimals);
  if (units <= 0n) throw new Error("Enter an amount above zero.");
  let evmAddress;
  if (wallet && getChain(f.chain).signs === "evm") evmAddress = (await (deps.listSenders ?? senders.listSenders)(deps)).evm.find(s => s.id === wallet)?.address;
  const req = { from: f, to: t, amount: units, slippagePct: slip, feeBips: SWAP_FEE_BIPS, evmAddress };
  const providers = deps.providers ?? PROVIDERS;
  const fees = await (deps.currentFees ?? currentFees)(deps);
  let { routes, errors, asked } = await quoteAll(req, providers, fees);
  // SwapKit is the fallback (owner, 2026-12-05): when THORChain itself quotes the pair, its route is the one
  // offered, and SwapKit's routes and messages (its $1,000 cap) are left out. A THORChain route from Bitcoin
  // needs a Bitcoin wallet in the app; with none, SwapKit's deposit route is the only way and stays.
  const direct = routes.filter(r => r.provider === "thorchain");
  if (direct.length) {
    const usable = !direct.some(r => r.needs.some(n => n.kind === "bitcoin-wallet")) || ((await (deps.listSenders ?? senders.listSenders)(deps)).bitcoin ?? []).length > 0;
    const drop = usable ? "swapkit" : "thorchain";
    routes = routes.filter(r => r.provider !== drop);
    errors = errors.filter(e => e.provider !== (providers.find(p => p.id === drop)?.label ?? drop));
  }
  // THORChain's own refusal (a halted chain) is worth reading only when nothing else quoted
  else if (routes.length) errors = errors.filter(e => e.provider !== (providers.find(p => p.id === "thorchain")?.label ?? "thorchain"));
  if (!asked) errors.push({ provider: "Swap", message: getChain(f.chain).signs === "none" ? `The app holds no ${getChain(f.chain).name} wallet, so ${f.symbol} can be received here but not paid from here.` : "No backend here trades this pair." });
  const id = randomBytes(8).toString("hex");
  quotes.set(id, { at: Date.now(), req, routes, fees });
  for (const [k, v] of quotes) if (Date.now() - v.at > QUOTE_TTL_MS) quotes.delete(k);
  return { ok: true, quote_id: id, routes: routes.map((r, i) => publicRoute(r, i, t)), errors, from: publicAsset(f), to: publicAsset(t), amount: fromUnits(units, f.decimals) };
}

// ── The one unfinished swap kept across restarts ────────────────────────────────────────

function loadPending(deps = {}) {
  if (deps.pendingStore) return deps.pendingStore.load();
  try {
    if (!existsSync(PENDING_FILE())) return null;
    const p = JSON.parse(readFileSync(PENDING_FILE(), "utf8"));
    const expired = p.kind === "deposit" && p.expiresAt ? p.expiresAt < Date.now() : Date.now() - (p.savedAt ?? 0) > (MAX_AGE[p.kind] ?? 0);
    if (expired) { unlinkSync(PENDING_FILE()); return null; }
    registerAssets(p.assets);                       // tokens found by search are not on the short list; the record brought them along
    return p;
  } catch { return null; }
}
function savePending(pending, deps = {}) {
  const record = { savedAt: Date.now(), ...pending, assets: [pending.fromId, pending.toId, pending.heldId].map(id => id && findAsset(id)).filter(Boolean) };
  if (deps.pendingStore) return deps.pendingStore.save(record);
  try { mkdirSync(dirname(PENDING_FILE()), { recursive: true }); writeFileSync(PENDING_FILE(), JSON.stringify(record, null, 2), { mode: 0o600 }); } catch { /* the swap still runs */ }
}
function clearPending(deps = {}) {
  if (deps.pendingStore) return deps.pendingStore.clear();
  try { if (existsSync(PENDING_FILE())) unlinkSync(PENDING_FILE()); } catch { /* nothing to clear */ }
}
function publicPending(p) {
  if (!p) return null;
  const from = findAsset(p.fromId), to = findAsset(p.toId), held = p.heldId ? findAsset(p.heldId) : null;
  if (!from || !to) return null;
  const running = [...jobs.values()].find(j => j.status === "running" && j.pending_kind === p.kind);
  return {
    kind: p.kind, provider: p.provider, saved_at: p.savedAt, job_id: running?.id ?? null,
    from: publicAsset(from), to: publicAsset(to), amount: fromUnits(p.amount, from.decimals), amount_out: fromUnits(p.amountOut, to.decimals),
    held: held ? { asset: publicAsset(held), amount: fromUnits(p.heldAmount, held.decimals), arriving: !!p.arriving, wallet: p.wallet ?? null } : null,
  };
}
/** Forget the saved swap. It does not stop anything that is already on its way. */
export function dismissPending(deps = {}) {
  for (const j of jobs.values()) if (j.status === "running" && j.pending_kind) j.abort.abort();
  clearPending(deps);
  return { ok: true };
}

// ── Jobs ────────────────────────────────────────────────────────────────────────────────

function publicJob(j, deps = {}) {
  let vault = null;
  if (j.vault_job_id) { try { vault = (deps.vaults ?? j.vaults)?.getJob(j.vault_job_id) ?? null; } catch { vault = null; } }
  return {
    id: j.id, status: j.status, title: j.title, provider: j.provider, steps: j.steps, step: j.step, text: j.text,
    deposit: j.deposit, vault, signer: j.signer, outcome: j.outcome, started_at: j.started_at,
  };
}
export function getJob(id, deps = {}) { const j = jobs.get(String(id)); return j ? publicJob(j, deps) : null; }

/** Stop a swap between steps. What was already sent stays sent; a vault request still waiting is cancelled. */
export function cancelJob(id) {
  const j = jobs.get(String(id));
  if (!j) return null;
  if (j.status === "running") { j.abort.abort(); if (j.vault_job_id) { try { j.vaults?.cancelJob(j.vault_job_id); } catch { /* gone */ } } }
  return publicJob(j);
}

/** One history row for a transaction seen on chain. */
async function recordRow(row, deps) {
  try {
    const db = deps.db ?? await import("../db.mjs");
    const spent = Number(fromUnits(row.spent, row.spentToken.decimals)), received = Number(fromUnits(row.received, row.receivedToken.decimals));
    // A dollar price only when one side is a dollar token; otherwise none is claimed.
    const price = DOLLARS.has(row.spentToken.symbol) && received > 0 ? spent / received : DOLLARS.has(row.receivedToken.symbol) && spent > 0 ? received / spent : 0;
    const asset = DOLLARS.has(row.receivedToken.symbol) && !DOLLARS.has(row.spentToken.symbol) ? row.spentToken.symbol : row.receivedToken.symbol;
    db.insertTrade({
      strategy_id: "swap", action: row.kind === "bridge" ? "BRIDGE" : "SWAP", asset, size: asset === row.receivedToken.symbol ? received : spent, price, leverage: 1, pnl: null,
      result: { chain: row.chain, hash: row.hash, wallet: row.wallet ?? null, via: row.via, spent: `${spent} ${row.spentToken.symbol}`, received: `${row.arrived ? "" : "about "}${received} ${row.receivedToken.symbol}`, arrived: !!row.arrived, to: row.to ?? null, feeBips: SWAP_FEE_BIPS },
    });
  } catch (e) { console.error("[swap] could not record the swap:", e.message); }
}

async function drive(job, generator, deps) {
  try {
    for (;;) {
      const { value, done } = await generator.next();
      if (done) { job.outcome = value; break; }
      job.step = value.step ?? job.step;
      job.text = value.status ?? job.text;
      if (value.deposit && !job.deposit) {
        let qr_svg = null;
        try { qr_svg = await (deps.qrSvg ?? (async u => (await import("qrcode")).default.toString(u, { type: "svg", margin: 2, errorCorrectionLevel: "M" })))(value.deposit.uri); } catch { /* the address is shown as text */ }
        job.deposit = { ...value.deposit, qr_svg };
      } else if (!value.deposit) job.deposit = null;
    }
  } catch (e) {
    job.outcome = { kind: "error", text: firstLine(e), links: [] };
  }
  job.status = "done";
  job.deposit = null;
  job.vault_job_id = null;
}

function newJob(fields) {
  const job = { id: randomBytes(8).toString("hex"), status: "running", step: 0, text: "Starting…", deposit: null, vault_job_id: null, outcome: null, started_at: new Date().toISOString(), abort: new AbortController(), ...fields };
  jobs.set(job.id, job);
  if (jobs.size > 40) jobs.delete(jobs.keys().next().value);
  return job;
}
const signing = () => [...jobs.values()].find(j => j.status === "running" && !j.pending_kind);

/**
 * Start a quoted swap.
 *   { quote_id, index, wallet, password, remember, destination, source_address, fee_ok, confirm: "SWAP" }
 * → the job, to be followed with getJob.
 */
export async function start(body, deps = {}) {
  if (body.confirm !== "SWAP") throw new Error("Not confirmed.");
  if (process.env.TRADER_DRY_RUN === "1" && !deps.allowDryRun) throw new Error("The app is running in dry-run mode: nothing is signed. Quotes still work.");
  const q = quotes.get(String(body.quote_id));
  if (!q || Date.now() - q.at > QUOTE_TTL_MS) throw new Error("That quote is more than five minutes old. Get a new one.");
  const route = q.routes[Number(body.index)], req = q.fees && route ? { ...q.req, ...swapFeeFor(q.fees, route.provider) } : q.req;
  if (!route) throw new Error("That route is not in the quote.");
  const provider = (deps.providers ?? PROVIDERS).find(p => p.id === route.provider);
  // A swap that loses this much to fees goes ahead only when the owner has said so for this route.
  if (route.feePct >= FEE_CONSENT_PCT && body.fee_ok !== true) throw new Error(`Fees take about ${Math.round(route.feePct)}% of this swap. Tick the box to go ahead anyway.`);
  if (signing()) throw new Error("Another swap is still running. Wait for it to finish, or stop it first.");
  const fromChain = getChain(req.from.chain), toChain = getChain(req.to.chain);
  const list = await (deps.listSenders ?? senders.listSenders)(deps);
  const job = newJob({ title: `${fmtAmount(req.amount, req.from.decimals)} ${req.from.symbol} → ${req.to.symbol}`, provider: provider.label ?? provider.id, steps: route.steps.map(s => s.label), signer: null, vaults: deps.vaults ?? null });
  const fail = message => { jobs.delete(job.id); throw new Error(message); };

  let selfDest = null;                                    // the paying wallet's own address on the receiving chain, when it has one
  const ctx = {
    signal: job.abort.signal, slippagePct: req.slippagePct, evm: null, bitcoin: null, solana: null,
    cosmos: () => { throw new Error("Choose a Cosmos wallet to pay from first."); },
    destinationAddress: null, sourceAddress: null,
    record: row => recordRow(row, deps),
    savePending: p => { savePending(p, deps); if (p.kind !== "continue") job.pending_kind = p.kind; },
    clearPending: () => clearPending(deps),
  };

  if (route.needs.some(n => n.kind === "bitcoin-wallet")) {
    // A payment with a memo, which only a wallet in the app can make (a deposit from outside cannot carry one)
    const pick = (list.bitcoin ?? []).find(s => s.id === body.wallet);
    if (!pick) fail("Choose a Bitcoin wallet in this app to pay from. Add one in Settings → Wallets.");
    if (pick.kind !== "key" && !job.vaults) job.vaults = await import("../vaults.mjs");
    const needsPw = pick.kind === "fast_vault" || (pick.kind === "secure_vault" && pick.encrypted);
    if (needsPw && !body.password && !pick.remembered) fail(pick.kind === "fast_vault" ? "Enter the vault password." : "This share is encrypted. Enter its password.");
    try { ctx.bitcoin = await (deps.bitcoinSender ?? senders.bitcoinSender)(pick.id, { password: body.password || "", remember: !!body.remember, signal: job.abort.signal, onVaultJob: id => { job.vault_job_id = id; } }, deps); }
    catch (e) { fail(firstLine(e)); }
    job.signer = { kind: pick.kind, name: pick.name, other: pick.other ?? null, mine: pick.mine ?? null };
    const held = await (deps.balanceOf ?? senders.balanceOf)(req.from, pick.address).catch(() => null);
    if (held != null && held < req.amount) fail(`${pick.name} holds ${fmtAmount(held, req.from.decimals)} ${req.from.symbol} in confirmed coins, less than this swap needs. Nothing was sent.`);
  } else if (fromChain.signs === "evm") {
    const pick = list.evm.find(s => s.id === body.wallet);
    if (!pick) fail("Choose a wallet to pay from.");
    if (!pick.chains.includes(fromChain.key)) fail(`${pick.name} cannot sign on ${fromChain.name}.`);
    if (pick.kind !== "key" && !job.vaults) job.vaults = await import("../vaults.mjs");
    const needsPw = pick.kind === "fast_vault" || (pick.kind === "secure_vault" && pick.encrypted);
    if (needsPw && !body.password && !pick.remembered) fail(pick.kind === "fast_vault" ? "Enter the vault password." : "This share is encrypted. Enter its password.");
    try { ctx.evm = await (deps.evmSender ?? senders.evmSender)(pick.id, { password: body.password || "", remember: !!body.remember, signal: job.abort.signal, onVaultJob: id => { job.vault_job_id = id; } }, deps); }
    catch (e) { fail(firstLine(e)); }
    job.signer = { kind: pick.kind, name: pick.name, other: pick.other ?? null, mine: pick.mine ?? null };
    const held = await (deps.balanceOf ?? senders.balanceOf)(req.from, ctx.evm.address).catch(() => null);
    if (held != null && held < req.amount) fail(`${pick.name} holds ${fmtAmount(held, req.from.decimals)} ${req.from.symbol} on ${fromChain.name}, less than this swap needs. Nothing was sent.`);
    if (toChain.kind === "evm") selfDest = ctx.evm.address;
  } else if (fromChain.signs === "cosmos") {
    const pick = list.cosmos.find(s => s.id === body.wallet);
    if (!pick) fail("Choose a Cosmos wallet to pay from.");
    job.signer = { kind: pick.kind === "vault" ? "vault" : "key", name: pick.name };
    ctx.cosmos = chainKey => (deps.cosmosSender ?? senders.cosmosSender)(pick.id, chainKey, deps);
    if (toChain.kind === "cosmos") selfDest = senders.senderAddress(pick, toChain.key);
  } else if (fromChain.signs === "solana") {
    const pick = (list.solana ?? []).find(s => s.id === body.wallet);
    if (!pick) fail("Choose a Solana wallet to pay from. Add one in Settings → Wallets.");
    if (pick.kind !== "key" && !job.vaults) job.vaults = await import("../vaults.mjs");
    const needsPw = pick.kind === "fast_vault" || (pick.kind === "secure_vault" && pick.encrypted);
    if (needsPw && !body.password && !pick.remembered) fail(pick.kind === "fast_vault" ? "Enter the vault password." : "This share is encrypted. Enter its password.");
    try { ctx.solana = await (deps.solanaSender ?? (await import("../solana/send.mjs")).solanaSender)(pick.id, { password: body.password || "", remember: !!body.remember, signal: job.abort.signal, onVaultJob: id => { job.vault_job_id = id; } }, deps); }
    catch (e) { fail(firstLine(e)); }
    job.signer = { kind: pick.kind, name: pick.name, other: pick.other ?? null, mine: pick.mine ?? null };
    const held = await (deps.balanceOf ?? senders.balanceOf)(req.from, pick.address).catch(() => null);
    if (held != null && held < req.amount) fail(`${pick.name} holds ${fmtAmount(held, req.from.decimals)} ${req.from.symbol} on Solana, less than this swap needs. Nothing was sent.`);
    if (toChain.kind === "solana") selfDest = pick.address;
  } else if (fromChain.signs === "deposit") {
    if (!validAddress(fromChain, body.source_address)) fail(`Enter your own ${fromChain.name} address. Refunds go there.`);
    ctx.sourceAddress = String(body.source_address).trim();
    job.signer = { kind: "deposit", name: "your own wallet" };
  } else fail(`The app cannot pay from ${fromChain.name}.`);

  ctx.destinationAddress = selfDest;
  if (body.destination) {
    const dest = String(body.destination).trim();
    if (!validAddress(toChain, dest)) fail(`That is not a ${toChain.name} address.`);
    // Only SwapKit and THORChain send anywhere but the paying wallet; the others would ignore the field, which must not pass silently.
    if (!provider.paysElsewhere && dest.toLowerCase() !== String(selfDest ?? "").toLowerCase()) fail("This route pays the wallet that sends. To receive at another address, send it on afterwards.");
    ctx.destinationAddress = dest;
  }
  if (route.needs.some(n => n.kind === "recipient") && !ctx.destinationAddress) fail(`Enter the ${toChain.name} address to receive ${req.to.symbol}.`);

  quotes.delete(String(body.quote_id));                   // a quote is spent once
  drive(job, provider.execute(route, req, ctx), deps);
  return publicJob(job, deps);
}

/** Follow the saved deposit or tracked swap again (after a restart). → the job, or null when there is nothing to follow. */
export function resume(deps = {}) {
  const p = loadPending(deps);
  if (!p || p.kind === "continue") return null;
  const running = [...jobs.values()].find(j => j.status === "running" && j.pending_kind === p.kind);
  if (running) return publicJob(running, deps);
  const provider = (deps.providers ?? PROVIDERS).find(x => x.id === p.provider);
  const from = findAsset(p.fromId), to = findAsset(p.toId);
  if (!provider?.resume || !from || !to) { clearPending(deps); return null; }
  const job = newJob({ title: `${fmtAmount(p.amount, from.decimals)} ${from.symbol} → ${to.symbol}`, provider: provider.label ?? provider.id, steps: [`${p.kind === "deposit" ? "Send" : "Swap"} ${from.symbol} to ${to.symbol}`], signer: { kind: p.kind === "deposit" ? "deposit" : "sent", name: "" }, pending_kind: p.kind });
  drive(job, provider.resume(p, { signal: job.abort.signal, clearPending: () => clearPending(deps), savePending: () => {} }), deps);
  return publicJob(job, deps);
}

/** Balance of one asset for a wallet of the app's, as text. → { balance, raw } | { balance: null } */
export async function balance({ asset, wallet }, deps = {}) {
  const a = assetFrom(asset);
  if (!a) throw new Error("Unknown token.");
  const chain = getChain(a.chain), list = await (deps.listSenders ?? senders.listSenders)(deps);
  const pick = (chain.kind === "evm" ? list.evm : chain.kind === "cosmos" ? list.cosmos : chain.key === "bitcoin" ? list.bitcoin ?? [] : chain.kind === "solana" ? list.solana ?? [] : []).find(s => s.id === wallet);
  if (!pick) return { balance: null };
  const raw = await (deps.balanceOf ?? senders.balanceOf)(a, senders.senderAddress(pick, chain.key));
  return raw == null ? { balance: null } : { balance: fromUnits(raw, a.decimals), raw: String(raw) };
}

export function _reset() { quotes.clear(); jobs.clear(); }
