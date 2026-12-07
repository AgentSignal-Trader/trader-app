/**
 * solana/portfolio.mjs — what one Solana address holds, valued in dollars, in the shape of
 * evm/portfolio.mjs. Ported from toknwrks lib/solana/portfolio.ts. Read only.
 *
 *   SOL in the wallet
 *   SPL tokens (Token and Token-2022 programs)
 *   SOL in native stake accounts the address can withdraw from
 *   Raydium concentrated positions (raydium/positions.mjs), when a reader is passed in
 *
 * Token accounts and stake accounts are indexed lookups: they need Alchemy (ALCHEMY_API_KEY with
 * Solana switched on). Without it only SOL and the Swap page's Solana tokens are checked, and the
 * chain says so. Prices: DefiLlama by mint; a token with no confident price is left out and
 * counted in `unpricedHidden` (the spam filter, as on EVM).
 * A failed read is the chain's `error`, never an empty balance.
 */
import { SOL_CHAIN_ID } from "./address.mjs";
import { rpc, indexed } from "./rpc.mjs";

export const DUST_USD = 0.01;
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const STAKE_PROGRAM = "Stake11111111111111111111111111111111111111";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
const STAKE_WITHDRAWER_OFFSET = 44, MIN_CONFIDENCE = 0.5, LLAMA_CHUNK = 60;
const message = e => String(e?.message ?? e).split("\n")[0].slice(0, 140);

/** Every token account the owner has under one token program: [{ mint, amount, raw, decimals, account }]. */
export async function tokenAccounts(owner, programId, deps) {
  const { value } = await rpc("getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }], deps);
  return value.map(v => { const i = v.account.data.parsed.info; return { account: v.pubkey, mint: i.mint, amount: i.tokenAmount.uiAmount ?? 0, raw: i.tokenAmount.amount, decimals: i.tokenAmount.decimals }; });
}

/** Without indexed lookups: the Swap page's Solana tokens, by derived token account. */
async function knownTokenAccounts(owner, deps) {
  const { ASSETS } = await import("../swap/assets.mjs");
  const mints = [...new Set(ASSETS.filter(a => a.chain === "solana" && a.mint).map(a => a.mint))];
  if (!mints.length) return [];
  const { PublicKey } = await import("@solana/web3.js");
  const ownerKey = new PublicKey(owner);
  const accounts = mints.map(mint => PublicKey.findProgramAddressSync([ownerKey.toBuffer(), new PublicKey(TOKEN_PROGRAM).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(ASSOCIATED_TOKEN_PROGRAM))[0].toBase58());
  const { value } = await rpc("getMultipleAccounts", [accounts, { encoding: "jsonParsed", commitment: "confirmed" }], deps);
  return value.flatMap((account, i) => { const amount = account?.data?.parsed?.info?.tokenAmount?.uiAmount; return amount ? [{ mint: mints[i], amount }] : []; });
}

async function stakeAccounts(owner, deps) {
  const accounts = await rpc("getProgramAccounts", [STAKE_PROGRAM, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 }, filters: [{ memcmp: { offset: STAKE_WITHDRAWER_OFFSET, bytes: owner } }] }], deps);
  return { lamports: accounts.reduce((s, a) => s + a.account.lamports, 0), count: accounts.length };
}

/** DefiLlama prices by mint: Map(mint → { price, symbol, decimals }). A mint with no confident price is left out. */
export async function solanaPrices(mints, { fetcher = fetch } = {}) {
  const out = new Map(), want = [...new Set(mints)];
  const groups = [];
  for (let i = 0; i < want.length; i += LLAMA_CHUNK) groups.push(want.slice(i, i + LLAMA_CHUNK));
  await Promise.all(groups.map(async group => {
    try {
      const res = await fetcher(`https://coins.llama.fi/prices/current/${group.map(m => `solana:${m}`).join(",")}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return;
      for (const [key, coin] of Object.entries((await res.json()).coins ?? {})) {
        if (typeof coin.price !== "number" || !(coin.price > 0) || (coin.confidence ?? 0) < MIN_CONFIDENCE) continue;
        out.set(key.slice(key.indexOf(":") + 1), coin);
      }
    } catch { /* this group stays unpriced */ }
  }));
  return out;
}
/** DefiLlama writes symbols in any case ("usdc"); an all-lowercase one is a ticker written small. */
export const tidySymbol = (mint, raw) => (mint === SOL_MINT ? "WSOL" : !raw ? `${mint.slice(0, 4)}…` : raw === raw.toLowerCase() ? raw.toUpperCase() : raw);

export async function fetchSolanaPortfolio(address, deps = {}) {
  const env = deps.env ?? process.env, hasIndex = deps.indexed ?? indexed(env);
  const chain = { chainId: SOL_CHAIN_ID, address, holdings: [], totalUsd: 0, dustHidden: 0, unpricedHidden: 0, warnings: [] };
  try {
    const warnings = chain.warnings;
    // SOL itself must load; the rest degrades to a warning
    const balance = rpc("getBalance", [address, { commitment: "confirmed" }], deps).then(r => r.value);
    const tokens = (hasIndex ? Promise.all([tokenAccounts(address, TOKEN_PROGRAM, deps), tokenAccounts(address, TOKEN_2022_PROGRAM, deps)]).then(l => l.flat()) : Promise.reject(new Error("no indexed RPC")))
      .catch(async () => { warnings.push("only SOL and the tokens on the Swap page could be checked; other tokens are not listed"); return knownTokenAccounts(address, deps).catch(() => []); });
    const staked = hasIndex ? stakeAccounts(address, deps).catch(() => { warnings.push("staked SOL could not be checked"); return { lamports: 0, count: 0 }; }) : Promise.resolve({ lamports: 0, count: 0 });
    const [lamports, held, stake] = await Promise.all([balance, tokens, staked]);

    let positions = [];
    if (deps.positions !== null) {
      try { positions = await (deps.positions ?? (async a => (await import("../raydium/positions.mjs")).raydiumHoldings(a, deps)))(address); }
      catch (e) { chain.error = `pool positions: ${message(e)}`; }
    }
    // A position is held as a one-off token (its NFT): that is not a token to list
    const nfts = new Set(positions.map(p => p.nftMint));
    const byMint = new Map();
    for (const t of held) if (t.amount > 0 && !nfts.has(t.mint)) byMint.set(t.mint, (byMint.get(t.mint) ?? 0) + t.amount);
    const priced = await solanaPrices([SOL_MINT, ...byMint.keys()], deps);
    const solPrice = priced.get(SOL_MINT)?.price ?? null;

    const base = { chainId: SOL_CHAIN_ID, manual: false };
    const holdings = [...positions];
    const sol = lamports / 1e9;
    if (sol > 0) holdings.push({ ...base, id: `${SOL_CHAIN_ID}:native`, kind: "native", contract: null, symbol: "SOL", name: "SOL in wallet", amount: sol, priceUsd: solPrice, usdValue: solPrice !== null ? sol * solPrice : null });
    const stakedSol = stake.lamports / 1e9;
    if (stakedSol > 0) holdings.push({ ...base, id: `${SOL_CHAIN_ID}:staked`, kind: "staked", contract: null, symbol: "SOL", name: "Staked SOL", amount: stakedSol, priceUsd: solPrice, usdValue: solPrice !== null ? stakedSol * solPrice : null, note: `${stake.count} stake account${stake.count === 1 ? "" : "s"}` });
    let unpriced = 0;
    for (const [mint, amount] of byMint) {
      const coin = priced.get(mint);
      if (!coin) { unpriced++; continue; }
      const symbol = tidySymbol(mint, coin.symbol);
      holdings.push({ ...base, id: `${SOL_CHAIN_ID}:token:${mint}`, kind: "token", contract: mint, symbol, name: symbol, amount, priceUsd: coin.price, usdValue: amount * coin.price });
    }
    const kept = holdings.filter(h => h.usdValue === null || h.usdValue >= DUST_USD);
    kept.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1));
    chain.holdings = kept;
    chain.totalUsd = kept.reduce((s, h) => s + (h.usdValue ?? 0), 0);
    chain.dustHidden = holdings.length - kept.length;
    chain.unpricedHidden = unpriced;
  } catch (e) { chain.error = message(e); }
  return { address, chains: [chain], totalUsd: chain.totalUsd };
}
