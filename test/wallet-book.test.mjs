import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import "./helpers.mjs";

const db = await import("../db.mjs");
const {
  walletBook, setRole, chooseTradingWallet, addWatchAddresses, findSmartWallets, removeWatched,
  parseAddresses, countedUsd, holdingsFor, _clearHoldingsCache,
} = await import("../wallet-book.mjs");
const { migrationStatus, moveKeysToKeychain } = await import("../key-migration.mjs");

const addr = key => privateKeyToAccount(key).address.toLowerCase();
const A = n => "0x" + String(n).repeat(40).slice(0, 40);
const env = {};

function fresh() {
  for (const r of db.listWalletBookRows()) db.deleteWallet(r.id);
  const main = generatePrivateKey(), other = generatePrivateKey(), agent = generatePrivateKey();
  db.insertWallet({ id: "main", name: "Default", key: main });
  db.insertWallet({ id: "other", name: "LBP", key: other });
  db.insertWallet({ id: "agent", name: "HL key", key: agent, hl_account: addr(main) });
  db.setTradingWallet("agent");
  return { main, other, agent };
}
const entry = id => walletBook({ env }).find(e => e.id === id);

test("existing wallets get an address, a kind and a role the first time they are listed", () => {
  const k = fresh();
  const book = walletBook({ env });
  assert.deepEqual(book.map(e => [e.id, e.kind, e.role, e.is_trading]), [
    ["main", "eoa", "manual", false],
    ["other", "eoa", "manual", false],
    ["agent", "hl_agent", "automated", true],
  ]);
  assert.equal(entry("main").address, addr(k.main));
  assert.equal(entry("agent").trades_for, addr(k.main));
  assert.deepEqual(entry("main").roles, ["manual", "automated"]);
  assert.deepEqual(entry("agent").roles, ["automated"]);
  assert.equal(JSON.stringify(book).includes(k.main.slice(2)), false);          // the list never carries a key
  assert.equal(db.listWalletBookRows().find(r => r.id === "main").address, addr(k.main));   // saved, so later listings need no key

  // A wallet that was the trading wallet before roles existed is the automated one
  db.setTradingWallet("other");
  db.setWalletMeta("other", { role: null });
  assert.equal(entry("other").role, "automated");
});

test("the vault and exchange accounts are listed from their own settings", () => {
  fresh();
  const book = walletBook({ env: { VAULT_ADDRESS: A("ab"), VAULT_ACTIVE: "false", VAULT_SHOW_ON_PORTFOLIO: "true", KRAKEN_API_KEY: "k", KRAKEN_API_SECRET: "s", SCHWAB_API_KEY: "k" } });
  const vault = book.find(e => e.id === "vultisig");
  assert.deepEqual([vault.kind, vault.role, vault.address, vault.show_on_portfolio], ["fast_vault", "manual", A("ab"), true]);
  assert.deepEqual(book.filter(e => e.kind === "exchange").map(e => e.name), ["Kraken"]);   // Schwab has no secret set
  assert.equal(walletBook({ env: { VAULT_ADDRESS: A("ab"), VAULT_ACTIVE: "true" } }).find(e => e.id === "vultisig").role, "automated");
  assert.throws(() => setRole("vultisig", "automated", { env: { VAULT_ADDRESS: A("ab") } }), /its own section of Settings/);
});

test("roles: only an automated wallet may trade, and the trading wallet cannot be made manual", () => {
  fresh();
  assert.throws(() => chooseTradingWallet("main", { env }), /set to Manual: strategies may not use it unattended/);
  assert.equal(db.getTradingWallet().id, "agent");

  setRole("main", "automated", { env });
  chooseTradingWallet("main", { env });
  assert.equal(db.getTradingWallet().id, "main");
  assert.throws(() => setRole("main", "manual", { env }), /is the trading wallet/);

  chooseTradingWallet("agent", { env });
  setRole("main", "manual", { env });
  assert.equal(entry("main").role, "manual");

  assert.throws(() => setRole("agent", "manual", { env }), /can only be Automated/);
  assert.throws(() => setRole("main", "owner", { env }), /Unknown role/);
  assert.throws(() => setRole("nope", "manual", { env }), /Wallet not found/);
});

test("watched addresses: no key, never sign, never trade, and stay out of everything that signs", async () => {
  const k = fresh();
  const links = async a => a === A("c") ? { isContract: true, owners: [addr(k.other)] } : a === A("d") ? Promise.reject(new Error("rpc down")) : { isContract: false, owners: [] };
  const out = await addWatchAddresses(`cold ${A("B")}, safe ${A("c")}\n${A("d")} and again ${A("b")} plus mine ${addr(k.main)}`, { label: "Cold", links, env });
  assert.deepEqual(out.added.map(a => [a.name, a.address, a.kind, a.controller]), [
    ["Cold 1", A("b"), "address", null],
    ["Cold 2", A("c"), "scw", addr(k.other)],
    ["Cold 3", A("d"), "address", null],                          // lookup failed: still added, as a plain address
  ]);
  assert.deepEqual(out.skipped, [{ address: addr(k.main), reason: "already listed as Default" }]);

  const cold = entry(out.added[0].id);
  assert.deepEqual([cold.kind, cold.role, cold.can_sign, cold.roles], ["address", "watch", false, ["watch"]]);
  assert.equal(entry(out.added[1].id).controller_name, "LBP");

  // Nothing that signs ever sees them
  assert.deepEqual(db.listWallets().map(w => w.id), ["main", "other", "agent"]);
  assert.deepEqual(db.listWalletRowsRaw().map(w => w.id), ["main", "other", "agent"]);
  assert.equal(db.getWallet(cold.id).key, null);
  assert.equal(db.getWallet(cold.id).watch_only, true);
  assert.throws(() => setRole(cold.id, "automated", { env }), /no key in the app, so it can only be watched/);
  assert.throws(() => chooseTradingWallet(cold.id, { env }), /no key in the app, so it cannot trade/);
  assert.throws(() => db.setTradingWallet(cold.id), /cannot be the trading wallet/);
  assert.equal(db.getTradingWallet().id, "agent");

  // The move of keys to the Keychain does not mistake them for keys
  assert.equal(migrationStatus().wallets.length, 3);
  assert.deepEqual(moveKeysToKeychain().moved, []);

  await assert.rejects(() => addWatchAddresses("nothing here", { env }), /No address found/);
  assert.equal((await addWatchAddresses(A("b"), { env })).added.length, 0);

  assert.throws(() => removeWatched("main", { env }), /Only a watched address/);
  removeWatched(cold.id, { env });
  assert.equal(entry(cold.id), undefined);
});

test("smart wallets a known wallet controls are found and added as watched", async () => {
  const k = fresh();
  const scw = A("e");
  const links = async a => a === addr(k.main) ? { smartWallets: [{ address: scw.toUpperCase().replace("0X", "0x"), kind: "Alchemy Modular Account v2", chainIds: [8453, 1] }] }
    : a === addr(k.other) ? Promise.reject(new Error("timeout")) : { smartWallets: [] };
  const out = await findSmartWallets({ links, env });
  assert.deepEqual(out.added.map(a => [a.name, a.address, a.controlled_by, a.chain_ids]), [["Default smart wallet", scw, "Default", [8453, 1]]]);
  assert.deepEqual(out.failed, [{ name: "LBP", error: "timeout" }]);
  const e = entry(out.added[0].id);
  assert.deepEqual([e.kind, e.role, e.controller, e.controller_name], ["scw", "watch", addr(k.main), "Default"]);
  assert.deepEqual((await findSmartWallets({ links, env })).added, []);          // not added twice
});

test("pasted text: every address once, whatever surrounds it", () => {
  assert.deepEqual(parseAddresses(`a ${A("1")},${A("1").toUpperCase().replace("0X", "0x")}\n(${A("2")}) 0x123 ${A("3")}ff`), [A("1"), A("2")]);
  assert.deepEqual(parseAddresses(""), []);
});

test("what counts toward the total: liquidity already on the Uniswap tab is not counted twice", () => {
  const p = { chains: [{ holdings: [{ kind: "native", usdValue: 40 }, { kind: "token", usdValue: 10 }, { kind: "token", usdValue: null }, { kind: "lp-v3", usdValue: 7000 }] }, { holdings: [{ kind: "lp-v4", usdValue: 5 }, { kind: "staked", usdValue: 1 }] }] };
  assert.equal(countedUsd(p), 7056);
  assert.equal(countedUsd(p, { lpCountedElsewhere: true }), 51);
  assert.equal(countedUsd(null), 0);
});

test("holdings are reused while fresh, refreshed behind an old answer, and a slow first read is not waited for forever", async () => {
  _clearHoldingsCache();
  let t = 1_000_000, calls = 0;
  const now = () => t;
  const fetcher = async a => { calls++; if (a === A("f")) throw new Error("rpc down"); return { address: a, n: calls }; };

  let r = await holdingsFor([A("a"), A("A"), A("f")], { fetcher, now });
  assert.equal(calls, 2);                                              // the same address twice is read once
  assert.equal(r.get(A("a")).data.n, 1);
  assert.equal(r.get(A("f")).data, null);
  assert.equal(r.get(A("f")).error, "rpc down");

  t += 60_000;
  await holdingsFor([A("a")], { fetcher, now });
  assert.equal(calls, 2);                                              // fresh: reused

  t += 5 * 60_000;
  r = await holdingsFor([A("a")], { fetcher, now });
  assert.equal(r.get(A("a")).data.n, 1);                               // the old answer is shown at once…
  assert.equal(r.get(A("a")).loading, true);                           // …while a new read runs
  await new Promise(res => setTimeout(res, 5));
  assert.equal((await holdingsFor([A("a")], { fetcher, now })).get(A("a")).data.n, 3);

  const slow = () => new Promise(() => {});
  const started = Date.now();
  r = await holdingsFor([A("9")], { fetcher: slow, now, maxWaitMs: 30 });
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual([r.get(A("9")).data, r.get(A("9")).loading], [null, true]);
});
