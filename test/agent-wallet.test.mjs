import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadEngine, makeStrategy } from "./helpers.mjs";

const { db, engine } = await loadEngine();
const hlmod = await import("../hyperliquid.mjs");
const { HyperliquidExchange } = await import("../exchanges/hyperliquid.mjs");
const {
  previewTradingOnlyKey, createTradingOnlyKey, checkTradingKey, removeMainKey, AGENT_NAME,
} = await import("../agent-wallet.mjs");

/** A stand-in for Hyperliquid: remembers which keys each account approved. */
function fakeHl({ failApprove = null, neverLists = false } = {}) {
  const approved = new Map();     // account → [{ address, name }]
  const calls = [];
  return {
    calls, approved,
    async approveAgent(signer, agentAddress, agentName) {
      calls.push(["approveAgent", agentAddress, agentName]);
      if (failApprove) throw failApprove;
      const account = privateKeyToAccount(signer).address.toLowerCase();
      if (neverLists) return { status: "ok" };
      const list = (approved.get(account) ?? []).filter(a => a.name !== agentName);   // same name replaces
      list.push({ address: agentAddress.toLowerCase(), name: agentName, validUntil: null });
      approved.set(account, list);
      return { status: "ok" };
    },
    async getAgents(account) { return approved.get(account.toLowerCase()) ?? []; },
  };
}

function freshWallets() {
  for (const w of db.listWallets()) db.deleteWallet(w.id);
  const key = generatePrivateKey();
  db.insertWallet({ id: "main", name: "Default", key });
  db.setTradingWallet("main");
  return { key, account: privateKeyToAccount(key).address.toLowerCase() };
}

test("a trading-only signer signs as itself and reads the account it trades for", () => {
  const main = generatePrivateKey(), agent = generatePrivateKey();
  const account = privateKeyToAccount(main).address;
  const signer = hlmod.agentSigner(agent, account);
  assert.equal(signer.address, privateKeyToAccount(agent).address);          // signs as the agent
  assert.equal(hlmod.accountOf(signer), account.toLowerCase());              // reads the account
  assert.equal(hlmod.isAgentSigner(signer), true);
  assert.equal(hlmod.isAgentSigner(main), false);
  assert.equal(hlmod.accountOf(main), account);
  assert.equal(typeof signer.signTypedData, "function");

  const ex = new HyperliquidExchange(signer);
  assert.equal(ex.address, account.toLowerCase());
  assert.equal(ex.tradingOnly, true);
  assert.equal(new HyperliquidExchange(main).address, account);
  assert.equal(new HyperliquidExchange(main).tradingOnly, false);

  assert.throws(() => hlmod.agentSigner(agent, "not-an-address"), /needs the address/);
  assert.throws(() => hlmod.agentSigner(main, account), /account's own key/);
});

test("a trading-only key is refused for moving funds before anything is sent", async () => {
  const signer = hlmod.agentSigner(generatePrivateKey(), privateKeyToAccount(generatePrivateKey()).address);
  await assert.rejects(() => hlmod.withdrawFunds(signer, 50), /cannot move funds/);
  await assert.rejects(() => hlmod.transferSpotPerp(signer, 5, true), /cannot move funds/);
  await assert.rejects(() => hlmod.approveAgent(signer, "0x" + "11".repeat(20), "x"), /needs the account's own key/);
});

test("preview changes nothing and says what would be replaced", async () => {
  const { account } = freshWallets();
  const hl = fakeHl();
  hl.approved.set(account, [{ address: "0x" + "22".repeat(20), name: AGENT_NAME }, { address: "0x" + "33".repeat(20), name: "other bot" }]);
  const p = await previewTradingOnlyKey("main", { hl });
  assert.equal(p.account, account);
  assert.equal(p.replaces, "0x" + "22".repeat(20));
  assert.equal(p.approved_now.length, 2);
  assert.equal(p.already, null);
  assert.equal(hl.calls.length, 0);
  assert.equal(db.listWallets().length, 1);
  await assert.rejects(() => previewTradingOnlyKey("nope", { hl }), /Wallet not found/);
});

test("create: approved by the account, confirmed with Hyperliquid, then used for trading", async () => {
  const { key, account } = freshWallets();
  const hl = fakeHl();
  const out = await createTradingOnlyKey("main", { hl, waitMs: 1 });

  assert.deepEqual(hl.calls[0].slice(0, 1), ["approveAgent"]);
  assert.equal(hl.calls[0][2], AGENT_NAME);
  assert.equal(out.account, account);
  assert.notEqual(out.agent_address, account);

  const tw = db.getTradingWallet();
  assert.equal(tw.id, out.wallet_id);
  assert.equal(tw.hl_account, account);
  assert.notEqual(tw.key, key);                                    // a new key, not the account's
  assert.equal(privateKeyToAccount(tw.key).address.toLowerCase(), out.agent_address);
  assert.equal(tw.show_on_portfolio, 0);                           // it holds nothing itself
  assert.equal(db.getWallet("main").key, key);                     // the main key is still there; removing it is a separate step

  // The engine now trades with it and reads the account
  const ex = await engine.getExchange(makeStrategy(db));
  assert.equal(ex.address, account);
  assert.equal(ex.tradingOnly, true);
  assert.equal(ex.signer.address.toLowerCase(), out.agent_address);

  assert.deepEqual(await checkTradingKey({ hl }), { applies: true, ok: true, account, agent_address: out.agent_address });
});

test("the trading key's end date is reported, and warned about two weeks ahead", async () => {
  const { account } = freshWallets();
  const hl = fakeHl();
  const out = await createTradingOnlyKey("main", { hl, waitMs: 1 });
  const DAY = 86_400_000, now = Date.UTC(2026, 10, 27);
  const until = days => hl.approved.set(account, [{ address: out.agent_address, name: AGENT_NAME, validUntil: now + days * DAY + 3_600_000 }]);

  until(90);
  let st = await checkTradingKey({ hl, now });
  assert.equal(st.ok, true);
  assert.equal(st.expires_on, "2027-02-25");
  assert.equal(st.days_left, 90);
  assert.equal(st.expiring, undefined);                            // too early to nag

  until(14);
  st = await checkTradingKey({ hl, now });
  assert.match(st.expiring, /expires on 2026-12-11 \(14 days left\)\. After that trades are refused/);
  assert.match(st.expiring, /needs your main wallet key in the app, or approve a new key on app\.hyperliquid\.xyz/);

  until(1);
  assert.match((await checkTradingKey({ hl, now })).expiring, /\(1 day left\)/);
});

test("create again replaces this app's earlier trading-only key for that account", async () => {
  const { account } = freshWallets();
  const hl = fakeHl();
  const first = await createTradingOnlyKey("main", { hl, waitMs: 1 });
  const second = await createTradingOnlyKey("main", { hl, waitMs: 1 });
  assert.notEqual(first.agent_address, second.agent_address);
  assert.equal(db.listWallets().filter(w => w.hl_account === account).length, 1);
  assert.equal(db.getTradingWallet().id, second.wallet_id);
  assert.equal((await hl.getAgents(account)).length, 1);           // same name: the old one was deregistered
});

test("create leaves the app as it was when the approval fails or cannot be confirmed", async () => {
  const { key } = freshWallets();
  await assert.rejects(() => createTradingOnlyKey("main", { hl: fakeHl({ failApprove: new Error("Must deposit before performing actions") }), waitMs: 1 }), /Must deposit/);
  await assert.rejects(() => createTradingOnlyKey("main", { hl: fakeHl({ neverLists: true }), waitMs: 1, attempts: 2 }), /does not list the new key/);
  assert.equal(db.listWallets().length, 1);
  assert.equal(db.getTradingWallet().id, "main");
  assert.equal(db.getTradingWallet().key, key);
  assert.equal(db.getTradingWallet().hl_account, null);
});

test("the main key can only be removed once a working trading-only key is in place", async () => {
  const { account } = freshWallets();
  const hl = fakeHl();
  await assert.rejects(() => removeMainKey("main", { hl }), /not trading with a trading-only key/);

  const out = await createTradingOnlyKey("main", { hl, waitMs: 1 });
  hl.approved.set(account, []);                                    // Hyperliquid dropped it (replaced, or the account emptied)
  const status = await checkTradingKey({ hl });
  assert.equal(status.ok, false);
  assert.match(status.reason, /no longer lists/);
  await assert.rejects(() => removeMainKey("main", { hl }), /main key was left in place/);
  assert.ok(db.getWallet("main"));

  hl.approved.set(account, [{ address: out.agent_address, name: AGENT_NAME }]);
  const removed = await removeMainKey("main", { hl });
  assert.equal(removed.removed, "main");
  assert.equal(db.getWallet("main"), null);
  assert.equal(db.getTradingWallet().id, out.wallet_id);           // trading is untouched
  await assert.rejects(() => removeMainKey(out.wallet_id, { hl }), /already a trading-only key/);
});

test("with no trading-only key in use, the health check does not apply", async () => {
  freshWallets();
  assert.deepEqual(await checkTradingKey({ hl: fakeHl() }), { applies: false });
});
