/**
 * solana/rpc.mjs — Solana JSON-RPC by plain fetch.
 *
 * Indexed lookups (an owner's token accounts, program accounts) are refused by the public node,
 * so with ALCHEMY_API_KEY (Solana switched on for that app) calls go to Alchemy first and fall
 * back to the public node. `indexed()` says whether the indexed lookups can be expected to work.
 */
export const PUBLIC_RPC = "https://solana-rpc.publicnode.com";
export const EXPLORER_TX = "https://solscan.io/tx/";
const alchemy = env => (env.ALCHEMY_API_KEY ? `https://solana-mainnet.g.alchemy.com/v2/${env.ALCHEMY_API_KEY}` : null);
export const indexed = (env = process.env) => !!alchemy(env);
export const rpcUrls = (env = process.env) => [alchemy(env), PUBLIC_RPC].filter(Boolean);

export class SolanaRpcError extends Error { constructor(message, data) { super(message); this.data = data; } }

async function call(url, method, params, fetcher, ms) {
  const res = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(ms) });
  const json = await res.json().catch(() => null);
  // The node answered and refused: that is the answer, another node would say the same
  if (json?.error) throw new SolanaRpcError(String(json.error.message ?? "Solana RPC error").slice(0, 300), json.error.data);
  if (!res.ok || !json) throw new Error(`Solana RPC responded ${res.status}`);
  return json.result;
}

/** One call. A node that cannot be reached is skipped for the next; a refusal by the node is thrown. `only: "public"` skips Alchemy. */
export async function rpc(method, params = [], { fetcher = fetch, env = process.env, ms = 20_000, only = null } = {}) {
  const urls = only === "public" ? [PUBLIC_RPC] : rpcUrls(env);
  let last;
  for (const [i, url] of urls.entries()) {
    try { return await call(url, method, params, fetcher, ms); }
    catch (e) { last = e; if (e instanceof SolanaRpcError && i === urls.length - 1) throw e; }
  }
  throw last;
}

export const getLamports = async (owner, deps) => BigInt((await rpc("getBalance", [owner, { commitment: "confirmed" }], deps)).value);
export const latestBlockhash = async deps => (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }], deps)).value;

/**
 * Waits for a sent transaction. "timeout" means it was not seen in time, which is not proof it
 * failed: a transaction can still land until its blockhash expires.
 */
export async function confirmSignature(signature, { timeoutMs = 90_000, pollMs = 2000, ...deps } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = (await rpc("getSignatureStatuses", [[signature], { searchTransactionHistory: false }], deps)).value[0];
      if (status?.err) return "failed";
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return "confirmed";
    } catch { /* a passing RPC error: keep asking */ }
    await new Promise(r => setTimeout(r, pollMs));
  }
  return "timeout";
}

/** Hands a signed transaction (base64) to the network. → its signature (base58). */
export const sendRaw = (base64, deps) => rpc("sendTransaction", [base64, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 5 }], deps);
