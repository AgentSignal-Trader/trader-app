/**
 * Things the owner can do with a Cosmos key wallet. Each is two calls: a
 * preview that signs nothing and says exactly what would happen and what it
 * costs, and the action itself, which the owner starts from that preview.
 * Nothing here runs on a timer.
 *
 * So far: claim staking rewards.
 */
import { MsgWithdrawDelegatorReward } from "cosmjs-types/cosmos/distribution/v1beta1/tx";
import { COSMOS_CHAINS } from "./chains.mjs";
import { cosmosAddressFor } from "./address.mjs";
import { osmosisPrices } from "./portfolio.mjs";
import { estimate, signAndSend } from "./tx.mjs";
import { stakingFee, feeUnitsOf, feeMessage, feeNote } from "./fee.mjs";

export const MIN_CLAIM_UNITS = 1;       // a validator owing less than one smallest unit has nothing to pay out

async function getJson(fetcher, url) {
  const r = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** Rewards waiting on one chain, per validator, in the chain's own token. */
export async function pendingRewards(chain, address, { fetcher = fetch } = {}) {
  const data = await getJson(fetcher, `${chain.rest}/cosmos/distribution/v1beta1/delegators/${address}/rewards`);
  const unit = 10 ** chain.decimals;
  const validators = (data.rewards ?? []).map(r => {
    const units = Math.floor(Number((r.reward ?? []).find(c => c.denom === chain.denom)?.amount ?? 0));
    const others = (r.reward ?? []).filter(c => c.denom !== chain.denom && Number(c.amount) >= 1).length;
    return { validator: r.validator_address, units, amount: units / unit, others };
  }).filter(v => v.units >= MIN_CLAIM_UNITS || v.others > 0);
  return { validators, amount: validators.reduce((s, v) => s + v.amount, 0), others: validators.reduce((s, v) => s + v.others, 0) };
}

const claimMessages = (address, validators) => validators.map(v => ({
  typeUrl: "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward",
  value: MsgWithdrawDelegatorReward.encode({ delegatorAddress: address, validatorAddress: v.validator }).finish(),
}));

async function plan(signer, { fetcher, feeKind = "claim", ...deps }) {
  const { chain, address } = signer;
  const rewards = await pendingRewards(chain, address, { fetcher });
  if (!rewards.validators.length) throw new Error(`No rewards are waiting on ${chain.name}.`);
  const priceUsd = (await osmosisPrices([chain.ibcOnOsmosis], { fetcher })).get(chain.ibcOnOsmosis) ?? null;
  // The service fee: a share of what is claimed, sent after the claims in the same transaction (cosmos/fee.mjs)
  const fee = await stakingFee(feeKind, chain, address, deps);
  const claimedUnits = rewards.validators.reduce((s, v) => s + v.units, 0), serviceUnits = feeUnitsOf(claimedUnits, fee);
  const messages = [...claimMessages(address, rewards.validators), ...(serviceUnits > 0n ? [feeMessage(chain, address, fee.to, serviceUnits)] : [])];
  const est = await estimate(signer, messages, { fetcher, priceUsd });
  const balance = await getJson(fetcher, `${chain.rest}/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${chain.denom}`)
    .then(d => Number(d?.balance?.amount ?? 0)).catch(() => null);
  return { rewards, est, priceUsd, balanceUnits: balance, fee: serviceUnits > 0n ? fee : null, serviceUnits, claimedUnits };
}

function describe(signer, { rewards, est, priceUsd, balanceUnits, fee = null, serviceUnits = 0n, claimedUnits = 0 }) {
  const { chain } = signer;
  const service = Number(serviceUnits) / 10 ** chain.decimals, net = rewards.amount - service;
  const canPay = balanceUnits == null ? null : balanceUnits >= est.feeUnits;
  return {
    chain: chain.name, chain_key: chain.key, wallet: signer.name, address: signer.address, symbol: chain.symbol,
    validators: rewards.validators.length, amount: rewards.amount, value_usd: priceUsd != null ? rewards.amount * priceUsd : null,
    other_tokens: rewards.others,
    // What stays with the wallet after the service fee, and the fee itself (0 when there is none)
    service_fee: service, service_fee_pct: fee ? fee.bips / 100 : 0, service_fee_usd: priceUsd != null ? service * priceUsd : null,
    net, net_units: String(BigInt(claimedUnits) - serviceUnits), net_usd: priceUsd != null ? net * priceUsd : null,
    fee: est.fee, fee_usd: est.feeUsd, gas: est.gas,
    can_pay_fee: canPay,
    worth_it: est.fee < rewards.amount,
    notes: [
      fee ? feeNote(chain, fee, serviceUnits) : "",
      canPay === false ? `The wallet holds too little ${chain.symbol} outside staking to pay the fee.` : "",
      est.fee >= rewards.amount ? `The fee is more than the ${chain.symbol} being claimed.` : "",
      rewards.others ? `${rewards.others} reward${rewards.others === 1 ? "" : "s"} in other tokens come with it.` : "",
    ].filter(Boolean),
  };
}

/** What claiming would do and cost. Signs nothing. `signer` from cosmos/keys.mjs. */
export async function previewClaim(signer, { fetcher = fetch, ...deps } = {}) {
  return describe(signer, await plan(signer, { fetcher, ...deps }));
}

/**
 * Claim every waiting reward on one chain. Re-reads everything first: what is
 * signed is priced now, not when the preview was shown.
 */
export async function claimRewards(signer, { fetcher = fetch, send = signAndSend, ...deps } = {}) {
  const p = await plan(signer, { fetcher, ...deps });
  const preview = describe(signer, p);
  if (preview.can_pay_fee === false) throw new Error(`The wallet holds too little ${signer.chain.symbol} outside staking to pay the fee.`);
  const result = await send(signer, p.est, { fetcher });
  return { ...preview, ...result };
}

/** Chains where a wallet's card shows rewards worth offering a claim for: from a portfolio already read. */
export function claimableChains(portfolio) {
  const out = [];
  for (const c of portfolio?.chains ?? []) {
    const chain = COSMOS_CHAINS.find(x => x.id === c.chainId);
    if (!chain?.sharedKey) continue;
    const staked = (c.holdings ?? []).find(h => h.kind === "staked");
    const reward = (staked?.parts ?? []).find(p => / rewards$/.test(p.symbol));
    if (reward?.amount > 0) out.push({ chain_key: chain.key, chain: chain.name, symbol: chain.symbol, amount: reward.amount, value_usd: reward.usdValue ?? null });
  }
  return out;
}

export { cosmosAddressFor };
