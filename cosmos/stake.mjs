/**
 * Staking on the Cosmos chains in GAS_RESERVE: stake, unstake, redelegate, claim, compound. A key wallet signs on
 * all of them; a Vultisig vault only on Cosmos Hub, Osmosis and Akash (cosmos/vault-signer.mjs).
 *
 * As with every Cosmos action: a preview that signs nothing, then the action, started by the owner from that
 * preview. The action re-reads everything first. Nothing here runs on a timer.
 */
import { MsgDelegate, MsgUndelegate, MsgBeginRedelegate } from "cosmjs-types/cosmos/staking/v1beta1/tx";
import { MsgWithdrawDelegatorReward } from "cosmjs-types/cosmos/distribution/v1beta1/tx";
import { COSMOS_CHAINS } from "./chains.mjs";
import { osmosisPrices } from "./portfolio.mjs";
import { pendingRewards } from "./actions.mjs";
import { toUnits } from "./ibc.mjs";
import { estimate, signAndSend } from "./tx.mjs";
import { stakingFee, feeUnitsOf, feeMessage, feeNote } from "./fee.mjs";
import { VAULT_COSMOS_CHAINS } from "./vault-signer.mjs";

/** What "Max" leaves unstaked, in the chain's own token, so later fees can still be paid. */
// A chain is offered for staking only when it is listed here. Each figure is some ten transactions' worth at the
// gas price the chain registry published on 2026-12-07 (five of 300,000 gas: REGEN 0.04, TIA 0.03, ATONE 0.06,
// JUNO 0.15, ARKEO 0.0004, P2P 0.38). Injective and TX are left out: they use another key than the one a wallet holds.
export const GAS_RESERVE = { cosmos: 0.25, osmosis: 0.5, akash: 0.5, regen: 0.5, celestia: 0.1, atomone: 0.25, juno: 0.5, arkeo: 0.01, sentinel: 2 };
/** Can a wallet that signs this way ("key" or "vault") manage stake on this chain? A vault signs on fewer chains. */
export const canStakeOn = (chain, signs) => !!chain && chain.key in GAS_RESERVE
  && (signs === "vault" ? !!VAULT_COSMOS_CHAINS[chain.key] : signs === "key" ? !!chain.sharedKey : false);
export const STAKE_ACTIONS = ["stake", "unstake", "redelegate", "claim", "compound"];

export function stakeChain(key) {
  const chain = COSMOS_CHAINS.find(c => c.key === key);
  if (!chain || !(key in GAS_RESERVE)) throw new Error(`Staking is not built for ${chain?.name ?? "that chain"}.`);
  return chain;
}

async function getJson(fetcher, url) {
  const r = await fetcher(url, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const status = v => (v.jailed ? "Jailed" : v.status === "BOND_STATUS_BONDED" ? "Active" : "Inactive");

/**
 * One account's staking on one chain: what is free, and the validators, the owner's own first (largest
 * stake first), then every other active one by the total staked with it. A failed read is an error.
 */
export async function stakingState(chain, address, { fetcher = fetch } = {}) {
  const get = path => getJson(fetcher, chain.rest + path);
  const [balance, delegations, mine, bonded, unbonding, rewards, params] = await Promise.all([
    get(`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${chain.denom}`),
    get(`/cosmos/staking/v1beta1/delegations/${address}?pagination.limit=500`),
    get(`/cosmos/staking/v1beta1/delegators/${address}/validators?pagination.limit=500`),
    get(`/cosmos/staking/v1beta1/validators?status=BOND_STATUS_BONDED&pagination.limit=500`),
    get(`/cosmos/staking/v1beta1/delegators/${address}/unbonding_delegations?pagination.limit=500`),
    pendingRewards(chain, address, { fetcher }),
    get(`/cosmos/staking/v1beta1/params`),
  ]);
  const unit = 10 ** chain.decimals;
  const staked = new Map((delegations.delegation_responses ?? []).filter(d => d.balance?.denom === chain.denom)
    .map(d => [d.delegation.validator_address, BigInt(d.balance.amount)]));
  const owed = new Map(rewards.validators.map(r => [r.validator, r]));
  const all = new Map([...(bonded.validators ?? []), ...(mine.validators ?? [])].map(v => [v.operator_address, v]));
  const validators = [...all.values()].map(v => ({
    address: v.operator_address,
    name: v.description?.moniker || v.operator_address.slice(0, 20) + "…",
    status: status(v),
    commission: Number(v.commission?.commission_rates?.rate ?? 0),
    total: Number(v.tokens ?? 0) / unit,
    staked_units: String(staked.get(v.operator_address) ?? 0n),
    staked: Number(staked.get(v.operator_address) ?? 0n) / unit,
    reward_units: owed.get(v.operator_address)?.units ?? 0,
    reward: owed.get(v.operator_address)?.amount ?? 0,
  })).sort((a, b) => b.staked - a.staked || b.total - a.total);
  const available = BigInt(balance.balance?.amount ?? 0);
  return {
    chain: chain.name, chain_key: chain.key, symbol: chain.symbol, address,
    available_units: String(available), available: Number(available) / unit,
    reserve: GAS_RESERVE[chain.key],
    staked: validators.reduce((s, v) => s + v.staked, 0),
    rewards: rewards.amount,
    unbonding: (unbonding.unbonding_responses ?? []).flatMap(u => u.entries ?? []).reduce((s, e) => s + Number(e.balance), 0) / unit,
    unbonding_days: Math.round(parseInt(params.params?.unbonding_time ?? "0") / 86_400) || null,
    validators,
  };
}

const msg = (type, codec, value) => ({ typeUrl: type, value: codec.encode(codec.fromPartial(value)).finish() });
const STAKING = "/cosmos.staking.v1beta1.";
const withdraw = (delegatorAddress, validatorAddress) =>
  msg("/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward", MsgWithdrawDelegatorReward, { delegatorAddress, validatorAddress });

/** The messages for one request, from what the chain says now. Refuses anything that does not add up. */
export function buildStake(chain, state, { action, validator, to, amount }, fee = null) {
  if (!STAKE_ACTIONS.includes(action)) throw new Error("Unknown staking action.");
  const { address } = state, unit = 10 ** chain.decimals;
  const coin = units => ({ denom: chain.denom, amount: String(units) });
  const find = (a, what) => { const v = state.validators.find(x => x.address === a); if (!v) throw new Error(`Choose ${what}.`); return v; };
  const notes = [];
  if (action === "claim" || action === "compound") {
    const owed = state.validators.filter(v => v.reward_units >= 1);
    if (!owed.length) throw new Error(`No rewards are waiting on ${chain.name}.`);
    const claims = owed.map(v => withdraw(address, v.address));
    const claimed = owed.reduce((s, v) => s + v.reward_units, 0);
    // The service fee (cosmos/fee.mjs): a share of each validator's rewards, so what is staked again is the rest
    const cut = v => feeUnitsOf(v.reward_units, fee), service = owed.reduce((s, v) => s + cut(v), 0n);
    const pay = service > 0n ? [feeMessage(chain, address, fee.to, service)] : [];
    if (service > 0n) notes.push(feeNote(chain, fee, service));
    const told = { service_units: service, service_fee: Number(service) / unit, service_fee_pct: service > 0n ? fee.bips / 100 : 0 };
    if (action === "claim") return { messages: [...claims, ...pay], amount: claimed / unit, validators: owed.length, notes, ...told };
    const back = owed.filter(v => v.status === "Active");
    if (!back.length) throw new Error("None of the validators owing rewards is active, so there is nowhere to put them back. Claim, then stake with another.");
    if (back.length < owed.length) notes.push(`Rewards from ${owed.length - back.length} jailed or inactive validator(s) stay in the wallet.`);
    return {
      messages: [...claims, ...pay, ...back.map(v => msg(STAKING + "MsgDelegate", MsgDelegate, { delegatorAddress: address, validatorAddress: v.address, amount: coin(BigInt(v.reward_units) - cut(v)) }))],
      amount: Number(back.reduce((s, v) => s + BigInt(v.reward_units) - cut(v), 0n)) / unit, validators: back.length, notes, ...told,
    };
  }

  const from = find(validator, "a validator");
  const target = action === "redelegate" ? find(to, "the validator to move to") : null;
  if (target && target.address === from.address) throw new Error("Choose a different validator to move to.");
  const have = action === "stake" ? BigInt(state.available_units) : BigInt(from.staked_units);
  const keep = action === "stake" ? toUnits(String(GAS_RESERVE[chain.key]), chain.decimals) : 0n;
  const units = String(amount).trim().toLowerCase() === "max" ? have - keep : toUnits(amount, chain.decimals);
  if (units <= 0n) throw new Error(action === "stake" ? `Not enough ${chain.symbol} to stake: ${GAS_RESERVE[chain.key]} is kept back for fees.` : "Enter an amount above zero.");
  if (units > have) throw new Error(action === "stake" ? `Only ${Number(have) / unit} ${chain.symbol} is free.` : `Only ${Number(have) / unit} ${chain.symbol} is staked with ${from.name}.`);
  const chosen = target ?? from;
  if (action !== "unstake" && chosen.status !== "Active") notes.push(`${chosen.name} is ${chosen.status.toLowerCase()}: stake with it earns nothing.`);
  if (action === "stake" && have - units < keep) notes.push(`This leaves under ${GAS_RESERVE[chain.key]} ${chain.symbol} for later fees.`);
  if (action === "unstake") notes.push(`It arrives after ${state.unbonding_days ?? "several"} days and earns nothing while it waits.`);
  if (action !== "stake" && from.reward_units >= 1) notes.push("Rewards waiting at this validator are paid to the wallet in the same transaction.");
  if (action === "redelegate") notes.push("The chain limits moving the same stake again for a while.");
  const message = action === "stake" ? msg(STAKING + "MsgDelegate", MsgDelegate, { delegatorAddress: address, validatorAddress: from.address, amount: coin(units) })
    : action === "unstake" ? msg(STAKING + "MsgUndelegate", MsgUndelegate, { delegatorAddress: address, validatorAddress: from.address, amount: coin(units) })
    : msg(STAKING + "MsgBeginRedelegate", MsgBeginRedelegate, { delegatorAddress: address, validatorSrcAddress: from.address, validatorDstAddress: target.address, amount: coin(units) });
  return { messages: [message], amount: Number(units) / unit, units, validators: 1, from: from.name, to: target?.name ?? null, notes };
}

async function plan(signer, ask, { fetcher, ...deps }) {
  const chain = stakeChain(signer.chain.key);
  const state = await stakingState(chain, signer.address, { fetcher });
  const fee = ask.action === "claim" || ask.action === "compound" ? await stakingFee(ask.action, chain, signer.address, deps) : null;
  const built = buildStake(chain, state, ask, fee);
  const priceUsd = (await osmosisPrices([chain.ibcOnOsmosis], { fetcher })).get(chain.ibcOnOsmosis) ?? null;
  const est = await estimate(signer, built.messages, { fetcher, priceUsd });
  // The fee is taken before anything else happens, from what is free now
  const spent = BigInt(est.feeUnits) + (ask.action === "stake" ? built.units : 0n);
  if (spent > BigInt(state.available_units)) throw new Error(`Not enough free ${chain.symbol} for this and its fee of ${est.fee} ${chain.symbol}.`);
  return {
    est,
    told: {
      chain: chain.name, wallet: signer.name, address: signer.address, symbol: chain.symbol, action: ask.action,
      amount: built.amount, value_usd: priceUsd != null ? built.amount * priceUsd : null,
      validators: built.validators, from: built.from ?? null, to: built.to ?? null,
      service_fee: built.service_fee ?? 0, service_fee_pct: built.service_fee_pct ?? 0, service_fee_usd: priceUsd != null ? (built.service_fee ?? 0) * priceUsd : null,
      fee: est.fee, fee_usd: est.feeUsd, signs_with: signer.signs_with ?? null, notes: built.notes,
    },
  };
}

export async function previewStake(signer, ask, { fetcher = fetch, ...deps } = {}) {
  return (await plan(signer, ask, { fetcher, ...deps })).told;
}

export async function runStake(signer, ask, { fetcher = fetch, send = signAndSend, ...deps } = {}) {
  const p = await plan(signer, ask, { fetcher, ...deps });
  const result = await send(signer, p.est, { fetcher });
  return { ...p.told, ...result };
}
