import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { stakingState, buildStake, stakeChain } = await import("../cosmos/stake.mjs");
const { MsgDelegate, MsgBeginRedelegate } = await import("cosmjs-types/cosmos/staking/v1beta1/tx");

const hub = stakeChain("cosmos");
const val = (a, name, tokens, extra = {}) => ({ operator_address: a, description: { moniker: name }, tokens: String(tokens), status: "BOND_STATUS_BONDED", jailed: false, commission: { commission_rates: { rate: "0.05" } }, ...extra });
const answers = {
  "/bank/": { balance: { amount: "10000000" } },
  "/delegations/": { delegation_responses: [{ delegation: { validator_address: "vJail" }, balance: { denom: "uatom", amount: "5000000" } }, { delegation: { validator_address: "vSmall" }, balance: { denom: "uatom", amount: "2000000" } }] },
  "/delegators/me/validators": { validators: [val("vJail", "Jailed one", 1, { jailed: true, status: "BOND_STATUS_UNBONDING" }), val("vSmall", "Small", 50)] },
  "status=BOND_STATUS_BONDED": { validators: [val("vSmall", "Small", 50), val("vBig", "Big", 900), val("vMid", "Mid", 500)] },
  "/unbonding_delegations": { unbonding_responses: [] },
  "/distribution/": { rewards: [{ validator_address: "vJail", reward: [{ denom: "uatom", amount: "1000.7" }] }, { validator_address: "vSmall", reward: [{ denom: "uatom", amount: "3000.2" }] }] },
  "/params": { params: { unbonding_time: "1814400s" } },
};
const fetcher = async url => ({ ok: true, json: async () => answers[Object.keys(answers).find(k => url.includes(k))] });

test("validators: the owner's own first by stake, then the rest by size, with their status", async () => {
  const s = await stakingState(hub, "me", { fetcher });
  assert.deepEqual(s.validators.map(v => [v.name, v.status]), [["Jailed one", "Jailed"], ["Small", "Active"], ["Big", "Active"], ["Mid", "Active"]]);
  assert.deepEqual([s.available, s.staked, s.unbonding_days], [10, 7, 21]);
});

test("max keeps gas back; more than is there is refused; compound skips a jailed validator", async () => {
  const s = await stakingState(hub, "me", { fetcher });
  const all = buildStake(hub, s, { action: "stake", validator: "vBig", amount: "max" });
  assert.equal(all.amount, 9.75);
  assert.equal(MsgDelegate.decode(all.messages[0].value).amount.amount, "9750000");
  assert.throws(() => buildStake(hub, s, { action: "stake", validator: "vBig", amount: "11" }), /Only 10 ATOM is free/);
  assert.throws(() => buildStake(hub, s, { action: "unstake", validator: "vSmall", amount: "3" }), /Only 2 ATOM is staked/);
  assert.throws(() => buildStake(hub, s, { action: "stake", validator: "nobody", amount: "1" }), /Choose a validator/);
  const move = buildStake(hub, s, { action: "redelegate", validator: "vJail", to: "vBig", amount: "max" });
  assert.equal(MsgBeginRedelegate.decode(move.messages[0].value).validatorDstAddress, "vBig");
  assert.equal(move.amount, 5);
  assert.throws(() => buildStake(hub, s, { action: "redelegate", validator: "vBig", to: "vBig", amount: "1" }), /different validator/);
  const c = buildStake(hub, s, { action: "compound" });
  assert.deepEqual(c.messages.map(m => m.typeUrl.split(".").pop()), ["MsgWithdrawDelegatorReward", "MsgWithdrawDelegatorReward", "MsgDelegate"]);
  assert.equal(c.amount, 0.003);
  assert.match(c.notes[0], /jailed or inactive/);
  assert.equal(buildStake(hub, s, { action: "claim" }).amount, 0.004);
  assert.throws(() => stakeChain("injective"), /Staking is not built for Injective/);   // another key than the wallet's
  assert.throws(() => stakeChain("nowhere"), /not built for that chain/);
  for (const key of ["regen", "celestia", "atomone", "juno", "arkeo", "sentinel"]) assert.equal(stakeChain(key).key, key);
});
