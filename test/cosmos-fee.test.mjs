import "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const { stakingFee, feeUnitsOf } = await import("../cosmos/fee.mjs");
const fees = await import("../fees.mjs");
const actions = await import("../cosmos/actions.mjs");
const { stakingState, buildStake, stakeChain } = await import("../cosmos/stake.mjs");
const cs = await import("../cosmos/claim-swap.mjs");
const { COSMOS_CHAINS } = await import("../cosmos/chains.mjs");
const { bech32Encode, cosmosAddressFor } = await import("../cosmos/address.mjs");
const { MsgSend } = await import("cosmjs-types/cosmos/bank/v1beta1/tx");
const { MsgDelegate } = await import("cosmjs-types/cosmos/staking/v1beta1/tx");
const { TxBody, TxRaw } = await import("cosmjs-types/cosmos/tx/v1beta1/tx");

const HUB = COSMOS_CHAINS.find(c => c.key === "cosmos"), OSMO = COSMOS_CHAINS.find(c => c.key === "osmosis"), INJ = COSMOS_CHAINS.find(c => c.key === "injective");
const OWNER = bech32Encode("cosmos", Array(20).fill(7)), ME = bech32Encode("cosmos", Array(20).fill(3));
const set = over => async () => ({ ...fees.checked({ staking: { cosmos: { address: OWNER }, claimBips: 500, compoundBips: 200, claimSwapBips: 1000, ...over } }) });

test("the staking fee: only with an address and a share, only where the Hub's key reaches, never from the fee wallet itself", async () => {
  assert.deepEqual(await stakingFee("claim", HUB, ME, { currentFees: set() }), { bips: 500, to: OWNER });
  assert.deepEqual(await stakingFee("claimSwap", OSMO, cosmosAddressFor(ME, "osmo"), { currentFees: set() }), { bips: 1000, to: cosmosAddressFor(OWNER, "osmo") });
  assert.equal(await stakingFee("claim", HUB, ME, { currentFees: set({ claimBips: 0 }) }), null);
  assert.equal(await stakingFee("claim", HUB, ME, { currentFees: set({ cosmos: { address: null } }) }), null);
  assert.equal(await stakingFee("claim", INJ, "inj1x", { currentFees: set() }), null);                 // another key: the same account is not there
  assert.equal(await stakingFee("claim", HUB, OWNER, { currentFees: set() }), null);
  assert.equal(await stakingFee("claim", HUB, ME, { currentFees: async () => { throw new Error("down"); } }), null);
  assert.equal(await stakingFee("claim", HUB, ME, {}), null);                                           // built-in figures: no staking fee
  assert.equal(feeUnitsOf(1_500_000, { bips: 500 }), 75_000n);
  assert.equal(feeUnitsOf(19, { bips: 500 }), 0n);                                                      // under one unit: nothing
  assert.equal(feeUnitsOf(1000, null), 0n);
});

// The Hub's node, the chain registry and Osmosis' prices, as cosmos-sign.test.mjs stands them in
function hub() {
  const bodies = [];
  const fetcher = async (url, init) => {
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    if (url.includes("chain-registry")) return ok({ chain_id: "cosmoshub-4", fees: { fee_tokens: [{ denom: "uatom", average_gas_price: 0.025 }] } });
    if (url.includes("sqs.osmosis.zone")) return ok({ [HUB.ibcOnOsmosis]: { usdc: "5.0" } });
    if (url.endsWith("/node_info")) return ok({ default_node_info: { network: "cosmoshub-4" } });
    if (url.includes("/auth/v1beta1/accounts/")) return ok({ account: { account_number: "77", sequence: "3" } });
    if (url.endsWith("/simulate")) { bodies.push(JSON.parse(init.body)); return ok({ gas_info: { gas_used: "100000" } }); }
    if (url.includes("/rewards")) return ok({ rewards: [{ validator_address: "cosmosvaloper1aaa", reward: [{ denom: "uatom", amount: "1200000.7" }] }, { validator_address: "cosmosvaloper1bbb", reward: [{ denom: "uatom", amount: "300000" }] }] });
    if (url.includes("/by_denom")) return ok({ balance: { denom: "uatom", amount: "50000" } });
    throw new Error("unexpected request " + url);
  };
  return { fetcher, bodies };
}
const signer = { chain: HUB, address: ME, name: "Keplr", pubkey: new Uint8Array(33).fill(2), sign: async () => new Uint8Array(64) };

test("a claim says the fee before signing and carries it as one send after the claims", async () => {
  const none = await actions.previewClaim(signer, { fetcher: hub().fetcher });
  assert.deepEqual([none.amount, none.service_fee, none.net, none.net_units], [1.5, 0, 1.5, "1500000"]);
  assert.equal(none.notes.some(n => /service fee/.test(n)), false);

  const h = hub();
  const p = await actions.previewClaim(signer, { fetcher: h.fetcher, currentFees: set() });
  assert.deepEqual([p.amount, p.service_fee, p.service_fee_pct, p.net, p.net_units, p.service_fee_usd, p.net_usd], [1.5, 0.075, 5, 1.425, "1425000", 0.375, 7.125]);
  assert.match(p.notes[0], /service fee of 5% of the rewards \(0\.075 ATOM\)/);
  const { messages } = TxBody.decode(TxRaw.decode(Buffer.from(h.bodies[0].tx_bytes, "base64")).bodyBytes);
  assert.deepEqual(messages.map(m => m.typeUrl.split(".").pop()), ["MsgWithdrawDelegatorReward", "MsgWithdrawDelegatorReward", "MsgSend"]);
  const send = MsgSend.decode(messages[2].value);
  assert.deepEqual([send.fromAddress, send.toAddress, send.amount[0].denom, send.amount[0].amount], [ME, OWNER, "uatom", "75000"]);
  // A different share for claim and swap
  const swap = await actions.previewClaim(signer, { fetcher: hub().fetcher, currentFees: set(), feeKind: "claimSwap" });
  assert.deepEqual([swap.service_fee, swap.service_fee_pct], [0.15, 10]);
});

const chainHub = stakeChain("cosmos");
const val = (a, name, extra = {}) => ({ operator_address: a, description: { moniker: name }, tokens: "100", status: "BOND_STATUS_BONDED", jailed: false, commission: { commission_rates: { rate: "0.05" } }, ...extra });
const answers = {
  "/bank/": { balance: { amount: "10000000" } },
  "/delegations/": { delegation_responses: [{ delegation: { validator_address: "vJail" }, balance: { denom: "uatom", amount: "5000000" } }, { delegation: { validator_address: "vSmall" }, balance: { denom: "uatom", amount: "2000000" } }] },
  "/delegators/me/validators": { validators: [val("vJail", "Jailed one", { jailed: true, status: "BOND_STATUS_UNBONDING" }), val("vSmall", "Small")] },
  "status=BOND_STATUS_BONDED": { validators: [val("vSmall", "Small")] },
  "/unbonding_delegations": { unbonding_responses: [] },
  "/distribution/": { rewards: [{ validator_address: "vJail", reward: [{ denom: "uatom", amount: "1000.7" }] }, { validator_address: "vSmall", reward: [{ denom: "uatom", amount: "3000.2" }] }] },
  "/params": { params: { unbonding_time: "1814400s" } },
};
const stakeFetcher = async url => ({ ok: true, json: async () => answers[Object.keys(answers).find(k => url.includes(k))] });

test("compound stakes back the rewards less the fee; without a fee nothing changes", async () => {
  const s = await stakingState(chainHub, "me", { fetcher: stakeFetcher });
  const plain = buildStake(chainHub, s, { action: "compound" });
  assert.deepEqual(plain.messages.map(m => m.typeUrl.split(".").pop()), ["MsgWithdrawDelegatorReward", "MsgWithdrawDelegatorReward", "MsgDelegate"]);
  assert.equal(MsgDelegate.decode(plain.messages[2].value).amount.amount, "3000");
  assert.equal(plain.service_fee, 0);

  const fee = { bips: 1000, to: OWNER };
  const c = buildStake(chainHub, s, { action: "compound" }, fee);
  assert.deepEqual(c.messages.map(m => m.typeUrl.split(".").pop()), ["MsgWithdrawDelegatorReward", "MsgWithdrawDelegatorReward", "MsgSend", "MsgDelegate"]);
  const send = MsgSend.decode(c.messages[2].value);
  assert.deepEqual([send.toAddress, send.amount[0].amount], [OWNER, "400"]);                           // 10% of 1000 and of 3000
  assert.equal(MsgDelegate.decode(c.messages[3].value).amount.amount, "2700");                          // the active validator's 3000 less its 300
  assert.deepEqual([c.service_fee, c.service_fee_pct, c.amount], [0.0004, 10, 0.0027]);
  assert.ok(c.notes.some(n => /service fee of 10%/.test(n)));
  const claim = buildStake(chainHub, s, { action: "claim" }, fee);
  assert.deepEqual(claim.messages.map(m => m.typeUrl.split(".").pop()), ["MsgWithdrawDelegatorReward", "MsgWithdrawDelegatorReward", "MsgSend"]);
  // Staking, unstaking and moving stake never carry a fee
  assert.equal(buildStake(chainHub, s, { action: "stake", validator: "vSmall", amount: "1" }, fee).messages.length, 1);
});

// ── Claim and swap ──
const claimed = { confirmed: true, ok: true, hash: "C1", amount: 1.5, net_units: "1350000", service_fee: 0.15, symbol: "ATOM" };
function standIns(over = {}) {
  const calls = [], recorded = [];
  const deps = {
    allowDryRun: true, record: (kind, out) => recorded.push([kind, out.hash]),
    actions: { claimRewards: async (s, o) => { calls.push(["claim", s.chain.key, o.feeKind]); return over.claim ?? claimed; }, previewClaim: async () => ({ amount: 1.5, value_usd: 7.5, validators: 2, net: 1.35, net_units: "1350000", service_fee: 0.15, service_fee_pct: 10, service_fee_usd: 0.75, fee: 0.0035, fee_usd: 0.02, notes: [], can_pay_fee: true }) },
    ibc: { routeFor: (a, b) => { if (a === "injective") throw new Error("This chain derives its accounts differently"); return {}; }, transfer: async (s, ask) => { calls.push(["ibc", ask.to, ask.amount]); return over.ibc ?? { confirmed: true, ok: true, hash: "I1", arrived: true }; } },
    swap: { swapToUsdc: async (s, ask) => { calls.push(["swap", s.chain.key, ask.denom === HUB.ibcOnOsmosis ? "atom-on-osmosis" : ask.denom, ask.amount]); if (over.swapThrows) throw new Error(over.swapThrows); return over.swap ?? { confirmed: true, ok: true, hash: "S1", received: 6.61, receive: 6.7 }; } },
  };
  return { deps, calls, recorded };
}
const both = { home: { chain: HUB, address: ME, name: "Keplr" }, osmosis: { chain: OSMO, address: cosmosAddressFor(ME, "osmo"), name: "Keplr" } };
const finished = async id => { for (let i = 0; i < 200; i++) { const j = cs.getJob(id); if (j.status === "done") return j; await new Promise(r => setTimeout(r, 2)); } throw new Error("the job did not finish"); };

test("claim and swap: the preview says each part; the steps run in order with the share asked for", async () => {
  cs._reset();
  const { deps, calls, recorded } = standIns();
  const p = await cs.preview(both.home, { percent: 50 }, deps);
  assert.deepEqual([p.claimed, p.service_fee, p.net, p.swapped, p.kept, p.about_usdc, p.steps.length], [1.5, 0.15, 1.35, 0.675, 0.675, 3.375, 3]);
  await assert.rejects(cs.preview(both.home, { percent: 0 }, deps), /between 1% and 100%/);
  await assert.rejects(cs.start(both, { percent: 50 }, deps), /Not confirmed/);

  const job = await cs.start(both, { percent: 50, confirm: "CLAIM" }, deps);
  const done = await finished(job.id);
  assert.equal(done.outcome.kind, "success");
  assert.match(done.outcome.text, /6\.61 USDC/);
  assert.deepEqual(calls, [["claim", "cosmos", "claimSwap"], ["ibc", "osmosis", "0.675"], ["swap", "osmosis", "atom-on-osmosis", "0.675"]]);
  assert.deepEqual(recorded, [["claim", "C1"], ["ibc", "I1"], ["swap", "S1"]]);
  assert.equal(done.done.length, 3);
});

test("claim and swap stops at the step that did not finish, says what was done, and signs nothing on top of an unseen transaction", async () => {
  for (const [over, kind, said, ran] of [
    [{ claim: { ...claimed, confirmed: false } }, "pending", /claim was sent and has not been seen/, 1],
    [{ claim: { ...claimed, ok: false, error: "out of gas" } }, "error", /claim failed on chain: out of gas/, 1],
    [{ ibc: { confirmed: true, ok: true, hash: "I1", arrived: false } }, "pending", /had not arrived after two minutes/, 2],
    [{ ibc: { confirmed: false, hash: "I1" } }, "pending", /transfer to Osmosis was sent and has not been seen/, 2],
    [{ swapThrows: "Swapping this much would move the price by 4.0%" }, "error", /is in the wallet on Osmosis\. It was not swapped: Swapping this much/, 3],
  ]) {
    cs._reset();
    const { deps, calls } = standIns(over);
    const done = await finished((await cs.start(both, { percent: 100, confirm: "CLAIM" }, deps)).id);
    assert.equal(done.outcome.kind, kind); assert.match(done.outcome.text, said); assert.equal(calls.length, ran);
  }
  // On Osmosis itself there is nothing to move
  cs._reset();
  const { deps, calls } = standIns();
  const osmo = { home: both.osmosis, osmosis: both.osmosis };
  await finished((await cs.start(osmo, { percent: 100, confirm: "CLAIM" }, deps)).id);
  assert.deepEqual(calls.map(c => c[0]), ["claim", "swap"]);
  assert.equal(calls[1][2], "uosmo");
  // Dry run signs nothing
  cs._reset();
  process.env.TRADER_DRY_RUN = "1";
  try { await assert.rejects(cs.start(both, { percent: 100, confirm: "CLAIM" }, { ...standIns().deps, allowDryRun: false }), /Dry run/); }
  finally { delete process.env.TRADER_DRY_RUN; }
});
