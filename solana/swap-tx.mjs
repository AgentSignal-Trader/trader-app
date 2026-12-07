/**
 * solana/swap-tx.mjs — checks a Solana transaction built by SwapKit before it is signed.
 * Ported from toknwrks lib/solana/swap-tx.ts.
 *
 * A cross-chain swap that starts on Solana is a payment of the sold asset to the route's address,
 * so the transaction may contain exactly that and nothing else:
 *   SOL    one System transfer of the quoted lamports, wallet → target
 *   token  one Token `TransferChecked` of the quoted amount of the sold mint, signed by the
 *          wallet, into the target's associated token account, optionally preceded by the
 *          instruction that opens that account
 * plus Compute Budget and Memo instructions (THORChain carries the swap in a memo).
 * Anything else is refused rather than guessed at.
 */
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const MEMO_PROGRAMS = ["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"];

const fail = why => { throw new Error(`The swap transaction does not match this swap (${why}). Nothing was signed.`); };
const u64le = (data, offset) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(data[offset + i]); return v; };

/** want: { owner, target, mint? (undefined when selling SOL), amount (bigint), decimals }. Throws unless the transaction is that payment. */
export async function checkSwapTransaction(base64, want) {
  const { PublicKey, VersionedTransaction } = await import("@solana/web3.js");
  let tx;
  try { tx = VersionedTransaction.deserialize(Buffer.from(String(base64), "base64")); } catch { return fail("it could not be read"); }
  const { message } = tx;
  // With no lookup tables every account is named in the message, so every instruction can be read in full
  if (message.addressTableLookups.length > 0) fail("it uses address lookup tables");
  const keys = message.staticAccountKeys.map(k => k.toBase58());
  if (message.header.numRequiredSignatures !== 1 || keys[0] !== want.owner) fail("the wallet is not its only signer");
  if (want.target === want.owner) fail("it pays the wallet itself");
  const targetTokenAccount = want.mint
    ? PublicKey.findProgramAddressSync([new PublicKey(want.target).toBuffer(), new PublicKey(TOKEN_PROGRAM).toBuffer(), new PublicKey(want.mint).toBuffer()], new PublicKey(ASSOCIATED_TOKEN_PROGRAM))[0].toBase58()
    : undefined;

  let payments = 0;
  for (const ix of message.compiledInstructions) {
    const program = keys[ix.programIdIndex], accounts = ix.accountKeyIndexes.map(i => keys[i]), data = ix.data;
    if (program === COMPUTE_BUDGET_PROGRAM) continue;
    // A memo moves nothing. A signed memo would list signer accounts; none is expected.
    if (MEMO_PROGRAMS.includes(program) && accounts.length === 0) continue;
    if (program === SYSTEM_PROGRAM && !want.mint) {
      // Transfer: u32 instruction index 2, then u64 lamports
      const ok = data.length === 12 && data[0] === 2 && data[1] === 0 && data[2] === 0 && data[3] === 0
        && accounts.length === 2 && accounts[0] === want.owner && accounts[1] === want.target && u64le(data, 4) === want.amount;
      if (!ok) fail("unexpected SOL transfer");
      payments++; continue;
    }
    if (program === ASSOCIATED_TOKEN_PROGRAM && want.mint) {
      // Create (no data or 0) or CreateIdempotent (1): payer, new account, its owner, mint, system, token
      const ok = (data.length === 0 || (data.length === 1 && data[0] <= 1)) && accounts.length === 6 && accounts[0] === want.owner && accounts[1] === targetTokenAccount
        && accounts[2] === want.target && accounts[3] === want.mint && accounts[4] === SYSTEM_PROGRAM && accounts[5] === TOKEN_PROGRAM;
      if (!ok) fail("unexpected token account instruction");
      continue;
    }
    if (program === TOKEN_PROGRAM && want.mint) {
      // TransferChecked (12): u64 amount, u8 decimals; accounts source, mint, destination, authority
      const ok = data.length === 10 && data[0] === 12 && accounts.length === 4 && accounts[1] === want.mint && accounts[2] === targetTokenAccount
        && accounts[3] === want.owner && u64le(data, 1) === want.amount && data[9] === want.decimals;
      if (!ok) fail("unexpected token transfer");
      payments++; continue;
    }
    fail(`unexpected program ${program}`);
  }
  if (payments !== 1) fail(payments === 0 ? "it pays nothing" : "it pays more than once");
  return true;
}
