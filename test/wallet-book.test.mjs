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

test("a wallet can be renamed and the list put in the owner's order", async () => {
  fresh();
  const { renameWallet, reorderWallets } = await import("../wallet-book.mjs");
  await addWatchAddresses(A("7"), { label: "Cold", env });
  const cold = walletBook({ env }).find(e => e.address === A("7"));

  assert.deepEqual(renameWallet("other", "  Liquidity   wallet  ", { env }), { id: "other", name: "Liquidity wallet" });
  assert.equal(renameWallet(cold.id, "x".repeat(60), { env }).name.length, 40);
  assert.equal(entry("other").name, "Liquidity wallet");
  assert.throws(() => renameWallet("other", "   ", { env }), /needs a name/);
  assert.throws(() => renameWallet("vultisig", "V", { env: { VAULT_ADDRESS: A("ab") } }), /its own section of Settings/);
  assert.equal(db.getWallet("other").name, "Liquidity wallet");       // one name, wherever the wallet is shown

  assert.deepEqual(walletBook({ env }).map(e => e.id), ["main", "other", "agent", cold.id]);
  reorderWallets([cold.id, "other", "nope", "other"], { env });         // unknown and repeated ids are ignored
  assert.deepEqual(walletBook({ env }).map(e => e.id), [cold.id, "other", "main", "agent"]);   // the rest keep their place after
  reorderWallets(["agent", "main", "other", cold.id], { env });
  assert.deepEqual(walletBook({ env }).map(e => e.id), ["agent", "main", "other", cold.id]);
  assert.throws(() => reorderWallets(["nope"], { env }), /No wallets to order/);
  assert.equal(db.getTradingWallet().id, "agent");                    // order never changes who trades
});

test("combined views: the same asset is one row, tokens merge by contract only, positions never merge", async () => {
  const { mergeHoldings, mergeKey } = await import("../wallet-book.mjs");
  const h = (chainId, kind, symbol, amount, usdValue, contract = null, extra = {}) => ({ id: `${chainId}:${kind}:${contract ?? "native"}${extra.tokenId ? ":" + extra.tokenId : ""}`, chainId, kind, symbol, name: symbol, amount, usdValue, priceUsd: 1, contract, manual: false, ...extra });
  const wallets = [
    { address: A("1"), portfolio: { chains: [
      { holdings: [h(1, "native", "ETH", 1, 2000), h(1, "token", "USDC", 50, 50, A("c"))] },
      { holdings: [h(8453, "native", "ETH", 0.5, 1000), h(8453, "token", "USDC", 5, 5, A("d")), h(8453, "lp-v3", "WETH/VVV", null, 7000, A("e"), { tokenId: "9", parts: [{ symbol: "WETH", amount: 1, usdValue: 2000 }] })] },
    ] } },
    { address: A("2"), portfolio: { chains: [
      { holdings: [h(1, "token", "USDC", 20, 20, A("c")), h(1, "token", "USDC", 999, null, A("f")), h(1, "staked", "IMD", 10, 100, A("5"))] },
      { holdings: [h(8453, "lp-v3", "WETH/VVV", null, 30, A("e"), { tokenId: "9" })] },
    ] } },
    { address: A("3"), portfolio: null },
  ];
  const m = mergeHoldings(wallets);
  const row = (sym, contract) => m.asset.find(r => r.symbol === sym && (contract === undefined || r.wallets.length && r.rowKey.includes(contract)));

  const eth = m.asset.find(r => r.symbol === "ETH");
  assert.deepEqual([eth.amount, eth.usdValue, eth.chainId, eth.wallets.length], [1.5, 3000, -1, 2]);    // one asset across two chains
  const usdc = m.asset.filter(r => r.symbol === "USDC");
  assert.equal(usdc.length, 3);                                        // three contracts, three rows: a look-alike is never added in
  assert.deepEqual(usdc.find(r => r.contract === A("c")).wallets.map(w => w.address), [A("1"), A("2")]);
  assert.equal(usdc.find(r => r.contract === A("c")).usdValue, 70);
  assert.equal(m.pools.length, 2);                                     // the same position id in two wallets stays two rows
  assert.deepEqual(m.staking.map(r => r.symbol), ["IMD"]);
  assert.deepEqual(m.asset.map(r => r.usdValue).slice(0, 3), [7000, 3000, 100]);   // largest first
  assert.equal(m.asset.at(-1).usdValue, null);                         // unpriced last
  assert.notEqual(mergeKey(wallets[0].portfolio.chains[1].holdings[2], A("1")), mergeKey(wallets[1].portfolio.chains[1].holdings[0], A("2")));
});

test("the Wallets tab draws every wallet, and its page script is valid", async () => {
  const { renderWalletsPane, WALLETS_CSS } = await import("../wallets-page.mjs");
  const e = (id, name, address, over = {}) => ({ id, name, address, kind: "address", role: "watch", controller: null, ...over });
  const data = { address: A("1"), totalUsd: 2050, chains: [{ chainId: 1, totalUsd: 2050, dustHidden: 2, unpricedHidden: 7, warnings: ["prices delayed"], holdings: [
    { id: "1:native:native", chainId: 1, kind: "native", symbol: "ETH", name: "Ether", amount: 1, priceUsd: 2000, usdValue: 2000, contract: null, manual: false },
    { id: "1:token:c", chainId: 1, kind: "token", symbol: "<b>X</b>", name: "Odd", amount: 50, priceUsd: 0.000123, usdValue: 50, contract: A("c"), manual: false },
  ] }] };
  const cards = [
    { e: e("w1", "Cold & <safe>", A("1")), h: { data, at: Date.now(), loading: false, error: null }, lpElsewhere: false, counted: 2050 },
    { e: e("w2", "Smart", A("2"), { kind: "scw", controller: A("1"), controller_name: "Cold & <safe>" }), h: { data: null, at: 0, loading: false, error: "rpc down" }, lpElsewhere: false, counted: 0 },
    { e: e("w3", "Slow", A("3"), { role: "manual" }), h: { data: null, at: 0, loading: true, error: null }, lpElsewhere: false, counted: 0 },
  ];
  const { html, script } = renderWalletsPane({ cards });
  assert.equal((html.match(/class="wl-card"/g) ?? []).length, 3);
  assert.match(html, /value="Cold &amp; &lt;safe&gt;"/);                // names are escaped, in the field and everywhere else
  assert.doesNotMatch(html, /<b>X<\/b>/);
  assert.match(html, /\$2,050\.00/);
  assert.match(html, /\$0\.000123/);
  assert.match(html, /Could not be read/);
  assert.match(html, /Loading…/);
  assert.match(html, /controlled by Cold &amp; &lt;safe&gt;/);
  assert.match(html, /Left out: 2 holdings under \$0\.25 and 7 tokens with no known price/);
  assert.match(html, /Cold &amp; &lt;safe&gt;, Ethereum: prices delayed/);
  assert.match(html, /etherscan\.io\/address\/0xcccc/);
  for (const v of ["wallet", "asset", "pools", "staking"]) assert.match(html, new RegExp(`data-pane="${v}"`));
  new Function("document", "localStorage", "fetch", script);            // parses
  assert.ok(WALLETS_CSS.includes(".wl-card"));

  assert.match(renderWalletsPane({ cards: [], error: "no Alchemy key" }).html, /could not be read: no Alchemy key/);
});

test("the vault's other networks become wallet chains; Ethereum and Base are left to the wallet reader", async () => {
  const { vaultExtraChains, withExtraChains, countedUsd } = await import("../wallet-book.mjs");
  const extra = vaultExtraChains({
    ethereum: { native: 1, nativeUsd: 3000, tokens: [] },
    base: { native: 2, nativeUsd: 6000, tokens: [] },
    arbitrum: { native: 0.5, nativeUsd: 1500, tokens: [{ symbol: "ARB", balance: 100, usd: 50, contract: "0xabc" }, { symbol: "DUST", balance: 0, usd: 0, contract: "0xdef" }] },
    bsc: { native: 0, nativeUsd: 0, tokens: [] },
    akash: { symbol: "AKT", native: 10, nativeUsd: 0, tokens: [] },
  });
  assert.deepEqual(extra.map(c => c.chainId), [42161, "akash"]);
  assert.deepEqual(extra[0].holdings.map(h => [h.symbol, h.kind, h.usdValue]), [["ETH", "native", 1500], ["ARB", "token", 50]]);
  assert.equal(extra[1].holdings[0].usdValue, null);            // no price is not zero dollars
  const cached = { chains: [{ chainId: 1, holdings: [{ usdValue: 100 }], totalUsd: 100 }], totalUsd: 100 };
  const whole = withExtraChains(cached, extra);
  assert.equal(whole.totalUsd, 1650);
  assert.equal(countedUsd(whole), 1650);
  assert.equal(cached.chains.length, 1);                        // the cached copy is untouched
  assert.equal(withExtraChains(cached, []), cached);
});

test("a vault whose Ethereum address is also a listed wallet keeps its other networks", async () => {
  const { portfolioEntries, readEntries, _clearHoldingsCache } = await import("../wallet-book.mjs");
  _clearHoldingsCache();
  const atom = "cosmos1qurswpc8qurswpc8qurswpc8qurswpc8nn86qp";
  assert.match(atom, /^cosmos1/);
  const listed = { id: 1, source: "wallets", address: "0x" + "ab".repeat(20), show_on_portfolio: true, kind: "eoa" };
  const vault = { id: "vultisig", source: "vault", name: "Vultisig vault", address: listed.address, cosmos_address: atom };
  const entries = portfolioEntries([listed, vault]);
  assert.deepEqual(entries.map(e => e.id), [1]);                 // one wallet, one card
  const asked = [];
  const read = chainId => async a => { asked.push(a); return { address: a, chains: [{ chainId, holdings: [], totalUsd: 1 }], totalUsd: 1 }; };
  const got = await readEntries(entries, { evm: read(1), cosmos: read(118000), vaultBalances: { arbitrum: { native: 1, nativeUsd: 2 }, akash: { native: 9, nativeUsd: 9 } } });
  assert.deepEqual(asked.sort(), [listed.address, atom].sort());
  // Ethereum, Cosmos and Arbitrum, once each; Akash comes with the Cosmos reading, not twice.
  assert.deepEqual(got.get(1).data.chains.map(c => c.chainId), [1, 118000, 42161]);
});
