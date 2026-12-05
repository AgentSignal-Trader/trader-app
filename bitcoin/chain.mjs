/**
 * bitcoin/chain.mjs — the little the app needs from the Bitcoin chain: what an address holds, its
 * spendable coins, a current fee rate, a way to broadcast, and an address's recent transactions.
 * Read from mempool.space, with blockstream.info (the same Esplora API) as the fallback. No key.
 * Ported from toknwrks lib/bitcoin/chain-api.ts.
 *
 * These services see the address asked about.
 */
const BASES = ["https://mempool.space/api", "https://blockstream.info/api"];

export class BitcoinApiError extends Error { constructor(message, status) { super(message); this.status = status; } }

async function each(run, { fetcher = fetch } = {}) {
  let last;
  for (const base of BASES) {
    try { return await run(base, fetcher); } catch (e) { if (e instanceof BitcoinApiError) throw e; last = e; }
  }
  throw new BitcoinApiError(`The Bitcoin network could not be reached (${String(last?.message ?? last).slice(0, 80)}).`, 502);
}
const get = async (fetcher, url) => {
  const res = await fetcher(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

/** → [{ txid, vout, value, confirmed }] */
export const getUtxos = (address, deps) => each(async (base, fetcher) => {
  const rows = await get(fetcher, `${base}/address/${address}/utxo`);
  if (!Array.isArray(rows)) throw new Error("unexpected answer");
  return rows.map(r => ({ txid: String(r.txid), vout: Number(r.vout), value: Number(r.value), confirmed: r.status?.confirmed === true }))
    .filter(u => /^[0-9a-f]{64}$/.test(u.txid) && Number.isSafeInteger(u.vout) && Number.isSafeInteger(u.value) && u.value > 0);
}, deps);

/** What an address holds, in satoshis. `pending` is the net of payments not yet in a block, and can be negative. */
export const getBalance = (address, deps) => each(async (base, fetcher) => {
  const data = await get(fetcher, `${base}/address/${address}`);
  const net = s => Number(s?.funded_txo_sum) - Number(s?.spent_txo_sum);
  const confirmed = net(data?.chain_stats), pending = net(data?.mempool_stats);
  if (!Number.isSafeInteger(confirmed) || confirmed < 0 || !Number.isSafeInteger(pending)) throw new Error("unexpected balance shape");
  return { confirmed, pending };
}, deps);

/** Satoshis per virtual byte for confirmation in the next block or two. */
export const getFeeRate = deps => each(async (base, fetcher) => {
  const rate = base.includes("mempool.space") ? Number((await get(fetcher, `${base}/v1/fees/recommended`)).fastestFee) : Number((await get(fetcher, `${base}/fee-estimates`))["2"]);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("no fee rate");
  return Math.ceil(rate);
}, deps);

/** Broadcasts a signed transaction; resolves to its txid. A rejection by the network is reported as it is. */
export const broadcast = (hex, deps) => each(async (base, fetcher) => {
  const res = await fetcher(`${base}/tx`, { method: "POST", body: hex, signal: AbortSignal.timeout(15_000) });
  const text = (await res.text()).trim();
  if (res.ok && /^[0-9a-f]{64}$/.test(text)) return text;
  if (res.status === 400) throw new BitcoinApiError(`The Bitcoin network rejected the transaction: ${text.slice(0, 200)}`, 400);
  throw new Error(`broadcast: HTTP ${res.status}`);
}, deps);

/** An address's newest transactions, unconfirmed first. → [{ txid, confirmed, outputs: [{ address, value }] }] */
export const recentTxs = (address, deps) => each(async (base, fetcher) => {
  const rows = await get(fetcher, `${base}/address/${address}/txs`);
  if (!Array.isArray(rows)) throw new Error("unexpected answer");
  return rows.map(t => ({ txid: String(t.txid), confirmed: t.status?.confirmed === true, outputs: (t.vout ?? []).map(o => ({ address: o.scriptpubkey_address ?? null, value: Number(o.value) })) }));
}, deps);
