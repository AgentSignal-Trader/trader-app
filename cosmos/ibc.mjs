/**
 * Moving a token between Cosmos chains (IBC), to the SAME account on the
 * other chain. Two directions, both through Osmosis:
 *   - a chain's own token to Osmosis   (ATOM on the Hub → ATOM on Osmosis)
 *   - that token on Osmosis back home  (ATOM on Osmosis → ATOM on the Hub)
 * Sending to somebody else's address, or to an exchange, is not offered here.
 *
 * A transfer sent down the wrong channel does not arrive as the token people
 * trade, so the channel is not taken on trust. Before anything is signed:
 *   1. the channel comes from the Cosmos chain registry's list for this pair
 *   2. the source chain itself must say the channel is open, that its other
 *      end is the one the registry names, and that it leads to the chain we
 *      think it does (the chain id of the channel's light client)
 *   3. going home from Osmosis, Osmosis must say this token arrived through
 *      exactly this channel and is the home chain's own token
 *
 * If a transfer is not picked up within ten minutes the chain returns the
 * tokens to the sender.
 */
import { MsgTransfer } from "cosmjs-types/ibc/applications/transfer/v1/tx";
import { TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { COSMOS_CHAINS, OSMOSIS } from "./chains.mjs";
import { cosmosAddressFor } from "./address.mjs";
import { osmosisPrices } from "./portfolio.mjs";
import { estimate, signAndSend } from "./tx.mjs";

export const TIMEOUT_MINUTES = 10;
const message = e => String(e?.message ?? e).split("\n")[0].slice(0, 200);

async function getJson(fetcher, url) {
  const r = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** "1.25" → 1250000n for 6 decimals. Exact: no floating point. */
export function toUnits(text, decimals) {
  const t = String(text ?? "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error("Enter an amount as a number, like 1.5");
  const [whole, frac = ""] = t.split(".");
  if (frac.length > decimals) throw new Error(`This token has ${decimals} decimal places at most.`);
  return BigInt(whole + frac.padEnd(decimals, "0"));
}
export const fromUnits = (units, decimals) => Number(units) / 10 ** decimals;

/** The route between two chains, or a refusal. `from` and `to` are chain keys; one must be Osmosis. */
export function routeFor(fromKey, toKey) {
  const from = COSMOS_CHAINS.find(c => c.key === fromKey), to = COSMOS_CHAINS.find(c => c.key === toKey);
  if (!from || !to) throw new Error("Unknown chain.");
  if (from === to) throw new Error("Choose two different chains.");
  if ((from !== OSMOSIS && to !== OSMOSIS)) throw new Error("Transfers here go to Osmosis or back from it.");
  if (!from.sharedKey || !to.sharedKey) throw new Error("This chain derives its accounts differently; the same account does not exist on both sides.");
  // The token that moves is always the non-Osmosis chain's own token
  const home = from === OSMOSIS ? to : from;
  return {
    from, to, home,
    denom: from === OSMOSIS ? home.ibcOnOsmosis : home.denom,        // what leaves the source
    arrivesAs: from === OSMOSIS ? home.denom : home.ibcOnOsmosis,    // what appears at the destination
    symbol: home.symbol, decimals: home.decimals,
  };
}

/** The channel for a route, checked against the source chain itself. */
export async function verifiedChannel(route, { fetcher = fetch } = {}) {
  const { from, to, home } = route;
  const [a, b] = [from.registry, to.registry].sort();
  let data;
  try { data = await getJson(fetcher, `https://raw.githubusercontent.com/cosmos/chain-registry/master/_IBC/${a}-${b}.json`); }
  catch (e) { throw new Error(`No published route between ${from.name} and ${to.name} (${message(e)}).`); }
  const side = data.chain_1?.chain_name === from.registry ? "chain_1" : "chain_2", other = side === "chain_1" ? "chain_2" : "chain_1";
  if (data[side]?.chain_id !== from.chainId || data[other]?.chain_id !== to.chainId) throw new Error("The published route is for different chains than expected.");
  const usable = (data.channels ?? []).filter(c => c[side]?.port_id === "transfer" && c[other]?.port_id === "transfer");
  const chosen = usable.find(c => c.tags?.preferred) ?? (usable.length === 1 ? usable[0] : null);
  if (!chosen) throw new Error(`No single preferred transfer channel is published between ${from.name} and ${to.name}.`);
  const channel = chosen[side].channel_id, counterparty = chosen[other].channel_id;

  const base = `${from.rest}/ibc/core/channel/v1/channels/${channel}/ports/transfer`;
  const [state, client] = await Promise.all([getJson(fetcher, base), getJson(fetcher, `${base}/client_state`)]);
  if (state?.channel?.state !== "STATE_OPEN") throw new Error(`${from.name} says ${channel} is not open.`);
  if (state.channel.counterparty?.channel_id !== counterparty || state.channel.counterparty?.port_id !== "transfer") throw new Error(`${from.name} says ${channel} leads somewhere other than the published route.`);
  const leadsTo = client?.identified_client_state?.client_state?.chain_id;
  if (leadsTo !== to.chainId) throw new Error(`${from.name} says ${channel} leads to "${leadsTo}", not ${to.name}.`);

  if (from === OSMOSIS) {
    // The token must have come to Osmosis through this very channel, and be the home chain's own token
    const trace = (await getJson(fetcher, `${from.rest}/ibc/apps/transfer/v1/denom_traces/${home.ibcOnOsmosis.replace(/^ibc\//, "")}`))?.denom_trace;
    if (trace?.path !== `transfer/${channel}` || trace?.base_denom !== home.denom) throw new Error(`Osmosis does not show this token as ${home.symbol} arriving through ${channel}.`);
  }
  return { channel, counterparty };
}

const balanceOf = (fetcher, chain, address, denom) =>
  getJson(fetcher, `${chain.rest}/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(denom)}`).then(d => BigInt(d?.balance?.amount ?? "0"));

async function plan(signer, { to, amount }, { fetcher, now }) {
  const route = routeFor(signer.chain.key, to);
  const receiver = cosmosAddressFor(signer.address, route.to.prefix);
  if (!receiver) throw new Error("This account has no address on the destination chain.");
  const { channel } = await verifiedChannel(route, { fetcher });
  const [have, feeHave, prices] = await Promise.all([
    balanceOf(fetcher, route.from, signer.address, route.denom),
    balanceOf(fetcher, route.from, signer.address, route.from.denom),
    osmosisPrices([route.home.ibcOnOsmosis, route.from.ibcOnOsmosis], { fetcher }),
  ]);
  const sameToken = route.denom === route.from.denom;                  // the fee is paid in the token being moved
  const message1 = units => ({
    typeUrl: "/ibc.applications.transfer.v1.MsgTransfer",
    value: MsgTransfer.encode(MsgTransfer.fromPartial({
      sourcePort: "transfer", sourceChannel: channel, token: { denom: route.denom, amount: String(units) },
      sender: signer.address, receiver, timeoutTimestamp: BigInt(now + TIMEOUT_MINUTES * 60_000) * 1_000_000n, memo: "",
    })).finish(),
  });
  const feePrice = prices.get(route.from.ibcOnOsmosis) ?? null;
  const wantMax = String(amount).trim().toLowerCase() === "max";
  let units = wantMax ? have : toUnits(amount, route.decimals);
  if (have === 0n) throw new Error(`No ${route.symbol} on ${route.from.name} to move.`);
  if (units <= 0n) throw new Error("Enter an amount above zero.");
  if (units > have) throw new Error(`Only ${fromUnits(have, route.decimals)} ${route.symbol} is there.`);
  // Price the fee on an amount the account can certainly cover, then fit the amount around it
  let est = await estimate(signer, [message1(sameToken && units === have ? 1n : units)], { fetcher, priceUsd: feePrice });
  if (sameToken) {
    const room = have - BigInt(est.feeUnits);
    if (room <= 0n) throw new Error(`The ${route.from.symbol} there does not cover the fee.`);
    if (wantMax) units = room;
    else if (units > room) throw new Error(`After the fee, at most ${fromUnits(room, route.decimals)} ${route.symbol} can be moved.`);
  } else if (feeHave < BigInt(est.feeUnits)) {
    throw new Error(`The fee on ${route.from.name} is paid in ${route.from.symbol}, and the wallet holds too little of it there (${fromUnits(feeHave, route.from.decimals)}, needs ${est.fee}).`);
  }
  // The fee was priced on a stand-in amount; the transaction that is signed carries the real one
  est = { ...est, body: TxBody.encode(TxBody.fromPartial({ messages: [message1(units)], memo: est.memo })).finish() };
  const emptied = sameToken && units + BigInt(est.feeUnits) >= have;
  return { route, receiver, channel, units, est, emptied, price: prices.get(route.home.ibcOnOsmosis) ?? null };
}

function describe(signer, p) {
  const amount = fromUnits(p.units, p.route.decimals);
  return {
    wallet: signer.name, symbol: p.route.symbol, amount, value_usd: p.price != null ? amount * p.price : null,
    from: p.route.from.name, to: p.route.to.name, from_key: p.route.from.key, to_key: p.route.to.key,
    sender: signer.address, receiver: p.receiver, channel: p.channel,
    fee: p.est.fee, fee_symbol: p.route.from.symbol, fee_usd: p.est.feeUsd, timeout_minutes: TIMEOUT_MINUTES,
    signs_with: signer.signs_with ?? "key",
    notes: p.emptied ? [`This leaves no ${p.route.from.symbol} on ${p.route.from.name}. A later transaction there (a claim, an unstake) would have nothing to pay its fee with.`] : [],
  };
}

/** What the transfer would do and cost. Signs nothing. */
export async function previewTransfer(signer, { to, amount }, { fetcher = fetch, now = Date.now() } = {}) {
  return describe(signer, await plan(signer, { to, amount }, { fetcher, now }));
}

/**
 * Send it. Everything is read and checked again first. Afterwards the
 * destination is watched for the tokens: "sent" and "arrived" are reported
 * separately, because the first can be true for minutes before the second.
 */
export async function transfer(signer, { to, amount }, { fetcher = fetch, now = Date.now(), send = signAndSend, arriveMs = 120_000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const p = await plan(signer, { to, amount }, { fetcher, now });
  const preview = describe(signer, p);
  const before = await balanceOf(fetcher, p.route.to, p.receiver, p.route.arrivesAs).catch(() => null);
  const result = await send(signer, p.est, { fetcher });
  let arrived = null;
  if (result.confirmed && result.ok && before != null) {
    arrived = false;
    const until = Date.now() + arriveMs;
    while (Date.now() < until && !arrived) {
      await sleep(5000);
      const after = await balanceOf(fetcher, p.route.to, p.receiver, p.route.arrivesAs).catch(() => null);
      if (after != null && after >= before + p.units) arrived = true;
    }
  }
  return { ...preview, ...result, arrived };
}

/**
 * What a wallet could move, from a portfolio already read: each chain's own
 * token sitting in the wallet (to Osmosis), and those tokens on Osmosis (home).
 * `chains`: limit to these chain keys (a vault signs for only some).
 */
export function movable(portfolio, { chains = null } = {}) {
  const allowed = c => c.sharedKey && (!chains || chains.includes(c.key));
  const out = [];
  for (const c of portfolio?.chains ?? []) {
    const chain = COSMOS_CHAINS.find(x => x.id === c.chainId);
    if (!chain || !allowed(chain) || !allowed(OSMOSIS)) continue;
    for (const h of c.holdings ?? []) {
      if (!(h.amount > 0)) continue;
      if (chain !== OSMOSIS && h.kind === "native") out.push({ from: chain.key, to: "osmosis", from_name: chain.name, to_name: "Osmosis", symbol: chain.symbol, amount: h.amount });
      if (chain === OSMOSIS && h.kind === "token") {
        const home = COSMOS_CHAINS.find(x => x !== OSMOSIS && h.id === `${OSMOSIS.id}:token:${x.ibcOnOsmosis}`);
        if (home && allowed(home)) out.push({ from: "osmosis", to: home.key, from_name: "Osmosis", to_name: home.name, symbol: home.symbol, amount: h.amount });
      }
    }
  }
  return out;
}
