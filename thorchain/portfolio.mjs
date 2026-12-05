/**
 * What one address holds on THORChain, valued in USD. Read only: plain GET requests to a public
 * THORNode and to Midgard, nothing signed. Same output shape as cosmos/portfolio.mjs.
 *
 * thor1 address: RUNE, TCY, RUJI, sTCY/sRUJI, staked TCY, Rujira stakes, node bonds,
 * liquidity positions and RUNEPool. Partly ported from toknwrks lib/thorchain/portfolio.ts.
 *
 * An address on another chain (fetchThorAssetSide): liquidity and savers positions recorded
 * under it, and TCY it can still claim.
 *
 * Only an answer that says "no record" counts as nothing. Any other failure is the chain's
 * `error`, so a short total is never taken for a complete one.
 */
export const THOR_CHAIN_ID = 931000;
// rest.cosmos.directory cut the node list short about half the time (2026-12-04); this one gave it whole
const REST = "https://gateway.liquify.com/chain/thorchain_api";
const MIDGARD = "https://gateway.liquify.com/chain/thorchain_midgard";
const DUST_USD = 0.01;
const amountOf = raw => Number(raw ?? 0) / 1e8;                // everything on THORChain has 8 decimals

const TOKENS = [{ denom: "tcy", symbol: "TCY", name: "TCY" }, { denom: "x/ruji", symbol: "RUJI", name: "Rujira" }];
const STAKING = [
  { contract: "thor1z7ejlk5wk2pxh9nfwjzkkdnrq4p2f5rjcpudltv0gh282dwfz6nq9g2cr0", bond: "TCY", receipt: "x/staking-tcy", receiptSymbol: "sTCY", revenue: "RUNE" },
  { contract: "thor13g83nn5ef4qzqeafp0508dnvkvm0zqr3sj7eefcn5umu65gqluusrml5cr", bond: "RUJI", receipt: "x/staking-x/ruji", receiptSymbol: "sRUJI", revenue: "USDC" },
];
const NO_RECORD = /doesn't exist|doesn't have any|not found: query wasm/i;
const message = e => String(e?.message ?? e).split("\n")[0].slice(0, 140);

/** The JSON answer, or null when it says there is no record. */
async function read(fetcher, url, ms = 20_000) {
  const r = await fetcher(url, { signal: AbortSignal.timeout(ms) });
  if (r.ok) return r.json();
  const body = await (r.text?.() ?? Promise.resolve("")).catch(() => "");
  if (NO_RECORD.test(body) || (r.status === 404 && url.startsWith(MIDGARD + "/"))) return null;
  throw new Error(`HTTP ${r.status}`);
}
const smart = (contract, query) => `${REST}/cosmwasm/wasm/v1/contract/${contract}/smart/${Buffer.from(JSON.stringify(query)).toString("base64")}`;

// The node list is over a megabyte: kept five minutes
let nodes = { at: 0, list: null };
export const _clearThorCache = () => { nodes = { at: 0, list: null }; };
async function nodeList(fetcher, now) {
  if (nodes.list && now - nodes.at < 300_000) return nodes.list;
  // Over a megabyte, and the public node sometimes cuts it off: one more try
  const url = `${REST}/thorchain/nodes`;
  const list = await read(fetcher, url, 40_000).catch(() => read(fetcher, url, 40_000));
  if (!Array.isArray(list)) throw new Error("no node list");
  nodes = { at: now, list };
  return list;
}

async function getPrices(fetcher) {
  const [network, pools] = await Promise.all([read(fetcher, `${REST}/thorchain/network`), read(fetcher, `${REST}/thorchain/pools`)]);
  const byAsset = new Map((pools ?? []).map(p => [p.asset, amountOf(p.asset_tor_price)]));
  const out = new Map([["RUNE", amountOf(network?.rune_price_in_tor)], ["TCY", byAsset.get("THOR.TCY")], ["RUJI", byAsset.get("THOR.RUJI")], ["USDC", 1]]);
  return { of: symbol => out.get(symbol) || null, asset: a => byAsset.get(a) || null };
}

const ticker = asset => asset.split(".").pop().split("-")[0];
const value = (amount, price) => (price != null ? amount * price : null);
const part = (symbol, amount, price) => ({ symbol, amount, usdValue: amount === 0 ? 0 : value(amount, price) });
const sumParts = parts => parts.some(p => p.usdValue === null) ? null : parts.reduce((s, p) => s + p.usdValue, 0);
const base = { chainId: THOR_CHAIN_ID, contract: null, manual: false };
// `solo`: not to be added together with other holdings of the same symbol
const staked = (id, symbol, name, amount, price, extra = {}) =>
  ({ ...base, id: `${THOR_CHAIN_ID}:${id}`, kind: "staked", solo: true, symbol, name, amount, priceUsd: price, usdValue: value(amount, price), ...extra });

/** Liquidity positions Midgard lists for an address, valued by THORNode. */
async function liquidity(address, { fetcher, prices }) {
  const member = await read(fetcher, `${MIDGARD}/v2/member/${address}`);
  const found = await Promise.all((member?.pools ?? []).map(async m => {
    const key = m.runeAddress || m.assetAddress;
    const p = await read(fetcher, `${REST}/thorchain/pool/${m.pool}/liquidity_provider/${key}`);
    if (!p) return null;
    const rune = amountOf(p.rune_redeem_value) + amountOf(p.pending_rune);
    const asset = amountOf(p.asset_redeem_value) + amountOf(p.pending_asset);
    if (!(rune > 0) && !(asset > 0)) return null;
    const parts = [part(ticker(m.pool), asset, prices.asset(m.pool)), part("RUNE", rune, prices.of("RUNE"))].filter(x => x.amount > 0);
    const pending = Number(p.pending_rune) > 0 || Number(p.pending_asset) > 0;
    return {
      ...base, id: `${THOR_CHAIN_ID}:lp:${m.pool}:${key.toLowerCase()}`, kind: "lp-thor", symbol: `${ticker(m.pool)}/RUNE`,
      name: `THORChain pool ${m.pool.split("-")[0]}`, amount: null, priceUsd: null, usdValue: sumParts(parts), parts,
      note: pending ? "Part is still waiting for its other side" : undefined,
    };
  }));
  return found.filter(Boolean);
}

async function savers(address, { fetcher, prices }) {
  const saver = await read(fetcher, `${MIDGARD}/v2/saver/${address}`);
  const found = await Promise.all((saver?.pools ?? []).map(async s => {
    const p = await read(fetcher, `${REST}/thorchain/pool/${s.pool}/saver/${s.assetAddress}`);
    const amount = amountOf(p?.asset_redeem_value);
    return amount > 0 ? staked(`saver:${s.pool}:${s.assetAddress.toLowerCase()}`, ticker(s.pool), `Savers ${s.pool.split("-")[0]}`, amount, prices.asset(s.pool)) : null;
  }));
  return found.filter(Boolean);
}

async function tcyClaim(address, { fetcher, prices }) {
  const claim = await read(fetcher, `${REST}/thorchain/tcy_claimer/${address}`);
  const amount = (claim?.tcy_claimer ?? []).reduce((s, c) => s + amountOf(c.amount), 0);
  return amount > 0 ? [{ ...staked(`claim:${address.toLowerCase()}`, "TCY", "TCY not yet claimed", amount, prices.of("TCY")), kind: "token" }] : [];
}

/** Runs each reading; those that fail are named in `failed` and the rest still count. */
async function gather(readings) {
  const failed = [];
  const lists = await Promise.all(Object.entries(readings).map(([label, work]) =>
    work().catch(e => { failed.push(`${label}: ${message(e)}`); return []; })));
  return { holdings: lists.flat(), failed };
}

function result(address, holdings, { failed = [], unpricedHidden = 0 } = {}) {
  const kept = holdings.filter(h => h.usdValue === null || h.usdValue >= DUST_USD).sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1));
  const totalUsd = kept.reduce((s, h) => s + (h.usdValue ?? 0), 0);
  const chain = {
    chainId: THOR_CHAIN_ID, address, holdings: kept, totalUsd, dustHidden: holdings.length - kept.length, unpricedHidden,
    warnings: unpricedHidden ? [`${unpricedHidden} other token${unpricedHidden === 1 ? "" : "s"} not shown`] : [],
    ...(failed.length ? { error: failed.join("; ") } : {}),
  };
  return { address, chains: [chain], totalUsd };
}

export async function fetchThorchainPortfolio(address, { fetcher = fetch, now = Date.now() } = {}) {
  let prices, bank;
  try {
    [prices, bank] = await Promise.all([getPrices(fetcher), read(fetcher, `${REST}/cosmos/bank/v1beta1/balances/${address}?pagination.limit=500`)]);
  } catch (e) { return result(address, [], { failed: [message(e)] }); }
  const balances = new Map((bank?.balances ?? []).map(b => [b.denom, b.amount]));
  const ctx = { fetcher, prices };
  const known = new Set(["rune", ...TOKENS.map(t => t.denom), ...STAKING.map(s => s.receipt)]);

  const wallet = [];
  const rune = amountOf(balances.get("rune"));
  if (rune > 0) wallet.push({ ...base, id: `${THOR_CHAIN_ID}:native`, kind: "native", symbol: "RUNE", name: "RUNE in wallet", amount: rune, priceUsd: prices.of("RUNE"), usdValue: value(rune, prices.of("RUNE")) });
  for (const t of TOKENS) {
    const amount = amountOf(balances.get(t.denom));
    if (amount > 0) wallet.push({ ...base, id: `${THOR_CHAIN_ID}:token:${t.denom}`, kind: "token", symbol: t.symbol, name: t.name, amount, priceUsd: prices.of(t.symbol), usdValue: value(amount, prices.of(t.symbol)) });
  }

  const { holdings, failed } = await gather({
    "liquidity": () => liquidity(address, ctx),
    "RUNEPool": async () => {
      const p = await read(fetcher, `${REST}/thorchain/rune_provider/${address}`);
      const amount = amountOf(p?.value);
      return amount > 0 ? [staked("runepool", "RUNE", "RUNEPool", amount, prices.of("RUNE"))] : [];
    },
    "staked TCY": async () => {
      const amount = amountOf((await read(fetcher, `${REST}/thorchain/tcy_staker/${address}`))?.amount);
      return amount > 0 ? [staked("tcy", "TCY", "Staked TCY", amount, prices.of("TCY"))] : [];
    },
    "node bonds": async () => (await nodeList(fetcher, now)).flatMap(node => {
      const bond = (node.bond_providers?.providers ?? []).filter(p => p.bond_address === address).reduce((s, p) => s + amountOf(p.bond), 0);
      return bond > 0 ? [{ ...staked(`bonded:${node.node_address}`, "RUNE", `Bonded to node …${node.node_address.slice(-4)}`, bond, prices.of("RUNE"), { note: `Node ${node.status}` }), kind: "bonded" }] : [];
    }),
    ...Object.fromEntries(STAKING.map(pool => [pool.receiptSymbol, async () => {
      const out = [];
      const receipts = amountOf(balances.get(pool.receipt));
      if (receipts > 0) {
        const status = (await read(fetcher, smart(pool.contract, { status: {} })))?.data;
        const shares = Number(status?.liquid_bond_shares ?? 0);
        if (!(shares > 0)) throw new Error("no exchange rate");
        const underlying = receipts * Number(status.liquid_bond_size) / shares;
        const usd = value(underlying, prices.of(pool.bond));
        out.push(staked(pool.receipt, pool.receiptSymbol, `Liquid staked ${pool.bond}`, receipts, usd === null ? null : usd / receipts,
          { usdValue: usd, parts: [part(pool.bond, underlying, prices.of(pool.bond))] }));
      }
      const account = (await read(fetcher, smart(pool.contract, { account: { addr: address } })))?.data;
      const bonded = amountOf(account?.bonded), revenue = amountOf(account?.pending_revenue);
      if (bonded > 0 || revenue > 0) {
        const parts = [part(pool.bond, bonded, prices.of(pool.bond))];
        if (revenue > 0) parts.push(part(`${pool.revenue} rewards`, revenue, prices.of(pool.revenue)));
        out.push(staked(pool.contract, pool.bond, `Staked ${pool.bond} (Rujira)`, bonded, prices.of(pool.bond), { usdValue: sumParts(parts), parts: revenue > 0 ? parts : undefined }));
      }
      return out;
    }])),
  });
  return result(address, [...wallet, ...holdings], { failed, unpricedHidden: [...balances.keys()].filter(d => !known.has(d)).length });
}

/** Positions THORChain records under an address of another chain (here: an EVM address). */
export async function fetchThorAssetSide(address, { fetcher = fetch } = {}) {
  const l1 = address.toLowerCase();
  let prices;
  try { prices = await getPrices(fetcher); }
  catch (e) { return result(l1, [], { failed: [message(e)] }); }
  const ctx = { fetcher, prices };
  const { holdings, failed } = await gather({
    "liquidity": () => liquidity(l1, ctx),
    "savers": () => savers(l1, ctx),
    "TCY claim": () => tcyClaim(l1, ctx),
  });
  return result(l1, holdings, { failed });
}
