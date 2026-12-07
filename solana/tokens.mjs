/** solana/tokens.mjs — token accounts and balances of a Solana wallet. Read only. */
import { rpc, getLamports } from "./rpc.mjs";
import { TOKEN_PROGRAM, TOKEN_2022_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, SOL_MINT, tokenAccounts } from "./portfolio.mjs";

export { SOL_MINT, TOKEN_PROGRAM, TOKEN_2022_PROGRAM };
const web3 = () => import("@solana/web3.js");

/** The wallet's own (associated) token account for a mint under one token program. */
export async function ataOf(owner, mint, program = TOKEN_PROGRAM) {
  const { PublicKey } = await web3();
  return PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(program).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(ASSOCIATED_TOKEN_PROGRAM))[0].toBase58();
}
/** Both forms of it: a mint lives under one token program, and asking which costs a call. */
export const atasOf = async (owner, mint) => Promise.all([ataOf(owner, mint, TOKEN_PROGRAM), ataOf(owner, mint, TOKEN_2022_PROGRAM)]);

/** Base units of `mint` in the wallet's own token accounts (null mint: lamports). */
export async function solanaBalance(owner, mint, deps) {
  if (!mint) return getLamports(owner, deps);
  const accounts = await atasOf(owner, mint);
  const { value } = await rpc("getMultipleAccounts", [accounts, { encoding: "jsonParsed", commitment: "confirmed" }], deps);
  return value.reduce((s, a) => s + BigInt(a?.data?.parsed?.info?.tokenAmount?.amount ?? 0), 0n);
}

/** Every token account the wallet has, when the node can list them; else an empty list (the caller watches what it can). */
export async function everyTokenAccount(owner, deps) {
  try { return (await Promise.all([tokenAccounts(owner, TOKEN_PROGRAM, deps), tokenAccounts(owner, TOKEN_2022_PROGRAM, deps)])).flat(); }
  catch { return []; }
}
