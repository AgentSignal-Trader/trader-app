/**
 * Jupiter provider: a swap between two tokens on Solana, in one transaction.
 *
 * Quote and transaction come from Jupiter's public API (lite-api.jup.ag: no key). Jupiter's
 * transaction calls many programs through lookup tables, so it cannot be read instruction by
 * instruction as SwapKit's payment can. It is judged by what it DOES instead: run read-only as
 * the wallet (solana/send.mjs `simulate`), it must
 *   be signed by the wallet alone
 *   take no more of the sold token than the swap's amount
 *   deliver at least the quote's floor of the bought token (the quote less the owner's limit)
 *   reduce no other token account of the wallet's, and grant nobody power over its tokens
 *   cost no more SOL than MAX_SOL_COST besides what is sold
 * Then a fresh blockhash is put in and the wallet signs.
 *
 * THE FEE (`req.feeBips`, 0.25%) is Jupiter's platform fee, paid inside the swap into a token
 * account of FEE_RECIPIENT.solana. Jupiter pays only into an account that ALREADY EXISTS, for the
 * token sold or the token bought (`feeAccountFor`; SOL counts as wrapped SOL). When the fee
 * wallet has neither, the swap is made without a fee and the route shows none: the user is
 * never charged for opening the owner's account. On 2026-12-07 the fee wallet had no token
 * account at all, so no Jupiter swap carries a fee until the owner opens some (wrapped SOL and
 * USDC cover most pairs).
 *
 * NOT RUN FOR REAL (2026-12-06): quotes and the read-only run were seen live; nothing signed.
 */
import { fmtAmount, FEE_RECIPIENT } from "../assets.mjs";
import { rpc } from "../../solana/rpc.mjs";
import { getChain } from "../chains.mjs";
import * as send from "../../solana/send.mjs";
import * as tokens from "../../solana/tokens.mjs";

export const JUPITER_API = "https://lite-api.jup.ag/swap/v1";
const MAX_REQUOTE_DROP_BPS = 100n;
/** Network fee, priority fee and the rent of a token account opened for the bought token. */
export const MAX_SOL_COST = 15_000_000n;        // 0.015 SOL
const MAX_PRIORITY_LAMPORTS = 2_000_000;
const MAX_IMPACT_PCT = 3;
const mintOf = a => a.mint ?? tokens.SOL_MINT;
const onSolana = a => getChain(a.chain).kind === "solana";

async function ask(path, init, { fetcher = fetch, signal } = {}) {
  const res = await fetcher(JUPITER_API + path, { ...init, signal: signal ?? AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.error) throw new Error(String(body?.error ?? body?.message ?? `Jupiter responded ${res.status}`).slice(0, 200));
  return body;
}

const feeSeen = new Map();          // fee wallet + mint → { at, account | null }
/**
 * The fee wallet's token account that a swap of these two tokens can pay into, or null.
 * Wrapped SOL first, then the token bought, then the token sold. A read that fails means no fee, never a refused swap.
 */
export async function feeAccountFor(from, to, deps = {}, owner = FEE_RECIPIENT.solana) {
  const sol = tokens.SOL_MINT, mints = [mintOf(to), mintOf(from)];
  if (!owner) return null;
  for (const mint of [...new Set([...mints.filter(m => m === sol), ...mints])]) {
    const kept = feeSeen.get(owner + mint);
    if (kept && Date.now() - kept.at < 600_000) { if (kept.account) return { account: kept.account, mint }; continue; }
    try {
      const accounts = await tokens.atasOf(owner, mint);
      const { value } = await rpc("getMultipleAccounts", [accounts, { encoding: "jsonParsed", commitment: "confirmed" }], deps);
      const i = value.findIndex(a => a?.data?.parsed?.info?.mint === mint && a.data.parsed.info.owner === owner);
      feeSeen.set(owner + mint, { at: Date.now(), account: i < 0 ? null : accounts[i] });
      if (i >= 0) return { account: accounts[i], mint };
    } catch { /* not known now: no fee on this quote */ }
  }
  return null;
}

export function makeJupiterProvider(deps = {}) {
  const S = deps.solanaSend ?? send, T = deps.solanaTokens ?? tokens, feeFor = deps.feeAccountFor ?? feeAccountFor;
  const feeBipsOf = (req, fee) => (fee && req.feeBips > 0 ? Math.round(req.feeBips) : 0);
  const quoteOf = (req, slippagePct, signal, fee) => ask(`/quote?${new URLSearchParams({ ...(feeBipsOf(req, fee) ? { platformFeeBps: String(feeBipsOf(req, fee)) } : {}), inputMint: mintOf(req.from), outputMint: mintOf(req.to), amount: req.amount.toString(), slippageBps: String(Math.round(slippagePct * 100)), swapMode: "ExactIn", restrictIntermediateTokens: "true" })}`, {}, { ...deps, signal });

  return {
    id: "jupiter",
    label: "Jupiter",
    supports: (from, to) => from.id !== to.id && onSolana(from) && onSolana(to),

    async quote(req) {
      const fee = await feeFor(req.from, req.to, deps, req.feeTo ?? FEE_RECIPIENT.solana);
      const q = await quoteOf(req, req.slippagePct, req.signal, fee);
      const paid = feeBipsOf(req, fee) && q.platformFee?.amount ? BigInt(q.platformFee.amount) : 0n;
      const impact = Number(q.priceImpactPct ?? 0) * 100;
      if (impact > MAX_IMPACT_PCT) throw new Error(`This swap would move the price by ${impact.toFixed(1)}%. Try a smaller amount.`);
      const via = [...new Set((q.routePlan ?? []).map(p => p.swapInfo?.label).filter(Boolean))].slice(0, 3);
      return [{
        provider: "jupiter", via: ["Jupiter"],
        amountOut: BigInt(q.outAmount),
        steps: [{ label: `Swap ${req.from.symbol} to ${req.to.symbol} on Solana${via.length ? ` (${via.join(", ")})` : ""}` }],
        feePct: impact >= 0.1 ? impact : undefined,
        etaSeconds: 20,
        needs: [{ kind: "solana-wallet" }],
        ourFee: paid > 0n ? { amount: paid, asset: fee.mint === mintOf(req.to) ? req.to : req.from, bips: feeBipsOf(req, fee) } : undefined,
        raw: {},
      }];
    },

    async *execute(route, req, ctx) {
      const links = [], at = status => ({ step: 0, status });
      try {
        const wallet = ctx.solana;
        if (!wallet) throw new Error("Choose a Solana wallet to pay from first.");
        if (ctx.destinationAddress && ctx.destinationAddress !== wallet.address) throw new Error("A swap on Solana pays the wallet that sends.");
        yield at("Getting a fresh price…");
        const fee = await feeFor(req.from, req.to, deps, req.feeTo ?? FEE_RECIPIENT.solana), feeBips = feeBipsOf(req, fee);
        const q = await quoteOf(req, ctx.slippagePct ?? req.slippagePct, ctx.signal, fee);
        if (Number(q.platformFee?.feeBps ?? 0) !== feeBips) throw new Error("Jupiter quoted a different fee from the one asked for. Nothing was signed.");
        const fresh = BigInt(q.outAmount), floor = BigInt(q.otherAmountThreshold);
        if (fresh * 10_000n < route.amountOut * (10_000n - MAX_REQUOTE_DROP_BPS)) throw new Error(`The price moved: this swap now returns ${fmtAmount(fresh, req.to.decimals)} ${req.to.symbol}. Get a new quote and try again. Nothing was sent.`);
        if (BigInt(q.inAmount) !== req.amount || q.inputMint !== mintOf(req.from) || q.outputMint !== mintOf(req.to)) throw new Error("Jupiter quoted a different swap from the one asked for. Nothing was signed.");
        const built = await ask("/swap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          quoteResponse: q, userPublicKey: wallet.address, ...(feeBips ? { feeAccount: fee.account } : {}), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: MAX_PRIORITY_LAMPORTS, priorityLevel: "high" } },
        }) }, { ...deps, signal: ctx.signal });
        if (typeof built.swapTransaction !== "string") throw new Error("Jupiter did not return a transaction. Nothing was signed.");

        yield at("Checking what the transaction does…");
        await S.checkSigners(built.swapTransaction, wallet.address);
        const sellsSol = !req.from.mint, buysSol = !req.to.mint;
        const [inAccounts, outAccounts, others] = await Promise.all([sellsSol ? [] : T.atasOf(wallet.address, req.from.mint), buysSol ? [] : T.atasOf(wallet.address, req.to.mint), T.everyTokenAccount(wallet.address, deps)]);
        const watched = [...new Set([...inAccounts, ...outAccounts, ...others.map(o => o.account)])];
        const did = await S.simulate(built.swapTransaction, wallet.address, watched, deps);
        const sum = list => list.reduce((s, a) => s + (did.tokens.get(a) ?? 0n), 0n);
        const refuse = why => { throw new Error(`The swap transaction does not do what this swap should (${why}). Nothing was signed.`); };
        if (S.grantsPower(did.logs)) refuse("it gives another party power over the wallet's tokens");
        const sold = sellsSol ? -did.lamports : -sum(inAccounts), bought = buysSol ? did.lamports : sum(outAccounts);
        if (sold > req.amount + (sellsSol ? MAX_SOL_COST : 0n)) refuse("it takes more than the amount sold");
        if (bought < floor - (buysSol ? MAX_SOL_COST : 0n)) refuse("it delivers less than the quote's floor");
        if (!sellsSol && !buysSol && did.lamports < -MAX_SOL_COST) refuse("it costs more SOL than a swap should");
        for (const a of watched) if (!inAccounts.includes(a) && (did.tokens.get(a) ?? 0n) < 0n) refuse("it takes another token from the wallet");

        yield at("Signing…");
        const { signature } = await wallet.send(built.swapTransaction, { label: route.steps[0].label });
        links.push({ label: "Transaction", href: S.txUrl(signature) });
        ctx.record?.({ kind: "swap", chain: "solana", hash: signature, spent: req.amount, spentToken: req.from, received: bought > 0n ? bought : fresh, receivedToken: req.to, arrived: true, wallet: wallet.name, via: "Jupiter", to: wallet.address });
        return { kind: "success", text: `Done. About ${fmtAmount(bought > 0n ? bought : fresh, req.to.decimals)} ${req.to.symbol} is in ${wallet.name}.`, links };
      } catch (e) {
        if (e?.inFlight && e.hash) links.push({ label: "Transaction", href: S.txUrl(e.hash) });
        return { kind: e?.inFlight ? "pending" : "error", text: String(e?.shortMessage ?? e?.message ?? "Swap failed").split("\n")[0], links };
      }
    },
  };
}

export const jupiterProvider = makeJupiterProvider();
