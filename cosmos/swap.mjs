/**
 * Swapping a token on Osmosis into USDC. The step that turns a Cosmos holding
 * into dollars.
 *
 * What comes out is Noble USDC (the USDC issued on the Noble chain, as it sits
 * on Osmosis), not one of the wrapped versions. Before anything is signed,
 * Osmosis itself must say that this token is `uusdc` and arrived through a
 * channel whose other end is the Noble chain.
 *
 * The route and the expected amount come from Osmosis' own router (SQS). The
 * transaction carries a floor: if the swap would return less than the quote
 * minus SLIPPAGE, the chain refuses it and nothing changes hands. A quote
 * that already moves the price by more than MAX_PRICE_IMPACT is refused here.
 *
 * The fee is paid in OSMO when the wallet holds enough. When it does not, and
 * the token being sold is one Osmosis accepts for fees (ATOM, USDC and others),
 * the fee is taken from that token, so a wallet that has just received ATOM
 * and holds no OSMO can still swap.
 */
import { BinaryWriter } from "cosmjs-types/binary";
import { TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { OSMOSIS } from "./chains.mjs";
import { osmosisPrices } from "./portfolio.mjs";
import { estimate, signAndSend } from "./tx.mjs";
import { toUnits, fromUnits } from "./ibc.mjs";

export const USDC = { denom: "ibc/498A0751C798A0D9A389AA3691123DADA57DAA4FE165D5C75894505B876BA6E4", symbol: "USDC", decimals: 6, baseDenom: "uusdc", homeChainId: "noble-1" };
export const SLIPPAGE = 0.01;
export const MAX_PRICE_IMPACT = 0.03;
const SQS = "https://sqs.osmosis.zone";
const ASSET_LIST = "https://raw.githubusercontent.com/osmosis-labs/assetlists/main/osmosis-1/generated/frontend/assetlist.json";
const message = e => String(e?.message ?? e).split("\n")[0].slice(0, 200);

async function getJson(fetcher, url) {
  const r = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) {
    const body = await r.json().catch(() => null);
    throw new Error(body?.message ? String(body.message) : `HTTP ${r.status}`);
  }
  return r.json();
}

/** Osmosis must say the USDC we buy is Noble's own. */
export async function verifyUsdc({ fetcher = fetch } = {}) {
  const trace = (await getJson(fetcher, `${OSMOSIS.rest}/ibc/apps/transfer/v1/denom_traces/${USDC.denom.replace(/^ibc\//, "")}`))?.denom_trace;
  const channel = /^transfer\/(channel-\d+)$/.exec(trace?.path ?? "")?.[1];
  if (!channel || trace.base_denom !== USDC.baseDenom) throw new Error("Osmosis does not show the USDC token as Noble USDC. Nothing was signed.");
  const client = await getJson(fetcher, `${OSMOSIS.rest}/ibc/core/channel/v1/channels/${channel}/ports/transfer/client_state`);
  if (client?.identified_client_state?.client_state?.chain_id !== USDC.homeChainId) throw new Error("The USDC token on Osmosis does not come from the Noble chain. Nothing was signed.");
  return { channel };
}

/** osmosis.poolmanager.v1beta1.MsgSwapExactAmountIn, written field by field (cosmjs-types does not carry Osmosis' messages). */
export function swapMessage({ sender, pools, tokenIn, minOut }) {
  const w = BinaryWriter.create();
  w.uint32(10).string(sender);                                              // 1: sender
  for (const p of pools) {                                                  // 2: routes, in order
    const r = BinaryWriter.create();
    r.uint32(8).uint64(BigInt(p.poolId));                                   //   1: pool_id
    r.uint32(18).string(p.tokenOutDenom);                                   //   2: token_out_denom
    w.uint32(18).bytes(r.finish());
  }
  const coin = BinaryWriter.create();                                       // 3: token_in
  coin.uint32(10).string(tokenIn.denom);
  coin.uint32(18).string(String(tokenIn.amount));
  w.uint32(26).bytes(coin.finish());
  w.uint32(34).string(String(minOut));                                      // 4: token_out_min_amount
  return { typeUrl: "/osmosis.poolmanager.v1beta1.MsgSwapExactAmountIn", value: w.finish() };
}

async function quote(fetcher, denom, units) {
  let q;
  try { q = await getJson(fetcher, `${SQS}/router/quote?tokenIn=${units}${encodeURIComponent(denom)}&tokenOutDenom=${encodeURIComponent(USDC.denom)}&singleRoute=true`); }
  catch (e) { throw new Error(`Osmosis has no route from this token to USDC (${message(e)}).`); }
  const routes = q?.route ?? [];
  if (routes.length !== 1 || !routes[0].pools?.length) throw new Error("Osmosis did not return a single route to USDC.");
  const pools = routes[0].pools.map(p => ({ poolId: p.id, tokenOutDenom: p.token_out_denom }));
  if (pools.at(-1).tokenOutDenom !== USDC.denom) throw new Error("The route Osmosis returned does not end in USDC.");
  const out = BigInt(q.amount_out ?? "0");
  if (out <= 0n) throw new Error("Osmosis quoted nothing for this amount.");
  const impact = q.price_impact_unknown ? null : Math.abs(Number(q.price_impact));
  return { pools, out, impact };
}

const balanceOf = (fetcher, address, denom) =>
  getJson(fetcher, `${OSMOSIS.rest}/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(denom)}`).then(d => BigInt(d?.balance?.amount ?? "0"));

// What the token is called and how many decimals it has, from Osmosis' own list
async function tokenInfo(fetcher, denom) {
  if (denom === OSMOSIS.denom) return { symbol: OSMOSIS.symbol, decimals: OSMOSIS.decimals };
  const list = await getJson(fetcher, ASSET_LIST);
  const a = (list.assets ?? []).find(x => x.coinMinimalDenom === denom);
  if (!a) throw new Error("This token is not on Osmosis' list, so the app cannot tell its decimals. Not swapped.");
  return { symbol: a.symbol, decimals: a.decimals };
}

// Paying the fee in the token being sold: Osmosis' current base fee, doubled for headroom, converted at the
// rate Osmosis itself uses for that token. Null when Osmosis does not take fees in it.
async function feeInToken(fetcher, denom, info, priceUsd) {
  const tokens = (await getJson(fetcher, `${OSMOSIS.rest}/osmosis/txfees/v1beta1/fee_tokens`))?.fee_tokens ?? [];
  if (!tokens.some(t => t.denom === denom)) return null;
  // Without a dollar price the $2 fee limit could not be applied to a fee paid in this token: not offered
  if (priceUsd == null) return null;
  const [base, spot] = await Promise.all([
    getJson(fetcher, `${OSMOSIS.rest}/osmosis/txfees/v1beta1/cur_eip_base_fee`).then(d => Number(d?.base_fee)),
    getJson(fetcher, `${OSMOSIS.rest}/osmosis/txfees/v1beta1/spot_price_by_denom?denom=${encodeURIComponent(denom)}`).then(d => Number(d?.spot_price)),
  ]);
  if (!(base > 0) || !(spot > 0)) return null;
  return { denom, decimals: info.decimals, symbol: info.symbol, priceUsd, gasPrice: async () => (base * 2) / spot };   // uosmo per gas ÷ uosmo per unit of the token
}

async function plan(signer, { denom, amount }, { fetcher }) {
  if (signer.chain !== OSMOSIS) throw new Error("Swaps happen on Osmosis. Move the token there first.");
  if (denom === USDC.denom) throw new Error("That is already USDC.");
  await verifyUsdc({ fetcher });
  const info = await tokenInfo(fetcher, denom);
  const [have, osmoHave, prices] = await Promise.all([
    balanceOf(fetcher, signer.address, denom),
    balanceOf(fetcher, signer.address, OSMOSIS.denom),
    osmosisPrices([denom, OSMOSIS.denom], { fetcher }),
  ]);
  if (have === 0n) throw new Error(`No ${info.symbol} on Osmosis to swap.`);
  const wantMax = String(amount).trim().toLowerCase() === "max";
  let units = wantMax ? have : toUnits(amount, info.decimals);
  if (units <= 0n) throw new Error("Enter an amount above zero.");
  if (units > have) throw new Error(`Only ${fromUnits(have, info.decimals)} ${info.symbol} is there.`);

  // Gas is learned from a stand-in swap with no floor, on an amount the wallet certainly holds
  const probeUnits = units === have && have > 1n ? have / 2n : units;
  const probe = await quote(fetcher, denom, probeUnits);
  const probeMsg = swapMessage({ sender: signer.address, pools: probe.pools, tokenIn: { denom, amount: probeUnits }, minOut: 1n });
  const osmoPrice = prices.get(OSMOSIS.denom) ?? null;
  let est = await estimate(signer, [probeMsg], { fetcher, priceUsd: osmoPrice });
  let feeIn = "osmo";
  const sellingOsmo = denom === OSMOSIS.denom;
  if (!sellingOsmo && osmoHave < BigInt(est.feeUnits)) {
    const alt = await feeInToken(fetcher, denom, info, prices.get(denom) ?? null);
    if (!alt) throw new Error(`The fee needs about ${est.fee} OSMO and the wallet holds ${fromUnits(osmoHave, OSMOSIS.decimals)}. Osmosis does not take fees in ${info.symbol}, so some OSMO is needed first.`);
    est = await estimate(signer, [probeMsg], { fetcher, feeToken: alt });
    feeIn = "token";
  }
  // When the fee comes out of the token being sold, the amount has to leave room for it
  if (sellingOsmo || feeIn === "token") {
    const room = have - BigInt(est.feeUnits);
    if (room <= 0n) throw new Error(`The ${info.symbol} there does not cover the fee.`);
    if (wantMax) units = room;
    else if (units > room) throw new Error(`After the fee, at most ${fromUnits(room, info.decimals)} ${info.symbol} can be swapped.`);
  }
  const q = await quote(fetcher, denom, units);
  if (q.impact != null && q.impact > MAX_PRICE_IMPACT) throw new Error(`Swapping this much would move the price by ${(q.impact * 100).toFixed(1)}%, above the ${MAX_PRICE_IMPACT * 100}% limit. Try a smaller amount.`);
  const minOut = q.out * BigInt(Math.round((1 - SLIPPAGE) * 10_000)) / 10_000n;
  if (minOut <= 0n) throw new Error("The amount is too small to swap.");
  const msg = swapMessage({ sender: signer.address, pools: q.pools, tokenIn: { denom, amount: units }, minOut });
  est = { ...est, body: TxBody.encode(TxBody.fromPartial({ messages: [msg], memo: est.memo })).finish() };
  return { info, units, q, minOut, est, feeIn, inPrice: prices.get(denom) ?? null };
}

function describe(signer, p) {
  const amount = fromUnits(p.units, p.info.decimals), out = fromUnits(p.q.out, USDC.decimals);
  return {
    wallet: signer.name, address: signer.address, symbol: p.info.symbol, amount,
    receive: out, receive_min: fromUnits(p.minOut, USDC.decimals), rate: out / amount,
    pools: p.q.pools.map(x => x.poolId), price_impact: p.q.impact,
    fee: p.est.fee, fee_symbol: p.est.feeSymbol, fee_usd: p.est.feeUsd,
    slippage: SLIPPAGE, signs_with: signer.signs_with ?? "key",
    notes: [
      p.feeIn === "token" ? `The wallet holds too little OSMO, so the fee is taken from the ${p.info.symbol}.` : "",
      p.q.impact == null ? "Osmosis could not say how much this moves the price." : "",
    ].filter(Boolean),
  };
}

/** What the swap would do and cost. Signs nothing. */
export async function previewSwap(signer, ask, { fetcher = fetch } = {}) {
  return describe(signer, await plan(signer, ask, { fetcher }));
}

/** Swap. Quoted and priced again first; the USDC actually received is read from the wallet afterwards. */
export async function swapToUsdc(signer, ask, { fetcher = fetch, send = signAndSend } = {}) {
  const p = await plan(signer, ask, { fetcher });
  const preview = describe(signer, p);
  const before = await balanceOf(fetcher, signer.address, USDC.denom).catch(() => null);
  const result = await send(signer, p.est, { fetcher });
  let received = null;
  if (result.confirmed && result.ok && before != null) {
    const after = await balanceOf(fetcher, signer.address, USDC.denom).catch(() => null);
    if (after != null && after >= before) received = fromUnits(after - before, USDC.decimals);
  }
  return { ...preview, ...result, received };
}

/** Tokens on Osmosis that could be swapped to USDC, from a portfolio already read. */
export function swappable(portfolio) {
  const out = [];
  for (const c of portfolio?.chains ?? []) {
    if (c.chainId !== OSMOSIS.id) continue;
    for (const h of c.holdings ?? []) {
      if (!(h.amount > 0)) continue;
      const denom = h.kind === "native" ? OSMOSIS.denom : h.kind === "token" ? String(h.id).split(":token:")[1] : null;
      if (!denom || denom === USDC.denom) continue;
      out.push({ denom, symbol: h.symbol, amount: h.amount, value_usd: h.usdValue ?? null });
    }
  }
  return out;
}

