# CLAUDE.md — AgentSignal Trader

## Overview

Standalone local trading agent for [agentsignal.app](https://agentsignal.app) strategies.
Fetches live signals via x402, detects flips, and executes market orders on Hyperliquid perps.
Your private key never leaves your machine.

- **Repo**: `github.com/hoolibear/trader`
- **AgentSignal app**: `/Users/lancepitman/AgentSignal/` (separate repo)
- **Dashboard**: `http://localhost:4100` (run `npm run dashboard`) — listens on 127.0.0.1 only
- **Desktop app**: `npm run app:build` → `dist/mac-arm64/AgentSignal Trader.app` (spec: `docs/electron-app.md`)
- **Bug log**: `docs/bugs-to-research.md` — engine bugs fixed 2026-11-10 and what is still open

## Roadmap

### Phase 1 — Hardening
- [ ] Balance pre-flight check — guard against orders with insufficient funds
- [ ] Circuit breaker — halt trade runner on repeated exchange errors

### Phase 2 — AgentSignal Integration (Vercel)
- [ ] Migrate UI: `dashboard.mjs` → Next.js App Router + React components
- [ ] Migrate scheduling: PM2 cron → Vercel Cron Jobs → API routes
- [ ] Migrate database: SQLite → Neon Postgres
- [ ] Migrate wallet: `AGENT_PRIVATE_KEY` → browser wallet (Wagmi/RainbowKit)
- [ ] x402 payment flow: client-side wallet signs, API route relays

### Phase 3 — Key Management (VultiSig MPC) ✅ COMPLETE
- [x] Fast Vault (2-of-2) — `VAULT_ACTIVE=true`, `VULT_FILE_PATH`
- [x] VultiSig SDK for HL EIP-712 signing
- [x] VultiSig for x402 payment signing
- [x] Circuit breaker: halt if VultiServer unreachable

### Phase 3b — VPS-hosted Trader
- [ ] Vault onboarding UI in AgentSignal dashboard
- [ ] Per-user Neon Postgres DB
- [ ] VPS cron replacing PM2
- [ ] Multi-tenancy model (shared process vs per-user)

See `docs/vps-trader.md` for full architecture, open questions, and Engine comparison.

### Phase 4 — Ticker Signal Engine (Bring-Your-Own-Key AI)
- [ ] `ticker-signal/` scaffold (providers/, prompts/, score.mjs)
- [ ] Venice provider (primary — privacy-preserving)
- [ ] Alchemy + CoinGecko providers (on-chain + market data)
- [ ] xAI/Grok or Anthropic provider (inference)
- [ ] Composite score (−5 to +5) as new condition source: `{ "source": "ticker_signal", "field": "score", "op": "<=", "value": -2 }`
- [ ] Settings page for user-supplied inference API keys
- [ ] Score surfaced read-only on AgentSignal strategy detail page

---

## To Do

- [ ] **Balance pre-flight check** — in `runGuards()` before orders: call `getAccountState()`, read `marginSummary.withdrawable`, compare to `sizeUsd / leverage`. Block + log if insufficient. Add `getBalance()` to `HyperliquidExchange` and other exchange classes.

## Commands

```bash
npm run setup        # interactive setup wizard (first-time)
npm run dashboard    # local control panel at localhost:4100
npm run restart      # restart the PM2 dashboard process only (not the traders)
npm test             # engine, scheduler and run-lock tests (fake exchange, no network)
npm run app:dev      # desktop app from source (app:dev:dry = no orders)
npm run app:build    # build the unsigned Mac app into dist/
npm start            # start all PM2 processes
npm run trade        # manual one-shot run (all strategies)
node trader.mjs --dry-run          # simulate: no orders, nothing written (or TRADER_DRY_RUN=1)
node trader.mjs --crypto-only      # only crypto strategies
node trader.mjs --stocks-only      # only stock/ETF strategies
```

## Seeing a change in the desktop app
The owner runs the **built** app (`dist/mac-arm64/AgentSignal Trader.app`), which is a copy of the source made at build time. After any change: quit the app, `npm run app:build`, open it again. Tell the owner that, not `app:dev`. `npm run app:dev` runs a throwaway copy straight from `.app-stage/` for a quick look (`app:dev:dry` signs nothing); it cannot run beside the built app (same port 4100, same `data/runner.lock`). `npm run restart` is only for the PM2 dashboard.

## Release .dmg (2026-12-04, `scripts/release-mac.mjs`)
`npm run app:dmg` → `dist/release/`: Developer ID signed, hardened runtime (`scripts/entitlements.mac.plist`), notarised, stapled; names no folder of this machine (`--release`). Needs a "Developer ID Application" certificate and `xcrun notarytool store-credentials agentsignal-notary`. `-- --unsigned` tests packaging only; that was built once (166 MB). **Signing and notarising have not been run yet.** arm64 only, no auto-update. The owner's `dist/mac-arm64` app is not touched.

## Colour (2026-12-04)
One hue: the brand turquoise `#a8f1f7` and its shades (`#d9fbfd` warnings, `#6fdbe6`, `#38c0cf`, `#1f9fb0`, `#17808f`; chart parts in `VENUE_COLOURS`). Green `#4ade80` and red `#f87171` are for profit and loss, success and failure. **No other hues** (no amber, orange, purple, blue); a warning says what is wrong in words, not colour alone. **No emojis anywhere** (owner, 2026-12-04); plain marks such as ✓ ✗ → are fine. `monitor/` was not changed.

**Range gauge** (`range-gauge.mjs`; Yield table and the Dashboard Pools tab; `evm/` positions carry `currentTick` and `range`, a local addition to the toknwrks port): replaces the In/Out of Range badge. Turquoise, bright at mid-range, dark at the edges; marker = current tick between `tickLower` and `tickUpper`; "Near min/max" within 15%; red and "Below/Above range by x%" when out.

## Dialogs (one style, 2026-12-03)
Owner: "All our modals should follow same style." Every dialog in the app is the standard modal, defined once in the dashboard's base CSS:
- `.modal-overlay` (add `open`, or set `style.display = "flex"`) › `.modal` › `.modal-title`, `.modal-body`, `.modal-actions`.
- Buttons: `.modal-cancel`, and one of `.modal-confirm-green` (go ahead), `.modal-confirm-red` (remove, close a position), `.modal-confirm-amber` (sell to open).
- `.modal.modal-flow` is the same box for free-form content (an `<h3>`, text, a form, a QR code): wider (560px) and it scrolls.
- Moved onto it that day, look only, no logic changed: the vault signing dialog (`vault-dialog.mjs`), Manage position and Add a pool (`lp-page.mjs`), vault shares in Settings (`vaults-page.mjs`), the Cosmos claim / move / swap dialogs (`cosmos-page.mjs`), the Hyperliquid trading-only key and Move keys dialogs, the fade order dialog, the review's Apply dialog, and the Swap page.
- A page may keep classes for what is inside a dialog (`.vd-qr`, `.vs-dialog dl`, `.ca-amount`). It must not define its own overlay, box, heading or button look. No browser `confirm()`, no `<select>` for choosing a wallet or an address.

## Limit orders by hand on Kraken and Coinbase (built 2026-12-03)
The owner remembered being able to place, edit and cancel limit orders there and found only "→ USDC" at market on the asset rows. What existed (and still does): **edit and cancel on Portfolio → Orders** (every open limit order on Hyperliquid, Kraken, Coinbase, Alpaca, Schwab), and **placing only through a strategy** (Strategies page, Open Long / Open Short → Limit, at the strategy's own size). There was no way to place one for an asset simply held.
- `exchange-orders.mjs`: `limitOrderInfo` (price now, what is free; reads only) and `placeLimitOrder`. Portfolio → Kraken and Coinbase tabs: a **Limit** button on each asset row and **New limit order** above the table (for an asset not held yet). The dialog is the standard modal: Sell / Buy, amount with Max, price with Market, what it comes to. After placing, the page reloads on the Orders tab.
- Routes: `GET /api/limit-order/info?exchange=&asset=`, `POST /api/limit-order` (`confirm: "PLACE"`).
- **Rules (do not regress):** owner's click only. Spot, nothing borrowed: a sale is refused above what is free, a purchase above the free dollars, both read from the exchange at that moment (Kraken: `BalanceEx`, balance less `hold_trade`, paid in USD; Coinbase: available balance, USD + USDC). A price more than 5% through the market (`MAX_THROUGH_PCT`: a buy above, a sale below) is refused as a likely slip; within that it is placed and the dialog says it fills at once. Dollar pairs only. Dry-run places nothing. A refused order writes no history row.
- History: `LIMIT ORDER PLACED: … on Kraken [manual]`, strategy id `manual`. **A fill is not followed**: the order belongs to no strategy, so nothing in the app watches it (`manual-orders.mjs` follows only a strategy's resting orders).
- Checked 2026-12-03 in dry-run against the owner's real accounts: the info read works on both exchanges and the dialog draws. **No order has been placed with it.** Kraken's and Coinbase's own rounding rules (price and size steps, minimum size) are not applied here: the exchange refuses and its message is shown.
- Not built: following fills into the history, stop or stop-limit orders, pairs quoted in anything but USD, post-only, Crypto.com (its client refuses limit orders).
- Tests: `test/exchange-orders.test.mjs`.

Since 2026-12-04 the Coinbase, Kraken, Crypto.com, Schwab, Wallets and Pools tabs have the same value chart (`tabCharts`), cut from the same saved points; the pools figure is only saved from that day.

## Staking contracts card on the Yield page (fixed 2026-12-03)
`GET /api/staking-balance` reads one staking contract for one address by trying the function names such contracts use. Two things were wrong when the owner added ImdoStaking (Ethereum, `0xB92B…e93b`):
- The balance function there is `stakedBalance(address)`, which was not on the list (`STAKED_FNS`; `staked` and `depositOf` were added with it). Rewards there come in several tokens: `rewardTokens()` and `earned(account, token)`, where the zero address is ETH. The route now returns `rewards: [{ token, symbol, amount, usd }]` for such a contract and `earnedUsd` is their sum. The staked token is found under `stakingToken`, `stakeToken`, `token`, `asset`, `imdo`, and its decimals are used when the staking contract has none.
- The page asked `/api/wallets`, which lists key wallets only, so a stake held by a vault share, the Vultisig vault or a watched address read as nothing. It now asks every EVM address on the wallet list (`/api/wallet-book`, Hyperliquid trading-only keys left out).
- Chains: Base, Arbitrum, Ethereum and, since the same day, **Robinhood Chain** (the route uses `lpClient` from `lp/chains.mjs`; prices are asked of DefiLlama under `robinhood:<token>`). No staking contract on Robinhood Chain has been read yet.
- A staked token with no market price (IMDO) shows its amount and no dollars, and adds nothing to the "Total Staked" tile. Not built: pricing such a token from its own pool, a claim button.

## Imported exchange history, FIFO (2026-12-04)
History → "Import exchange history" reads everything Kraken (ledger), Coinbase (Advanced Trade fills plus the v2 account feed) Schwab (transactions, a year at a time) and Crypto.com (trades, about six months; never run with a real key) hold, into `exchange_fills` (apart from `trades`; re-running adds only what is new). `fifo.mjs`: Kraken, Coinbase and Crypto.com share one pool of lots, Schwab its own; what has no known purchase is "cost unknown", never zero cost; Kraken margin entries keep Kraken's own figure; rollovers and fee-only entries are financing fees (in P&L, not counted as sales). Kraken reports `count: 250000` when more results remain than a page holds: a placeholder, the true count shows on the last page. Schwab expired, assigned and exercised options close at $0 (an assigned option's premium is not folded into the stock's cost); after a split or rename the cost is unknown. Not a tax report. **Controls** (History → Import settings…, and Edit on a row; `import-settings.mjs`): show or hide, which exchanges to import, start date (default 2026-01-01; older fills still give cost), first-in-first-out or average cost, delete an exchange's imported rows, and per entry: leave out, set its value, or set the cost per unit of a sale with no known purchase. Corrections live in `fill_corrections`, apart from the imported rows: importing and deleting leave them.  Reads only. Tests: `test/trade-import.test.mjs`.

## Portfolio top cards (2026-12-04, `money-summary.mjs`)
**YTD P&L** = Hyperliquid fills after fees + funding, this year's imported exchange history, the app's log for other venues, and the year's collected fees and rewards. No percentage (a return would need deposits and withdrawals). **Rewards & fees collected** = pool fees, Cosmos claims the app made, rewards and interest in imported history (Kraken rewards in coins have no price and are counted as "not priced"). Click either for its breakdown. The USDC card became a footer on the Portfolio page, "HL USDC Balance", Hyperliquid only. Tests: `test/money-summary.test.mjs`.

## Navigation (2026-12-04)
The app opens on **Dashboard** (the page called Portfolio until then; URL still `/portfolio`, and these notes still say "Portfolio" in older entries). **Positions** is a tab of the Strategies page (`/strategies?tab=positions`; `/positions` redirects there).

## Dashboard: open P&L, loader, setup steps (2026-12-04)
- **Open P&L** on the Coinbase, Kraken and Crypto.com tabs: balances only come from the exchange, so cost is the imported history's open lots (`openLots` in `fifo.mjs`, `holdings-pnl.mjs`; newest lots, pooled across the three). Unknown cost is left out and marked "part". As fresh as the last import. Schwab shows its own open P&L next to Day P&L.
- **Loader:** `/portfolio` answers at once with a pulsing logo (`loading-page.mjs`) which goes to `/portfolio?ready=1`.
- **Setup steps** (`onboarding.mjs`): a checklist on the Dashboard until there is a wallet or exchange, both keys (Alchemy, agentsignal.app) and a strategy. Can be hidden once there is a wallet or exchange.

## Schwab tab: Trade and Options by hand (2026-12-04, `schwab-orders.mjs`, `schwab-page.mjs`, **no order sent with it yet**)
Shares: market or limit, never sold short. Options: limit only, buy/sell to open/close, from a chain (20 strikes, 90 days) or a position's Close button. Review, then send (`confirm: "PLACE"`); routes `/api/schwab/{info,order-preview,order}`. Closing is capped at what is held; a limit far through the market is refused; an uncovered call is warned, not refused (Schwab's approval level decides). Orders go to `SCHWAB_ACCOUNT_HASH` or the first account. "Sent" is not "filled". The Orders tab cannot edit an option order (cancel and place again). Tests: `test/schwab-orders.test.mjs`.

The "Total Value" card under each chart on the Coinbase, Kraken and Crypto.com tabs was removed the same day.

## Signal spend (2026-12-04)
The x402 signal spend cards are at the bottom of the Strategies page (`signalSpendHtml`), no longer on the Dashboard.

## History page: venues and exchange stop fills (2026-12-04)
Each `trades` row keeps its `exchange` (`insertTrade` fills it); `tradeVenue` in `trade-history.mjs` places older rows (a removed strategy's row that says nothing counts as Hyperliquid). Strategy signal tables sit under their own venue's tab. Opening History also writes down Hyperliquid stop and take-profit orders that filled on the exchange (last 90 days, once each, `fill_hash = hl-order:<oid>`; read only). Not covered: stops on other exchanges, and a stop that fired is only recorded when History is opened.

## Files

| File | Purpose |
|---|---|
| `trader.mjs` | CLI runner (PM2) — picks due strategies, calls the engine |
| `execution.mjs` | **Trading engine** — signal fetch, entry gate, orders, native stop, TP/trail. The only place trade logic lives; CLI, dashboard and desktop app all call it |
| `scheduler.mjs` | In-process scheduler used by the desktop app (replaces PM2 cron) |
| `runlock.mjs` | `data/runner.lock` — one runner at a time (app vs CLI/PM2) |
| `paths.mjs` | `TRADER_HOME` → `.env` and `data/` location (default: repo) |
| `markets.mjs` | `isCrypto()` + crypto ticker list |
| `analyst.mjs` | "Use my Claude Code": runs the user's local `claude -p` (their own sign-in, tools off, API key env stripped) to explain alerts. Off by default; `CLAUDE_ANALYST*` in `.env`, Settings → Claude Code tab. Advisory only — never trades |
| `monitor/` | Read-only VPS watchdog with Telegram alerts (address only, no keys). Deployed on the worker VPS at `~/trader-monitor/` |
| `electron/main.mjs` | Desktop app shell: tray, window, notifications |
| `scripts/stage-app.mjs` | Builds `.app-stage/` for Electron. Never run `electron-rebuild` (it wipes the repo's SQLite binary) |
| `swap/` + `swap-page.mjs` | The Swap page: Uniswap Trading API, SwapKit and Osmosis behind one card. See "Swap page" |
| `dashboard.mjs` | Local web dashboard (HTTP server, no framework) |
| `db.mjs` | SQLite via better-sqlite3: strategies, signals, trades, alerts |
| `hyperliquid.mjs` | Hyperliquid client (`@nktkas/hyperliquid` + viem) |
| `vultisig-vault.mjs` | VultiSig Fast Vault signing |
| `setup.mjs` | Interactive setup wizard |
| `ecosystem.config.cjs` | PM2 config (3 processes) |

## PM2 Schedule

| Process | Args | Cron | When |
|---|---|---|---|
| `trader` | `--stocks-only` | `31 13 * * 1-5` | 9:31 AM ET, weekdays |
| `trader-crypto` | `--crypto-only` | `*/5 * * * *` | every 5 min, 24/7 — each strategy then runs on its own `interval_minutes` |
| `trader-dashboard` | — | always-on | — |

## Crypto Detection

`isCrypto(symbol)` in `markets.mjs` strips `-USD`/`/USD` and checks against `CRYPTO_TICKERS` set (50 tickers). Mirrored in `dashboard.mjs` for activation modal schedule display.

## Entry Gate & Adaptive Risk (scalpers)

`confirmEntry()` in `execution.mjs` — runs before every new scalper entry, never blocks exits. Fails open on candle fetch errors.

| Layer | Check | Threshold |
|---|---|---|
| L3 ATR regime | ATR(14) vs ATR(50) | Block if ATR(14) > 1.5× ATR(50) |
| L4 BTC macro | BTC 4h candle change | Block if BTC down > 2.5% |

L1 (RSI band) and L2 (EMA50) were removed on purpose — they blocked mean-reversion entries. Do not restore without asking.

**Adaptive SL:** `1.5 × ATR(14) / price × 100`, clamped [3%, 15%], written to `strategies.sl_pct_adaptive` at entry and cleared on close. The user's `sl_pct` is never overwritten. `strategies.sl_fixed = 1` switches the adaptive stop off for that strategy: the user's `sl_pct` is the stop (set in the DB, no dashboard control yet). A local `tp_pct` / `trail_pct` of `0` switches take-profit and trailing off even when the strategy's risk block on AgentSignal sets them. See `docs/entry-gate.md`.

## Execution Rules (do not regress)

- **Entry order of work:** place order → check fill (`parseFill`) → record trade + TP state → place native stop. A stop failure must never lose the trade record.
- **Stop fails:** keep the position, raise alert `stop_missing`, `ensureNativeStop()` retries every run.
- **Position found with no stop and price past the stop level:** place nothing, raise `stop_breached`.
- **Guards (cooldown, max size) apply to entries only.** Exits are never blocked.
- **Prices to Hyperliquid go through `formatHlPrice()`** (5 significant figures, `6 − szDecimals` decimals). Never `toPrecision()` — a 6-figure trigger price is rejected as `Invalid TP/SL price`.
- **Entry orders are not retried** (not idempotent). Closes are.
- **The server signal never closes a position that has its own exit rules.** The server does not know a position is open; for scalpers its FLAT only means "entry rule not true now". Position open + local check unavailable (rules not loaded, no candles, no price) → hold, raise `local_check_failed`, retry next run. See `hasOwnExitRules()` / `mustHoldWithoutLocalCheck()`.
- **Scalpers enter on signal + no position, no flip needed.** Signal events are `flip` only when the signal changed.
- **TP/trail is direction-aware.** `tp_state.high_water` = best price seen (lowest for a short).
- **Alerts** (`alerts` table) surface as a dashboard banner and desktop notifications.
- **The local rule check (`tryLocalEval`) must agree with agentsignal.app on entries (fixed 2026-12-02).** It evaluates price, RSI, SMA and EMA conditions and the two funding-rate gates. Every other entry gate is in `SERVER_ONLY_GATES` (Crypto RADAR, funding-crowded, SMA-200, COMPASS): with one set and no position open it returns null and the server's signal is used ($0.01 a check while flat). Before this the SMA-200 and COMPASS gates were never read, and a strategy with long rules only skipped the funding gates too, so the app could open positions the site blocks. **A gate added on the site must be added to that list or evaluated here.** Also fixed: an SMA/EMA condition with no period means 50, as on the site (`periodOf`; it read 14), and candles are fetched for 3× the longest period (SMA(200) on the old fixed 100 candles had no value and read false for ever).

## Signal Flow

1. Fetch from `AGENT_SIGNAL_URL/api/strategy/:id/signal` via x402 ($0.01 USDC on Base)
2. Store in SQLite `signals` table
3. Compare to prior — if unchanged, hold
4. If flipped: FLAT→LONG = buy, LONG→FLAT = close, LONG→SHORT = close+short, SHORT→LONG = close+long
5. No trade this run → position upkeep: trail/TP check, then make sure the native stop is resting

## Hyperliquid Notes

- **SDK**: `@nktkas/hyperliquid` + viem WalletClient — do NOT use custom EIP-712 (derives wrong address)
- **Asset index**: `order.a` must be a number — use `InfoClient.meta()` to resolve ticker → index
- **unifiedAccount mode**: spot + perp USDC are ONE balance. `clearinghouseState.withdrawable` = 0 and meaningless. Real available = `spotUsdc − marginSummary.totalMarginUsed`. Do NOT use `withdrawable + spot` (double-counts). `usdClassTransfer` is blocked.
- **default mode**: perp and spot are separate. Sweep spot→perp with `usdClassTransfer({ toPerp: true })` before withdraw.
- Dashboard funding code branches on abstraction mode — unified skips Spot→Perp button.
- **Leverage has a maximum per asset** (VVV 3x, NEAR 10x, BTC 40x; `meta.universe[].maxLeverage`). `getMaxLeverage()` / `leverageRefusal()` in `hyperliquid.mjs`. `setLeverage` refuses above it before anything is sent, saving a strategy refuses it (`leverageProblem` in `dashboard.mjs`), and both strategy forms switch off the choices above it (`limitLeverage`, `GET /api/max-leverage`). Built 2026-12-02 after a 10x VVV order was refused by the exchange with an unclear message. A failed lookup refuses nothing. A strategy already saved above its asset's maximum is not changed; it is refused at its next entry.

## x402 Payments

- `$0.01` USDC per signal fetch on Base mainnet
- Requires USDC on Base at the signing wallet address
- Dashboard positions page shows Base USDC balance + estimated total spend

## Dashboard Features

- Activate/deactivate strategies (styled confirm modal — no browser `confirm()`)
- Status column ℹ popover explaining execution flow
- Activation modal shows correct schedule (hourly vs market open) by symbol
- `parseSchedules()` reads cron from `ecosystem.config.cjs` at runtime
- Positions page: open HL positions + x402 spend tracker

## SQLite Schema (`data/trader.db`)

```sql
strategies (id, name, symbol, leverage, position_size_usd, exchange, interval_minutes, last_run_at, active,
            sl_pct, sl_fixed, sl_pct_adaptive, tp_pct, trail_pct, max_size_usd, cooldown_minutes, risk_mode, stop_order_id, …)
signals    (strategy_id, date, signal, price, notes)  -- UNIQUE(strategy_id, date)
trades     (strategy_id, date, action, asset, size, price, leverage, pnl, result_json, fill_hash)
alerts     (strategy_id, code, level, message, created_at, resolved_at)  -- one open per strategy+code
```

Also: `tp_state`, `signal_events`, `signal_fetches`, `wallets`, `vault_watchlist`, `staking_contracts`, `snapshots`.

- `active` is INTEGER 0/1 (not boolean)

## Environment Variables (`.env`)

```
AGENT_PRIVATE_KEY      # 0x-prefixed EVM key (fallback when VAULT_ACTIVE=false)
AGENT_SIGNAL_URL       # https://agentsignal.app (or http://localhost:3001 for local dev)
HL_POSITION_SIZE_USD   # notional trade size in USD (e.g. 10)
VAULT_ACTIVE           # true = use VultiSig Fast Vault instead of raw key
VULT_FILE_PATH         # path to vault file (required when VAULT_ACTIVE=true)
COINGECKO_API_KEY      # optional, for rate limit relief
```

## Liquidation Note

Trader checks positions only when it runs — no real-time monitoring. Protection between runs is the native stop order on Hyperliquid, when one is resting. If price moves sharply between runs at leverage, Hyperliquid's engine handles liquidation. The entry gate (L3 ATR regime + L4 BTC macro) reduces the chance of entering into a move that leads to liquidation, but does not prevent it once in a position.

## Strategy Review (built 2026-11-27)

Why: a NEAR scalper lost five positions in a row with a sell rule (RSI ≥ 80 AND +10%) that was never true, a buy rule true on 61% of candles, and four stop-outs the app's trade log never recorded. Finding that took a developer an afternoon. A review does it in seconds for someone who is not one.

- `review.mjs` — the engine. No AI in the numbers. Rebuilds positions from the **exchange's fills** (the app's `trades` table misses stop orders that fire on the exchange), replays the rules over the period, measures uptime from `signal_events`, lists settings that differ between this app, agentsignal.app and the resting stop order, and calls the site's `POST /api/scalper/check` for a two-year rule check and variation test (sent with this app's own leverage/stop/take-profit laid over the site's). `buildFindings()` turns that into plain sentences.
- `journal.mjs` — the trade journal (built 2026-12-02). A review only looks back 30 days and recomputes positions each time; every review now also stores its **closed** positions in `trade_journal` (one row per position, `UNIQUE(strategy_id, open_ms)`), with what the entry rule read on the last candle closed before it opened (`readingsAt` in `review.mjs`), the Hyperliquid funding rate at that moment (mean of the 8 hours before, % a year) and the rules and settings in force. A stored row is never rewritten: a later review, run after the rules changed, must not replace what the position was opened on. `summarise()` reports the overall result, the result by how positions ended, and for each entry reading the lower half of its values next to the upper half. It reports and never recommends; under 10 positions in a group it says the difference is not evidence. Shown as the Journal card on the review page (`REVIEW_FORMAT` 4). Not in it yet: positions opened before the review period, the site's funding regime and cascade risk (those have no history to look up), COMPASS/RADAR at entry.
- `strategy_reviews` table — every review, with a snapshot of the rules and settings it looked at. The next review reports what changed since and how trading went after. This is the memory that makes it a loop rather than a repeatable report.
- `review-page.mjs` + `/review?id=` — the page. Magnifier button on each strategy row. `POST /api/review`, `POST /api/review/summarise`.
- Skills (`analyst.mjs`): `SKILLS` lists what Claude Code does for the app. `alert_explainer` (existing, `CLAUDE_ANALYST`) and `strategy_reviewer` (`CLAUDE_SKILL_REVIEWER`), which writes a summary from a saved review. Every skill goes through `runClaude`: all tools off, shared daily cap. To add a skill: an entry in `SKILLS`, a prompt, a function that gathers its facts.
- Schedule: `REVIEW_SCHEDULE=weekly` reviews each active strategy weekly, and after three losing closes in a row (`losingStreak` reads the app's own log: an entry logged while a position is still shown open means the exchange closed the last one). Runs from `electron/main.mjs` every 30 minutes; the result is an ordinary `review_ready` alert.

Rules for this feature (do not regress):
- **A review only reads.** It never places, changes or cancels an order, and never changes a rule or a setting. The tests assert `exchange.calls.length === 0`.
- **It reports; it does not recommend.** Prompts and findings lay out what happened and what testing showed. "No variation beat the current rules in all three periods" is a normal, frequent result and is stated as such.
- **Applying a variation (`review-apply.mjs`) happens only on the owner's click**, never on a timer and never by Claude. The page first shows a preview: what changes on agentsignal.app, what changes in this app, and what it means for an open position (a changed sell rule is checked against it at the next run; leverage, stop and take-profit apply from the next position). What it replaces is saved on the review (`applied`) and **Undo** puts it back. It updates the strategy on the site (PUT, as the owning account via `AGENT_API_KEY` or a signed wallet proof) and the matching settings here. It still never places, changes or cancels an order.
- Apply is refused when: the app is not connected to the owning account (`owner.yours` from the site), the rules on the site changed since the review, a newer review exists, or a change from that review is already applied.
- Each strategy shows which agentsignal.app account owns it (`facts.owner`, a short wallet address or masked email from `GET /api/strategy/[id]`).
- The variation table leads with the site's **verdict** (fixed rules, at most one row named "Held up best", pinned under the current rules; rows that lost in two or more periods are greyed). Figures have leverage taken out so rows compare. The user asked for this because eleven à la carte rows were impossible to choose between. A pinned row's Apply button still carries its original index in the saved review. Reviews saved before the site sent a verdict render the old way.
- **The learning loop (2026-11-27).** The user's aim is a better system, not protecting large money, so the learning side was built before loss limits:
  - *Contract.* An applied change is judged after 10 closed positions or 30 days (`CONTRACT`), fixed at apply time. Until then the review reports progress and offers no other change (`refusal()`; one change at a time). Undo ends the trial.
  - *Fair comparison.* `changeFacts()` asks the site to simulate the rules that were replaced and the rules that replaced them over the same days since the switch (`POST /api/scalper/check { compare }`). Those days did not exist when the change was chosen.
  - *Watch.* `watchVariation()` follows a variation on live prices without applying it; each review simulates it next to the trading rules from the day the watch began. It is void if the rules are changed some other way. It can be applied later from its own record (`index: "watch"`).
  - *Held-back period.* The site's verdict chooses on the first two periods and only checks on the third (`failed_check` when the chosen row loses there).
  - Not built: loss limits / auto-pause, a scorecard across changes, live paper fills (the watch is a simulation on closes).
- **Who pays for what (2026-12-05).** The figures are free for everyone. The summary is written by the owner's own Claude Code when Strategy reviewer is on; otherwise, with `AGENT_API_KEY` set, `summariseReview` asks the site (`POST /api/review/summarise`), which answers for an **alpha plan only**, with the site's Claude key, 20 a day per account; `strategy_reviews.summary_by` says which wrote it. That path sends the review's figures to the site, and the page says so. The instructions live on the site, never in the request. Scheduled reviews are summarised only by the owner's own Claude Code. The site allows 6 reviews an hour per IP (variation test or comparison), 40 for an alpha account; the app sends its key with those calls (`siteHeaders` in `review.mjs`). **Site side not deployed or run live yet.**
- New top-level modules must be added to `scripts/stage-app.mjs` or they are missing from the built app; `test/stage.test.mjs` checks this.
- Reviews read fills only from Hyperliquid so far (`exchange.getFills`). Other exchanges get a review without positions.

## Where keys are kept (built 2026-11-27, branch `keys-to-keychain`)
- On a Mac, wallet keys and the Vultisig vault password are in the macOS Keychain (`secrets.mjs`, service "AgentSignal Trader", names `wallet:<id>` and `vultisig-pass`). `wallets.key` holds the marker `keychain`; `.env` has no `AGENT_PRIVATE_KEY` or `VULTISIG_PASS` line.
- Callers still read `wallet.key`: `listWallets()`, `getWallet()` and `getTradingWallet()` in `db.mjs` fill it in from the Keychain. Do not query the `wallets` table directly for a key. `listWalletRowsRaw()` is for the move and its status only.
- `key-migration.mjs`: `moveKeysToKeychain()` (copy, read back from the Keychain, compare addresses, only then remove from the database and `.env`, then VACUUM and search the app's files), `migrationStatus()`, `vaultPassword()`, `saveVaultPassword()`. The move is a button in Settings → Wallets (`POST /api/keys/move`, confirm "MOVE"); it is never run automatically or by an assistant on the owner's real data.
- Until an install has been moved, keys still in files are read from there (`execution.mjs` falls back to `AGENT_PRIVATE_KEY`). Nothing new is written to a file on a Mac: `writeEnvValues` drops those two names, and no key is copied into `process.env`.
- The Claude child process (`analyst.mjs`) is started without any variable whose name looks like a key, secret, password or token.
- No Keychain (Linux): keys stay in the database column as before.
- Tests use `TRADER_SECRET_STORE=memory`. A scratch copy that must use the real Keychain needs its own `TRADER_KEYCHAIN_SERVICE`, or it shares item names with the real install.
- Not covered: exchange API keys (Kraken, Coinbase, Alpaca, Schwab) and `AGENT_API_KEY` are still in `.env`.
- Limit: any program running as this user can ask the Keychain. This closes leaks through files and backups only.


## Wallet list: kinds, roles, watched addresses (W1, built 2026-11-27, branch `wallet-kinds`)
- `wallet-book.mjs` is the one list of every wallet. Each entry has a **kind** (how it signs: `eoa`, `hl_agent`, `fast_vault`, `scw`, `address`, `exchange`) and a **role** (what the app may do: `watch`, `manual`, `automated`). Rules live there, not in the pages: no key means `watch`; a key wallet is `manual` unless the owner says `automated`; only an `automated` wallet can be chosen as the trading wallet (`chooseTradingWallet`); the trading wallet cannot be turned back to `manual`.
- Watched addresses are rows in `wallets` with `KEY_NONE` in the key column. `listWallets()`, `listWalletRowsRaw()` and `getTradingWallet()` leave them out, so nothing that signs is ever handed a row without a key. Use `listWalletBookRows()` or `walletBook()` to see everything.
- `evm/` is a port of toknwrks `lib/evm` (types removed, logic unchanged; regenerate rather than hand-edit, and keep the two in step): what an address holds on Ethereum, Base and Robinhood Chain, with prices, and the link between an EOA and the Alchemy Modular Account v2 it controls (`fetchSmartWalletLinks`). Needs `ALCHEMY_API_KEY`.
- Portfolio reads every listed wallet with `show_on_portfolio` (`holdingsFor`, cached 3 minutes, an older answer shown while a new read runs) and adds it to Total Value. Liquidity positions of the one address shown on the Uniswap tab are counted there, not twice (`countedUsd`).
- Routes: `GET /api/wallet-book`, `POST /api/wallet-book/{role,watch,find-smart,remove}`.
- Not yet: `manual` does not ask for a signature per action for a key wallet (that arrives with vault signing, W2); Hyperliquid balances are still read for one address only; Cosmos and THORChain addresses are not read; no per-wallet value limit.

## Vault shares signed with another device (built 2026-11-27, branch `secure-vault`)
- `vaults.mjs`: the app can hold ONE share of a Vultisig vault as a file in `data/vaults/<id>.vult` (kept as given, still encrypted if it was; no password is ever stored). The share cannot sign alone. A Secure Vault signs with the owner's phone: the app shows a QR code (`onQRCodeReady` from the SDK's relay signing), the phone scans and approves. A Fast Vault added this way signs with VultiServer and the password, asked for each time.
- Rows are in `wallets` with `KEY_VAULT` in the key column, kind `secure_vault` or `fast_vault`, role always `manual`. Like watched rows they are left out of `listWallets()`, `listWalletRowsRaw()` and `getTradingWallet()`, and cannot be the trading wallet.
- Signing is a job: `startSigning({ id, password, digest, purpose })` returns at once; the page polls `getJob` (`starting → waiting → joined → done | failed | cancelled`), 5 minute limit, one at a time per vault, cancel aborts the signer. `vultisig-account.mjs` `signDigest` passes the QR and device-joined callbacks through and only returns a signature that recovers to the vault's address.
- So far only `startPairingTest` uses it. For a Secure Vault it is a 1 wei send on Base from the vault to itself, which the phone shows, co-signs and sends. **No other transaction is signed with these vaults yet.**
- The share to import must come from a device other than the one that scans; two parties with the same share cannot sign (same reason a Fast Vault's `Server-` share is refused).
- UI: `vaults-page.mjs`, in Settings → Wallets. Routes: `POST /api/vaults/{preview,add,remove,test,cancel}`, `GET /api/vaults/job?id=`.
- **Proven with the owner's phone on 2026-11-27** (Secure Vault, 2 of 2, share of the computer in the app, approved on the phone). Three things learned, all recorded at the top of `vaults.mjs`: (1) `vault.signBytes()` cannot work with a phone, because its QR code carries nothing to sign; use `vault.sign()` with a transaction built by the SDK (`prepareSendTx`, `prepareContractCallTx`). (2) **The phone broadcasts the transaction once both have signed.** This app broadcast nothing and the test transaction was on chain seconds later. Approving on the phone is sending; never broadcast a second copy. (3) The share added must be the one of the device that does NOT scan.
- The older single vault (`data/vault.vult`, `VAULT_ACTIVE`, able to trade unattended) is separate and unchanged.

## Vault actions (built 2026-11-27, branch `secure-vault`)
- `vault-actions.mjs`: real transactions signed with a vault share and its other device. So far `startCollectFees` (a Uniswap V3 position on Base): the SDK builds the call (`prepareContractCallTx`), the other device shows, co-signs and sends it, and the job ends when the position's `Collect` event is seen. If it is not seen after 40 seconds the app submits the same signed transaction (same nonce and bytes, so never a second one). A collection is written to the trade history only once it is on chain. `previewCollect` reads the chain and signs nothing.
- `vault-dialog.mjs`: the dialog a page shows for such a job (`window.vaultSign`). The Yield page uses it; Settings still has its own for the pairing test.
- Yield page: "Collect fees" on a V3 Base position owned by a vault share opens the vault dialog (the button reads the same as for a key wallet). Collecting with a key wallet is unchanged, and its WETH→USDC swap is a checkbox, off by default.
- Not built for vaults: V4 positions, other chains, swaps, adding or removing liquidity.

## Move to cash: the plan screen (built 2026-11-27, branch `cash-plan`)
- `/cash` ("To cash" in the navigation), `cash-plan.mjs`. **Read only**: it signs, sells and moves nothing, and has no buttons.
- `gatherSources()` reads every place the app can see (Hyperliquid trading account, Kraken, Coinbase, Schwab, every wallet shown on the Portfolio including vault shares, watched addresses and the older vault); each fails on its own and says so. `buildPlan()` is pure: for each holding, the step that turns it into cash (`stepFor`), who has to act (`whoActs`: the app at once, a click, the other device, the vault password, or not from here), a rough cost, whether the app can do the step today (`built`), and flags for what cannot be judged (no price, thinly traded, staked, watched only).
- "Cash" is dollars or a dollar stablecoin where it already sits (`CASH_SYMBOLS`). `COST` holds assumed fee rates, not quotes; price impact is never estimated, and the page says both.
- Almost every step is "Not built" today: that list is the work that remains (sell on an exchange in one step, swap, remove liquidity, unstake, sell at the brokerage). When one is built, flip `built` in `stepFor`.

## Portfolio "All" tab (2026-11-28)
First tab on the Portfolio page, shown by default. The ring card has two tabs, By venue and By asset (2026-12-04): `assetTotals` / `walletAssetRows` in `portfolio-overview.mjs` merge WETH with ETH and cbBTC/WBTC with BTC, split pools and staked balances into their parts, and count a Hyperliquid account as USDC. The value history is by venue only. `portfolio-overview.mjs` draws two cards: a ring with one part per venue (each exchange, the vault, each listed wallet; the parts add up to Total Value; more than eight venues fold into "Other") and the whole portfolio's value over time.
- History is in `portfolio_values` (`insertPortfolioValue` / `getPortfolioValues` in `db.mjs`): at most one row an hour, and **only when every venue was read**. A venue that failed would draw a fall that never happened, so that reading is skipped and the card says which venue failed. The older `snapshots` table is the Hyperliquid account only and still feeds the Hyperliquid tab.
- The desktop app calls `recordPortfolioValue()` (it runs `portfolioPage()`) on a timer so points are saved without the page being open. There is no history before the day this shipped.
- A venue's colour comes from its place in the venue list, not its size. The value chart's script is a real function turned to text; keep it that way.

## Signals page: current signals (2026-11-28)
Three cards above the feed: COMPASS (−7…+7), RADAR (0…−6), Crypto RADAR (−5…+5). `market-signals.mjs` reads the site's free endpoints (`/api/oracle/compass`, `/api/oracle/radar`, `/api/crypto-radar`): no payment, no key. COMPASS and RADAR come out once a day, so when today's (UTC) is missing the latest of the last four days is shown with its date in amber. A good read is kept ten minutes; a failed one is not kept, and the card says it could not be read.

## Portfolio: Hyperliquid tab (fixed 2026-11-28)
The tab always reads the account that **trades** (`hl-account.mjs`), plus the vault's Hyperliquid account when the vault is shown on the Portfolio. Before, it read only the "shown" address, which is the vault whenever that box is ticked: the trading account's positions never appeared and the value chart stopped (last point June 2026).
- Account value: on a unified account the spot USDC figure IS the whole account, margin in positions included. Adding the perp account value to it counted that margin twice (it did, in Total Value). `summarize()` handles both modes.
- The value chart is the same one as the All tab (`renderValueHistory`, `id` option so two fit on a page), time-scaled, and it breaks the line where nothing was saved for more than three days. Points live in `snapshots`, now with an `account` column; rows without one predate this and were read from whichever account was shown then.

## Portfolio: the Vultisig vault is a wallet (2026-11-28)
The vault's own tab is gone. It is the first card on the Wallets tab, read like any wallet (`fetchWalletPortfolio`: Ethereum, Base, Robinhood Chain, tokens and pools found on their own). The networks that reader does not cover (Arbitrum, BNB Chain, Cosmos Hub, Akash) still come from the dashboard's `fetchVaultBalances` and are added to the card with `vaultExtraChains` / `withExtraChains` in `wallet-book.mjs`. Ethereum and Base from that older reader are dropped, or they would count twice. The card cannot be renamed or dragged (it is not a `wallets` row). When the vault's EVM address is also a listed row, `portfolioEntries` adds its Cosmos account, Arbitrum and BNB Chain to that row, so one card (2026-12-04: all of it was once missing). The "Add Token" box went with the tab; the `/api/vault/watchlist` routes remain and still decide which Arbitrum and BNB Chain tokens are read.

## Portfolio reads every network the app supports (2026-12-04)
Owner: "Any chains we support need to be in there." `evm/chains.mjs` has Ethereum, Base, Robinhood Chain, Arbitrum (with Uniswap V2/V3/V4), Polygon, BNB Chain and Avalanche (tokens only). **Add a network the app can swap or hold on to that list**, or it is missing from the totals. The older vault reader now only supplies Cosmos Hub and Akash (its Arbitrum and BNB figures would count twice). A network switched off in the owner's Alchemy app is said under the All tab's ring and does not count as a failed read. Optimism is left out on purpose (owner, 2026-12-04: not needed), though the Swap page still offers it. This list has moved ahead of toknwrks' copy. Not read: Bitcoin, Dogecoin, Litecoin, Bitcoin Cash, Solana (the app holds no wallet there).

## Cosmos (read only, 2026-11-28)
`cosmos/` reads a Cosmos account on 12 chains (Cosmos Hub, Osmosis, Akash, Regen, Celestia, AtomOne, Injective, TX, Juno, Arkeo, Sentinel, Jackal). Ported from toknwrks `lib/cosmos/portfolio.ts`. Plain GETs to public REST nodes; no key, nothing signed.
- `cosmos/address.mjs`: bech32 written out (no library), `cosmosAddressFor` (the same account on another chain), `normalizeCosmosAddress` (an osmo1/akash1 address becomes its cosmos1 twin, so one account is listed once). Injective and TX derive a different key: their addresses stand alone.
- `cosmos/portfolio.mjs`: per chain the native token in the wallet and staked (delegations + unclaimed rewards + unbonding), with the chain's unstaking time read from the chain. On Osmosis every listed token too, named from Osmosis' asset list. Prices: Osmosis pool price, CoinGecko fallback. Same shape as `evm/portfolio.mjs`.
- Wallet list: kind `cosmos` (watch only). Paste a cosmos1/osmo1/… address into Settings → Watched addresses. `readEntries` in `wallet-book.mjs` reads every entry with the right reader; the Vultisig vault has both an EVM and a Cosmos address (`VAULT_COSMOS_ADDRESS`) and gets one card with both.
- **Not built:** signing anything on Cosmos (send, stake, unstake, claim, swap), Osmosis pool positions (pool shares and concentrated positions are counted as "not valued yet"), other tokens on chains other than Osmosis, THORChain.
- A failed chain is an error on that chain, never an empty balance.

## Cosmos key wallets and claiming rewards (2026-11-28)
A key exported from Keplr can be added in Settings → Wallets → "Cosmos wallets (Keplr key)". The app shows the address the key controls before anything is saved.
- **Where the key lives:** the macOS Keychain only (`cosmosSecret(id)` = `cosmos:<id>`). With no Keychain the wallet is refused. The `wallets` row carries the marker `KEY_COSMOS` in its key column and is in `NO_KEY_SQL`, so `listWallets`, `getTradingWallet`, `getWallet` and everything else that signs for EVM never return it. A Cosmos key is 32 bytes like an EVM key and would sign EVM transactions if handed over; `test/cosmos-sign.test.mjs` checks it is not.
- Kind `cosmos_key`, always Manual. Covers the chains that share a key; not Injective or TX.
- `cosmos/tx.mjs`: REST only. Checks the node's chain id, reads account number and sequence, simulates for gas (×1.4), prices the fee from the chain registry's published gas price, refuses a fee over $2, signs SIGN_MODE_DIRECT, sends, waits for the chain's result. "Sent but not seen" is reported as unconfirmed, never as done.
- `cosmos/actions.mjs`: `previewClaim` / `claimRewards` (one `MsgWithdrawDelegatorReward` per validator). The claim re-reads and re-prices everything; it does not sign what the preview showed. Buttons appear under a key wallet's card on the Wallets tab (`cosmos-page.mjs`). A confirmed claim is recorded in History as CLAIM REWARDS.
- Routes: `POST /api/cosmos/{key-preview,key-add,key-remove,claim-preview,claim}`. All started by the owner; nothing on a timer.
- **Proven on a real chain 2026-11-28:** the owner claimed ARKEO rewards with a wallet added in Settings (simulate, fee, sign, send, confirm, History row all worked). Other chains use the same code but have not each been tried.
- Since 2026-12-04: the vault under Settings → Vultisig claims on Cosmos Hub, Osmosis and Akash, and Fast Vault **shares** read and sign there too (`loadForCosmos` in `vaults.mjs`; the share's `cosmos_address` is kept in its info file). A Secure Vault share is read but cannot sign on Cosmos. No vault signature on Cosmos has been run for real.
- **Staking dialog** (2026-12-04, `cosmos/stake.mjs`; Yield page → "Manage stake" on a wallet that can sign, Cosmos Hub / Osmosis / Akash): stake, unstake, redelegate, claim, compound (claim and delegate back to the same active validators, one transaction). Preview then sign, `confirm: "STAKE"`; everything is re-read at signing. "Max" when staking keeps `GAS_RESERVE` back. Routes `POST /api/cosmos/{staking-state,stake-preview,stake}`. **Nothing signed with it yet.** Tests: `test/cosmos-stake.test.mjs`.
- Not built: swap on Osmosis, IBC send.
- **Recovery phrase (2026-11-28):** the same form takes a phrase and an account number. `keyFromPhrase` derives m/44'/118'/0'/0/<account> (what Keplr does), and only that derived key goes to the Keychain; the phrase is never stored or logged. Keplr only shows "View private key" for accounts that were added by key, which is why this exists.

## Cosmos: moving a token between chains, and the vault as a signer (2026-11-28)
- `cosmos/ibc.mjs`: IBC transfer to the **same account** on the other chain, to Osmosis or back from it. Never to a pasted address. The channel comes from the chain registry and is then checked on the source chain (open, other end as published, light client's chain id is the destination); going home from Osmosis the token's trace must be this channel and the home chain's own token. 10-minute timeout. "Sent" and "arrived" are reported separately; the destination balance is watched for two minutes.
- Amounts are exact (`toUnits`, BigInt). `max` moves everything less the fee when the fee is paid in the same token, and the preview warns that nothing is left for later fees.
- Signer shape (cosmos/tx.mjs): `{ address, pubkey, chain, name, sign(signDocBytes) → 64 bytes }`. `signAndSend` verifies the signature against `pubkey` before sending, whoever signed.
- `cosmos/vault-signer.mjs`: the Vultisig Fast Vault signs the digest with `vault.signBytes` for Cosmos Hub, Osmosis and Akash only (the chains the SDK derives a key for). The app builds and broadcasts the transaction itself. Public key from the chain when the account has sent before, else recovered from one signature over a fixed sentence that is not a transaction; accepted only if it gives the vault's address. Wallet id `vultisig` on the `/api/cosmos/*` routes selects it.
- Routes: `POST /api/cosmos/{ibc-preview,ibc}` (confirm "SEND"). History row IBC SEND.
- **Vault signing on Cosmos has not been run against the real vault**: only against a stand-in. The first real transfer is the test; a wrong signature is refused locally and nothing is sent.
- Not built: sending to another address or an exchange, secure (phone) vault shares on Cosmos, swap on Osmosis, unstake.

## Cosmos: swap to USDC on Osmosis (2026-11-28)
`cosmos/swap.mjs`. Any listed token a signing wallet holds on Osmosis → **Noble USDC** (`ibc/498A…`), which stays in the wallet on Osmosis.
- Before signing, Osmosis must say that USDC denom is `uusdc` arriving through a channel whose light client is `noble-1`.
- Route and expected amount from Osmosis' router (SQS, single route). The message carries a floor 1% under the quote; a quote that moves the price more than 3% is refused. Quoted again at signing. The USDC received is read from the wallet afterwards, not taken from the quote.
- `MsgSwapExactAmountIn` is written field by field (`swapMessage`): cosmjs-types has no Osmosis messages. The chain decoded it in a read-only simulation on 2026-11-28.
- Fee: OSMO when the wallet has enough; otherwise from the token being sold when Osmosis takes fees in it and it has a dollar price (base fee ×2 ÷ Osmosis' own spot price for it). `estimate()` in tx.mjs takes a `feeToken` for this. Moving a token home from Osmosis (ibc.mjs) still needs OSMO.
- Routes `POST /api/cosmos/{swap-preview,swap}` (confirm "SWAP"). History row SWAP TO USDC. Works with a key wallet or the vault (wallet id `vultisig`).
- **Not run for real yet**: no swap has been signed and sent. Not built: sending the USDC on to an exchange, split routes, tokens other than USDC as the output.

## Osmosis concentrated positions and THORChain (2026-12-04, **read only**)
- `cosmos/cl-positions.mjs`: positions, spread rewards, incentives; kind `lp-cl`. Osmosis ticks are not Uniswap's (`tickToPrice`); the gauge gets the price restated as 1.0001 ticks. Classic pool shares are still not valued (owner holds concentrated ones only).
- `thorchain/` (chain id 931000, not in `cosmos/chains.mjs`: another key): RUNE, TCY, RUJI, staking, bonds, LP (`lp-thor`), RUNEPool; for EVM addresses also LP, savers and unclaimed TCY recorded under them. THORNode and Midgard through gateway.liquify.com. Only a "no record" answer is nothing; any other failure is the chain's `error`.
- Where `thor1` comes from: Vultisig vault (`VAULT_THOR_ADDRESS`) and shares (`thor_address`); a Keplr wallet's must be pasted as a watched address (the stored Cosmos key cannot give it).
- Yield page: `cosmos/pools-view.mjs`, `pools-page.mjs`, `GET /api/yield/pools`. No actions. Positions known only by a non-EVM address are not found.
- Not seen with the owner's own wallets or vault yet. Tests: `test/cosmos-thor.test.mjs`.

## Yield page: Cosmos staking, one accordion per chain (2026-11-30, branch `lp-tools`)
- The owner asked for the Portfolio's wallet cards to be **view only**. The Cosmos buttons (claim, move, swap) that used to sit under a card are now on the Yield page; do not put actions back on the cards without asking.
- `cosmos/staking-view.mjs`: `cosmosEntries(walletBook())` (watched Cosmos addresses, Keplr-key wallets, the vault's Cosmos account; only those shown on the Portfolio) and `stakingByChain()`: per chain the stake, rewards and unbonding of every wallet added up, each wallet's line with `can_claim` or `why_not`. Kept 3 minutes; cleared after a claim, move or swap. A wallet or chain that could not be read is in `failed`, never shown as zero.
- `staking-page.mjs` draws it under the Uniswap chains: header like a Uniswap chain (wallets, validators, days to unstake, rewards, value), then a row per wallet with a Claim button where the app holds the key, and that chain's move and swap buttons underneath. The buttons are the classes `cosmos-page.mjs` already listens for, so the dialogs and routes are unchanged. `GET /api/yield/staking` (`?fresh=1` re-reads).
- A chain with nothing staked still gets an accordion when a signing wallet has something to move or swap there (it sorts last).
- Not built: stake, unstake, redelegate, claiming with the vault, a "claim all chains" button.

## Yield page: add a pool, open the first position in it (2026-11-30, branch `lp-tools`)
- The **+** button beside the refresh icon (top right of the Yield page; the owner asked for it there and for the refresh buttons to be icon only) takes a Uniswap **V3 pool contract address**. `lp/pools.mjs` finds the chain by trying each one, and accepts the address only if that chain's Uniswap factory says it created it (`readPoolInfo` in `lp/positions.mjs`). Stored in `lp_pools`. Listing a pool signs nothing.
- A listed pool is a row under its chain's positions ("Pools you added") with **Open position** and × (off the list; positions untouched). Routes `GET /api/lp/pools`, `POST /api/lp/pools/{add,remove}`.
- Opening is the `open` action with a pool instead of a position number: `{ chain, pool, wallet }`. `readPool` gives the pool as a position that does not exist yet (`tokenId: null`). The owner picks the wallet (key wallets; vault shares where Vultisig signs), a range ± a width round the price, an amount of either or both tokens (never more than typed, never more than held), and "Swap to fit" or "Fit to range". With "Fit to range" (called "Use what fits" until 2026-12-04) one box is enough: the other is worked out from what the wallet holds, and a warning says when a swap would be needed. Then it is an ordinary position: add, compound, move, remove.
- **The Add a pool dialog offers pools (2026-12-03).** A tab per chain (Base, Ethereum, Arbitrum, Robinhood Chain), each with pools to pick by one click, and under them the field for any other pool on that chain. The list is `lp/suggested.mjs` (`SUGGESTED_POOLS`); `GET /api/lp/pools` returns it as `suggested`, with the ones already listed marked "On your list". The owner named the pairs (USDC/ETH, USDC/cbBTC, USDC/VVV, ETH/VVV, USDC/USDG, USDC/USDT) and gave four addresses; for the rest, the V3 pools holding the most were found through each chain's factory. A V4 pool is on the list only when the owner gave its ID (V4 pools cannot be found by pair from the chain). Picking one goes through the same `identifyPool` check as a typed address. **After editing the list run `node scripts/check-suggested-pools.mjs`**: it reads every entry back from its chain. The two Ethereum V4 pools (USDC/USDG, USDC/USDT) have a hook that sets the fee; listing them works, **opening a position in a pool with a hook has never been tried**. Arbitrum's USDT calls itself "USD₮0"; it is shown as USDT.
- **Each offered pool shows its APR and value locked** (`lp/pool-stats.mjs`, `GET /api/lp/pools/stats?chain=`, read when a tab is first shown, kept five minutes). APR is Uniswap's own figure, the owner asked for it "same way uniswap shows it": the last 24 hours' volume × the pool's fee × 365 ÷ value locked. Uniswap calls it APR, not APY, and so does the dialog. Volume and value locked come from GeckoTerminal's public API (no key; it knows V4 pool IDs and Robinhood Chain). It is one day stretched over a year and an average over every position; the hover text says so. A pool whose hook sets the fee shows value locked and "APR not known" (the chain reports no standing fee for it). Shown only: never used to order or recommend pools.
- Summary tiles: "Total Staked" and "Claimable Rewards" now add the Cosmos chains to the staking contracts (`yStakeTiles`).
- **V4 pools too (same day):** paste the pool ID (0x + 64 characters; a V4 pool is not a contract). `readV4PoolInfo` asks the V4 position manager's `poolKeys(bytes25)` for the pool's tokens, fee, spacing and hook and accepts it only if those hash back to the ID. That record exists only for pools someone has opened a position in through Uniswap's position manager. Opening in a V4 pool needs an amount of both tokens: there is no swap there. Simulated on Base in the owner's USDC/VVV pool (Permit2 allowances + mint) with both a key wallet and the vault's address.
- Not built: a swap in a V4 pool, a custom min/max price, wrapping ETH for a WETH pool, choosing the pool from a token pair, creating a pool, V4 pools on Arbitrum.

## Yield page: one position table for every chain (2026-12-04)
Base, Arbitrum, Ethereum and Robinhood Chain all draw with `renderUniTable` / `renderExpandedRow`; positions are kept by `yKeep` and rows named `chain-version-tokenId` (numbers repeat across chains). `getPnl` takes `chain` (addresses from `lp/chains.mjs`; Alchemy transfer history and DefiLlama exist on all four). **Do not add a second table for a chain.** V4 collected fees (2026-12-04, `pastV4Collections` in `lp/history.mjs`): the position's fee counter just before and after each change to it; used by P&L and the history import. P&L (`positionFlows`) values every deposit, withdrawal and fee payment at its own day's price; return = value now + taken out − put in + fees, and the yearly rates are on the money-weighted time in the position. V4 token amounts come from the pool price in the block. A token with no price history (IMDO) shows no entry value.

## Managing liquidity positions (built 2026-11-30, branch `lp-tools`)
Yield page → **Manage position** on any Uniswap V3 or V4 position (Base, Ethereum, Arbitrum V3, Robinhood Chain). Code in `lp/`, dialog in `lp-page.mjs`. Add/exit ideas came from `~/rangedesk` (`my-positions.tsx`); the code here is its own.
- **Actions** (`lp/actions.mjs`): `remove` (all or a share, fees come with it), `add` (one token named, the other worked out; or all the wallet holds), `compound` (fees back in: V4 one transaction paid by the fees, V3 collect then add), `rerange` (remove everything → swap to the right mix in the position's own V3 pool → open a new range ± a width round the price), `open` (the second half of rerange).
- `collect` (added 2026-12-01): fees to the wallet, liquidity untouched, V3 and V4 on every chain. V4 is a decrease of zero liquidity. It is a tab in the Manage dialog and what the **Collect fees** button on a V4 position opens (that button used to link out to Uniswap). The older Collect button for Base V3 positions (`doCollect`, `vault-actions.mjs`, with its WETH→USDC swap option) is unchanged. Simulated on the owner's Base and Ethereum V4 positions; not yet signed.
- **"Swap all fees to USDC"** (2026-12-01, `lp/tousd.mjs`, action `tousd`): a choice on the Collect fees tab, off by default. After the collection each fee token is swapped to the chain's dollar token (USDC; USDG on Robinhood Chain), one token per step: an exact allowance, then the swap. The owner chose to keep allowances per transaction; do not make them lasting without asking. Route: the dollar token itself is left; ETH/WETH goes through a WETH/dollar V3 pool (ETH is sent with the call, no allowance); any other token through its own V3 pool against the dollar token, or against WETH and on, in one transaction (`exactInput`). Among a pair's pools the cheapest fee with room for the trade wins. Pools with no active liquidity are ignored (a dead IBM/WETH pool on Robinhood Chain showed a nonsense price). A route more than 3% from the market price either way is refused, under five cents is not swapped, and a token with no V3 route (axlREGEN, IMDO, IMD) stays as it is and the dialog says so. The limit on the swap is the pools' own price less the owner's limit. The checkbox on a Base V3 card ("Swap all fees to USDC", was "Swap WETH to USDC") now opens this dialog; unticked, the older proven collect runs. Simulated end to end on Base V3 WETH/VVV and Base V4 ETH/axlREGEN; **not yet signed**. Not built: a swap in a V4 pool, the same choice after removing liquidity.
- **Three doors per action:** `preview` (reads, signs nothing), `run` (key wallet: every transaction, then follow-ups, server side), `start` (vault share: ONE transaction as a `vaults.mjs` job; its result carries `next` and the page previews and offers the next one). Routes `POST /api/lp/{preview,run,start}`; `run` needs `confirm: "CONFIRM"`.
- **Rules (do not regress):** owner's click only, never a timer. (Since 2026-12-04, a position armed "Close when filled" is removed by the app: see below.) (One exception, owner 2026-12-02: a strategy's own swap from an Automated wallet, see "Uniswap as a strategy's venue". Liquidity actions stay click only.) `run`/`start` re-read the chain and never sign a preview's numbers; they refuse if the price moved past the owner's limit since the preview (`seen_tick`). Every transaction is run read-only as the owner just before signing (`dryRun`). Removals, additions and swaps carry a limit (default 1%, 0.05–5%). Allowances are for the exact amount, never unlimited. History rows (`REMOVE LIQUIDITY`, `ADD LIQUIDITY`, `COMPOUND FEES`, `SWAP`, `OPEN POSITION`) are written only once seen on chain. When a later step cannot happen, what was done is reported as done and the tokens are in the wallet.
- **A range of the owner's own prices** (2026-12-04): "My own prices" in Open a position and Move range (`rangeBetween` in `lp/math.mjs`; `options.custom`, `priceLower`, `priceUpper`, `inverted`). Prices snap to the pool's tick spacing. A typed range **does not swap unless "Swap to fit" is chosen** when opening: on a one-token range a swap would sell everything entered. A range away from the price is warned as not a limit order: it turns back if the price returns, and the app does not remove it (nothing on a timer). Not signed yet.
- **Close when filled** (2026-12-04, `lp/autoclose.mjs`; "a limit order that earns until it is filled"). Owner's decisions: automatic for armed positions only; keep the tokens (no swap); part-filled stays open; acts right at the far edge, no margin. Armed in the Open dialog (own prices) or in Manage; checked every 30 seconds by the desktop app only. **Rules (do not regress):** the removal's minimum is the fully filled amount, so a price back inside the range is refused by the chain; signs only from an Automated key wallet or Fast Vault; anything else, paused trading and dry-run raise `lp_limit_waiting` and send nothing; a removal sent and not seen blocks another for 30 minutes. History: `LIMIT SOLD` / `LIMIT BOUGHT`, plus a `COLLECT FEES` row for the fees. Table `lp_limits`. **First real limit sale confirmed by the owner 2026-12-04.** Tests: `test/lp-autoclose.test.mjs`.
- `lp/math.mjs` is the contracts' arithmetic in BigInt (TickMath, amounts ↔ liquidity). Checked 2026-11-30 against all five of the owner's positions: a simulated full removal matched to the smallest unit, V3 and V4.
- `lp/chains.mjs`: every address was read back from its chain (`checkDeployment`). Run it after changing one: a wrong router address accepts a swap and does nothing.
- `lp/calls.mjs`: V3 calls, and V4 `modifyLiquidities` plans (action codes from v4-periphery). `lp/send.mjs`: who signs for an owner (`signerFor`), `sendWithKey`, `vaultRun` (same rules as `vault-actions.mjs`: the other device sends; the app recognises the transaction by its event, resubmits the same bytes after 40 s, and reports "mined and did nothing" when the vault's nonce moved without the event).
- **Collections made outside the app go into the history** (`lp/history.mjs`, 2026-12-01; the owner asked because the Yield page's total of collected fees included collections the history did not have). Every 15 minutes, after the range check, the desktop app reads each known V3 position's `Collect` and `DecreaseLiquidity` events from the position manager and writes a COLLECT FEES row for each collection the history lacks, dated when it happened, valued at that day's prices, marked `imported` and "outside this app". Written once (`fill_hash`); a transaction the app recorded itself is skipped. Collected fees are P&L: every COLLECT FEES row carries its dollar value in `pnl` (the importer and the Manage dialog left it empty until 2026-12-02; `fillCollectPnl` fills old rows). Fees only: removed liquidity paid out by a collect is subtracted. Read only on chain. V4 since 2026-12-04 (`pastV4Collections`). Not covered: positions already closed and gone from the watcher's list, removals and additions made outside the app.
- **Out-of-range alerts** (`lp/watch.mjs`): the desktop app checks every listed wallet's positions every 15 minutes. Alert `lp_out_of_range` when one leaves its range, `lp_back_in_range` when it returns. Raised on a CHANGE of state (`lp_range_state` table), so a dismissed alert stays dismissed. A failed read changes nothing. `LP_RANGE_ALERTS=off` switches it off. Read only.
- **Proven only by read-only simulation** (`eth_simulateV1` as the owner, 2026-11-30): remove (all five positions), add V3 and V4 (with ETH and Permit2), compound V3 and V4, and the whole re-range chain on Base and Robinhood V3. **No transaction has been signed or sent with this code yet.** The first real one is the test; start with a small partial removal. The dialog has not been clicked through in a browser either.
- **Vultisig SDK 11.1.0 since 2026-11-30** (was 2.2.1). The upgrade is what lets a vault sign on Robinhood Chain (`Chain.Robinhood`). Checked read-only on the upgraded SDK with the real Midgard share: same address on every chain, `inspectShare`, `loadVultisigAccount`, and `prepareContractCallTx` + `extractMessageHashes` on Base and Robinhood; the `electron` entry loads. **Not yet signed with a phone on SDK 11**: run Settings → Wallets → pairing test, or one fee collection on Base, before trusting it with anything larger. To go back: `npm install @vultisig/sdk@2.2.1` and set `vault: null` for Robinhood in `lp/chains.mjs`.
- **First real transactions 2026-12-01** (owner, Fast Vault share "ToknWrks Fast" added in Settings, Base, SDK 11): allowance, swap, allowances, then `OPEN POSITION` #6710515 in the WETH/USDC 0.3% pool. So `open` with a vault share, the V3 swap, and Fast Vault signing through `vault.sign` are proven on Base. Same day: `compound` on Robinhood Chain V3 #1660707 with Midgard (Secure Vault, phone approving each step, SDK 11): collect, then the add, both on chain. That proves vault signing on Robinhood Chain and the phone flow on SDK 11. Not yet run for real: remove, a standalone add, re-range, any V4 action, a key wallet.
- **Fast Vault shares:** nobody else sends the transaction, so `vaultRun` sends it right after signing (`kind === "fast_vault"`, passed in by `vaults.mjs`). A Secure Vault still waits for the phone.
- **Remember the password for 10 minutes** (`vaults.mjs` `remembered`): a checkbox in the vault dialog, off unless ticked. Kept in the app's memory only, set only after that password has signed, counted from when it was typed, gone on quit or **Forget it now** (`POST /api/vaults/forget`). Never written to disk or the Keychain. The owner asked for this after typing a long password five times for one position. Touch ID was discussed and not built: it would mean storing the password in the Keychain.
- The dialog keeps the owner in a chain of steps: "Keep this open" on the Signed screen when more follow, and a **Next step** button. Closing on the Signed screen ends the chain (what was signed still lands). A swap is skipped when what is held already puts in 98% of what a swap would (was 99.5%): a swap costs two more signatures.
- Not built: a swap in a V4 pool (so a V4 re-range that needs one is refused), paying a V3 WETH side with ETH (wrap first), a custom min/max price for the new range (width only), burning the emptied NFT, the older single vault, Arbitrum V4, tokens that need their allowance set to zero first (USDT on Ethereum), a swap to USDC after removing (the cash plan's LP step is still half built).

## Position snapshot sent to the site (changed 2026-12-02)
`syncPositions()` in `execution.mjs` sends agentsignal.app the account page's "Live Trader Positions": every **active** strategy with its last signal and what the exchange holds for it (`getPosition`), plus one row per open Hyperliquid position that no active strategy trades (`getOpenPositions`). It used to send the stored signal only, and only for the strategies that ran on that tick, so a position opened by hand never showed, one closed by a stop still did, and the site (which replaces the whole list) lost rows between runs. It takes no strategy list from its callers for that reason. It also runs after an order placed by hand in the dashboard. A position that cannot be read is sent as unknown (`position: null`), never as flat. `buildPositionSnapshot` is the pure part (tests in `test/execution.test.mjs`). Only Hyperliquid lists positions without a strategy.

## Signals page and the site's paid newest report (2026-12-02)
The dashboard's Signals page (`market-signals.mjs`) shows COMPASS, RADAR and Crypto RADAR from agentsignal.app. The site's newest report is no longer free: the dated routes refuse the newest date with 403 (the body gives `newestFreeDate`) and `/api/crypto-radar` answers 402. `fetchMarketSignals` now sends `AGENT_API_KEY` with those three requests, only to the site's own address. With an account on a plan the newest readings come back as before. Without one, COMPASS and RADAR show the reading one behind, marked "the newest needs a plan", and Crypto RADAR says it needs a plan; neither is treated as an error. Trading is not affected: signals come from the signal route, which already sent the key.

## Crypto.com Exchange: balances and spot trading (2026-12-02)
`exchanges/cryptocom.mjs`. Keys `CRYPTOCOM_API_KEY` / `CRYPTOCOM_API_SECRET` in `.env`, set in Settings → Crypto.com. The Exchange account only; the phone App has no API.
- **Balances** (`private/user-balance`): a Portfolio tab, counted in Total Value, Liquid USDC and the All tab's ring; a failed read is an error on the tab and holds back that hour's value point. Listed on the cash plan.
- **Spot trading** (same day): a strategy with exchange `cryptocom` buys and sells its coin's USD market at market (`BTC_USD`, `CRO_USD`; 400 USD pairs). It is in the strategy exchange dropdowns, `getExchange`, the manual open route, the History tabs and the wallet list.
- **Rules (do not regress):** spot only and the app never borrows. A buy is refused before sending unless the free dollars cover it; a sell is capped at what is held and free, so nothing is sold short; orders carry `spot_margin: "SPOT"`; leverage above 1x is refused (`setLeverage`, the save check and the dropdown), because the engine sizes an order as dollars × leverage. No withdraw or transfer call exists, and a test asserts that. `spotOnly` on the exchange makes the engine treat SHORT as "close and stay flat" (`executeTradeDetailed`); only Crypto.com sets it.
- **The position is everything the account holds of that coin**, as on Coinbase and Kraken: going flat sells all of it that is free, whoever bought it. The owner was told.
- Quantities are rounded down to the market's step (`qty_tick_size` from `public/get-instruments`); a holding under one step is dust and reads as flat. The fill is read back (`private/get-order-detail`, about six seconds) and returned in the shape `parseFill` reads; an order accepted whose fill cannot be read back is returned as `unconfirmed`, never as failed (an entry is not retried).
- Candles come from `public/get-candlestick` (max 300; no 3m or 8h), so the local rule check and the adaptive stop work. There is **no resting stop** on the exchange: `placeStopOrder` does not exist, so protection between runs is only the app's own checks.
- **Nothing signed has been run with a real key**: not the balance read, not an order. The docs site refused automated reading on the day, so signing, `create-order` and `get-order-detail` fields were written from the API as known; the public endpoints (tickers, instruments, candles) were checked live. First the balance read, then one small buy and sell by the owner, are the tests.
- Not built: limit orders (refused with a message), stop orders, cancelling, the Portfolio tab's sell button, manual close from the Positions page, perpetuals, margin, sub-accounts, Earn balances, pairs quoted in anything but USD.

## Uniswap as a strategy's venue (built 2026-12-02; first real swaps 2026-12-03 with a key wallet on Base)
A strategy with `exchange = "uniswap"` trades on chain: LONG buys the token with USDC, FLAT sells it back. Base only.
- **Owner's decisions (2026-12-02):** a strategy may swap unattended, but only from a wallet whose role is Automated; (since 2026-12-03 that includes a Fast Vault the owner allowed, see "A Fast Vault as an Automated wallet"); FLAT sells only what the strategy bought, never the wallet's balance; Base first (`SWAP_CHAINS` in `lp/swap.mjs`; add a chain only after a swap by hand was seen on it); our own V3 routing first. Proposed, not built: Uniswap's Trading API for better routes, a free plan using the user's own key and a paid plan the owner's. The owner's key cannot be in this app (public repo, runs on the user's machine), so that means a plan-gated route on the site that the app calls.
- `lp/swap.mjs`: `quoteSwap` (both directions; a buy walks `lp/tousd.mjs`'s selling route backwards), `routeTx`, `runSwap` (exact allowance, then the swap, with a key), `settleSwap`, `poolPriceUsd`. Refuses: a pool holding under 20 times what the trade takes out, a price over 3% from the market price, a wallet with too little of the token or no ETH for the fee, anything the chain rejects in the read-only run. Everything is an ERC-20: ETH is bought and held as WETH.
- `exchanges/uniswap.mjs`: the venue (`getMidPrice`, `getPosition`, `setLeverage`, `placeMarketOrder`, `closePosition`, `spotOnly`). `uniswapExchangeFor(strategy)` is called by `getExchange` and refuses, with the reason: leverage above 1x, a wallet that cannot sign alone, a Hyperliquid trading-only key, a wallet not set to Automated, a symbol with no known token and no contract. `KNOWN_TOKENS` (ETH = WETH, BTC = cbBTC on Base) were read back from the chain; any other token needs its contract address on the strategy.
- **The ledger** (`swap_holdings`, `swap_fills` in `db.mjs`): the position is the ledger amount, or the wallet's balance when that is less (the owner moved tokens). Cost is kept with it, so the entry price and the P&L on a close are the strategy's own. A transaction hash is counted once.
- **A swap sent but not seen** is stored as `pending` on the holding. Until its receipt exists every method throws, so nothing else trades for the strategy and it cannot be sent twice. Mined later: written to the ledger and the trade history ("seen late"). Failed, or unknown to the chain after 30 minutes: forgotten.
- **The market price has an age** (`marketPrice` in `lp/swap.mjs`, found 2026-12-02 when three previews minutes apart printed the same market price while the pool moved). It is DefiLlama's, which refreshes on its own clock; nothing here caches it. It was seen 1 to 5.5 minutes behind (answers are held per address for several minutes). Over fifteen minutes old, or missing: a strategy's buy is refused, a sale goes ahead on the pool's price and the limit. `lp/prices.mjs` drops the timestamp and is for showing only: do not judge a pool with it.
- **Limits:** a wallet has **no daily buy limit unless the owner sets one** (Settings → Wallets, "Buys a day $" on an Automated wallet; `wallets.daily_buy_limit_usd`, NULL = none; UTC day; all Uniswap strategies using the wallet count together). The first version had a built-in $100 a day that nobody had asked for (`UNISWAP_MAX_DAILY_USD`, removed 2026-12-03): it would have stopped the owner's own test plan after one buy. Do not bring a hidden default back; a plan's budget and a strategy's position size are the ordinary bounds. under $1 is refused; `max_size_usd` and the cooldown apply as for any venue. A sale is never capped.
- **Not there:** a resting stop order (a stop-loss is only looked at when the strategy runs), candles (so rules are never worked out locally: the signal always comes from the site), shorts, V4 pools, a per-wallet value limit.
- Dashboard: "Uniswap on Base (spot)" in the venue lists of the add and edit forms, with a token contract field. Both forms also have a **wallet picker** (2026-12-03, `uniswapWalletOptions`): the trading wallet, or any wallet whose key the app holds and that signs alone; one not set to Automated is listed and says so, and saving to it is refused with the reason. It is stored in `strategies.wallet_id` (NULL = the trading wallet). **A change here is only seen in the desktop app after it is built again**: on 2026-12-03 the owner did not see the venue because the app was running an older copy (see "Seeing a change in the desktop app"). Saving asks `uniswapVenueProblem` first (reads the chain, signs nothing). The by-hand buttons (Open, Close, Add) refuse a Uniswap strategy and point to Run: they build exchange clients themselves and would otherwise have fallen through to Hyperliquid.
- `node scripts/uniswap-swap.mjs buy ETH 2` shows what a swap would do and signs nothing; `--send` does it. That is the first real test to make, at a few dollars, before any strategy is pointed here. It does not touch a strategy's ledger.
- The trading wallet also pays for signals in USDC on Base. A Uniswap strategy spends from the same USDC.
- Tests: `test/uniswap-venue.test.mjs`.

## A Fast Vault as an Automated wallet (built 2026-12-03, **not yet run with a real vault**)
Owner: "Can we automate it? I personally am moving more towards that setup." Until this, every vault share was Manual and no password was ever stored.
- **What the owner agreed to, in these words before he said yes:** the password is the whole second factor of a Fast Vault. With the share and the password both on this Mac, whoever controls the Mac can sign alone, the same exposure as a key in the Keychain. What is still gained over a key wallet: the whole private key never exists in one place. What is added: nothing signs while Vultisig's server is unreachable. So: working funds only, and a daily buy limit. **Do not soften this in the dialog or the notes.**
- `vaults.mjs`: `storePassword` (Fast Vault only; the password is proved first by signing a message that moves nothing, then kept in the Keychain under `vaultSecret(id)`), `removeStoredPassword` (deletes it, vault back to Manual), `passwordStored`, `signUnattended(id, run)` (hands `run` the share and the stored password; no QR code, there is nobody to scan one). Removing the share deletes the password. The ten-minute memory for the owner's own clicks is separate and unchanged.
- **A Secure Vault can never sign unattended**: it needs its other device. Every path refuses it by name.
- `wallet-book.mjs`: a Fast Vault's roles are Manual, plus Automated only while its password is stored (`unattended` on the entry). If the Keychain item disappears, the list puts the vault back to Manual by itself.
- Settings → Wallets, on the vault's row: **Allow unattended signing…** (a dialog that says the above, asks the password, `/api/vaults/allow-unattended`: proves it, stores it and sets Automated in one step) and **Stop unattended signing** (`/api/vaults/stop-unattended`). Once allowed the row has the "Buys a day $" limit too.
- The Uniswap venue signs through it: `vaultSender` in `exchanges/uniswap.mjs` → `signUnattended` → `lp/send.mjs` `vaultRun`, the path the owner's first vault swap on Base took on 2026-12-01 by hand. `runSwap` takes `sender` in place of `key`. Each swap is up to two vault signatures (the allowance, then the swap), each some seconds.
- **A vault's transaction has no hash until it is seen on chain.** One that was signed and not seen in time is stored as pending with `hash: null` and `find { pool, fromBlock, nonce }`; `settleSwap` then looks for the pool's Swap to the vault since that block. None and the vault's transaction count moved on: it failed. None after half an hour and the count unchanged: it was never sent (nobody else holds the signed copy), forgotten.
- The strategy wallet picker lists Fast Vaults; one not yet allowed says so.
- **Not there:** the Hyperliquid side (a vault share added in Settings cannot be the trading wallet; the older single vault with `VAULT_ACTIVE` is separate and unchanged), paying for signals from a vault, Robinhood Chain and the other chains for strategy swaps.
- **First real run is the owner's:** allow it on a real Fast Vault with a few dollars in it, point one small strategy at it, and watch the first allowance and swap. Until then this is proven only with stand-ins.
- Tests: `test/vault-unattended.test.mjs`.

## Accumulate plans (built 2026-12-03; the owner's first plan, ETH, made its first buy the same day)
A plan built and saved on agentsignal.app (`/accumulate`): a budget spent on one token in parts (a scheduled amount, more on a dip), optionally started and ended by scores, optionally sold by a sell plan. It is **not** LONG / SHORT / FLAT. The site's notes ("Accumulate" in its `CLAUDE.md`) describe the plan; this is the runner.
- `accumulate.mjs`. `runStrategyOnce` sends a strategy whose rules say `risk.mode = "accumulate"` to `runAccumulateOnce` and it never reaches `executeTrade`. When the rules cannot be loaded, the kind remembered in `strategies.risk_mode` decides, so a plan is never run as an ordinary strategy.
- **Each run:** ask the site what the plan's rules read today (`fetchSignal` goes to `/api/accumulate/<id>/signal` for this kind; one cent, or free with the account's API key; the answer carries the plan), work out what is due (`decide`), carry the steps out one at a time through the venue, save the record after each (`accumulate_state`, one JSON row per strategy). A step that fails stops the run; what was done stays done and the same part is due again next time.
- **What is bought comes from the plan (`plan.asset`), never from this app's row for the strategy.** On 2026-12-03 the owner's first real plan, for ETH, bought $1.02 of cbBTC: the add form's symbol had been left at its default (BTC-USD) and the runner believed it. The readings (price, dip, rip) are all for the plan's asset, so the wrong token would also be judged by the wrong price. The runner now builds the venue from the plan's asset, ignores the row's token contract, and corrects the row's symbol. ETH = WETH, BTC = cbBTC, VVV = VVV in `KNOWN_TOKENS` (each read back from Base). Removing a strategy also removes the plan's record (`accumulate_state`), so adding it again starts a new run; what it bought stays in the ledger. A strategy pointed at a new token leaves its old holding in the wallet, no longer counted: the venue says so in the log on each run.
- **The site says what is true, this app decides what is due.** Only this app knows whether a run is in progress, which scheduled part is next, what is left in the reserve and when the last dip was.
- `decide` / `applyStep` are pure and mirror the site's backtest (`app/lib/accumulate.ts` there). **Keep the two in step.** What differs on purpose: after a closed lid ONE scheduled buy is made and the ones missed go to the reserve (a missed scheduled SALE is made up, because a selling schedule must end at nothing held); a scheduled part happens once per time it is due however often the app runs; a dip buy or a rip sale at most once an hour whatever the plan's wait says; nothing scheduled is bought after the buy period has ended.
- **Time is in days and may be a part of one** (2026-12-03): everything is measured from the moment a run started (`cycle_start_ms`) to the moment of the reading (`reading.time`), so "every 0.2 days" is every 4.8 hours. The strategy's check interval must be shorter than the plan's shortest step.
- **Selling is by share of what is held, never dollars** (owner, 2026-12-03). A rip fires whenever the price is far enough above the average price paid (the venue's ledger, `entryPx`), with no date to wait for; after a rip that leaves some, the next is measured from that sale (`last_rip_price`), and with nothing held the measure starts again (`seenHoldings`, applied before deciding: without it a stale rip price stayed in the saved record). A selling schedule sells everything in equal parts. `sell.reuse`: `none` (kept aside), `principal` (what the tokens sold had cost goes back to the dip reserve, the gain is set aside) or `all` (compounded); `set_aside` in the record is what stayed out. A plan saved with the first version's dollar fields is refused and the owner is told to save it again.
- Start and exit: a start reading begins a run with the whole budget (no start rule: at once, but not on the day of an exit or while the exit rule is true). An exit reading sells everything the plan holds (`closePosition`) and nothing else happens.
- **Venue: Uniswap only** (`buyUsd` / `sellShare` on `exchanges/uniswap.mjs`; `sellShare(1)` sells to the last unit). Every limit of that venue applies: an Automated wallet, the wallet's daily buy limit when the owner has set one (money that comes back from a sale and is bought with again counts toward it each time), the market price check. Another venue is refused with the reason.
- To run one: save the plan on the site, add its id here as a strategy with "Uniswap on Base" as the venue, activate it. `node trader.mjs --dry-run` prints what it would do. The check interval can be long (hourly or daily): the plan thinks in days.
- History rows start `ACCUMULATE` (`BUY`, `DIP BUY`, `SELL`, `RIP SELL`, `EXIT: CLOSED`). No row is written to `signals`. A buy row is green in the history like any entry (it was red until 2026-12-03: the page only knew `ENTERED` and `SHORTED`).
- **Positions page** (2026-12-03): what strategies hold on chain is listed there from the ledger (`uniswapHoldings` in `exchanges/uniswap.mjs`: amount, average price paid, pool price now, gain), one row per strategy, with no by-hand buttons. The amount is the ledger's, or the wallet's balance when less. A price that cannot be read shows "no price", never zero.
- Not there: a page showing the plan's record (run in progress, reserve, next date), running on an exchange, sizing by score.
- Tests: `test/accumulate.test.mjs`.

## Bitcoin wallets and Bitcoin as a swap source (built 2026-12-05, **nothing signed or sent with it yet**)
Owner: "Keplr, Vultisig, both support bitcoin segwit which is what thorchain needs". So both sign. Native segwit (bc1q, P2WPKH) only.
- `bitcoin/`: `address.mjs` (shape and checksum; `BTC_CHAIN_ID` 8333000, the app's own number), `chain.mjs` (coins, balance, fee rate, broadcast, recent transactions from mempool.space, then blockstream.info: **the address is sent to those services**), `memo-payment.mjs` (ported from toknwrks: output 0 the payment, output 1 change, last an OP_RETURN with the memo, at most 80 bytes; confirmed coins only, largest first; fee rate = the higher of the network's and THORChain's `minFeeRate`, refused over 500 sat/vB; after signing every input and output is compared with what was built, before broadcast), `keys.mjs`, `vault-pay.mjs`, `portfolio.mjs`.
- **Key wallet** (Settings → Wallets → "Bitcoin wallets (Keplr key)", `bitcoin-page.mjs`): a recovery phrase (m/84'/0'/0'/0/<account>, what Keplr derives for Native SegWit; only the derived key is kept, never the phrase) or a private key (hex or WIF). The address is shown before saving. Keychain only (`bitcoinSecret(id)` = `bitcoin:<id>`); the row carries `KEY_BITCOIN`, is in `NO_KEY_SQL`, kind `bitcoin_key`, always Manual, never the trading wallet. Routes `POST /api/bitcoin/{key-preview,key-add,key-remove}` (remove: `confirm: "REMOVE"`). Keplr's default Bitcoin address is Taproot (bc1p), a different address; the section says so. The Cosmos key already stored for a Keplr wallet cannot give the Bitcoin one (another path), so the phrase is asked again.
- **Vault shares**: `btc_address` in the share's info file (`vault.address(Chain.Bitcoin)`), filled like `thor_address`. `bitcoin/vault-pay.mjs` is the job's `run`: the SDK builds the payment (`prepareSendTx` with the memo), so there is no PSBT of ours to compare. Instead the prepared payment must name the address, amount and memo asked for before signing, and afterwards the transaction is looked for at the vault's own address. Fast Vault: the app sends it. Secure Vault: the phone sends; after 40 s the app hands in the same signed transaction. A payment of that amount to that address already on its way refuses a second. **Not seen with a real vault: which fee the SDK picks, and that its transaction puts the payment first and the memo last as THORChain asks.** The older single vault is not a Bitcoin sender.
- **Swap page**: `listSenders().bitcoin`, `bitcoinSender(id).pay({ to, amount, memo, minFeeRate })`. The THORChain provider takes BTC as a source (`needs: bitcoin-wallet`); the engine picks the wallet when the route needs one. SwapKit's Bitcoin routes are still paid by deposit from outside (a deposit cannot carry a memo); with a Bitcoin wallet in the app its address is used as the refund address.
- Wallet list: a bc1 address can be watched (kind `bitcoin`); Bitcoin key wallets and vault shares' Bitcoin addresses are read (`fetchBitcoinPortfolio`, price from CoinGecko) and count in the totals. Coins not yet in a block are not counted.
- **bitcoinjs-lib 7.0.5** (the Vultisig SDK asks for 7; toknwrks has 6: amounts are BigInt in 7). **`node_modules` here was installed with npm** (`package-lock.json`), although `package.json` names pnpm and a `pnpm-lock.yaml` is tracked (now behind: it lacks bitcoinjs-lib). `pnpm add` on 2026-12-05 moved the direct dependencies aside (`node_modules/.ignored`) and linked a SQLite binary built for another Node; it was put back by hand. Do not use pnpm here.
- First real tests, in this order: add the key wallet and compare the address with Keplr; a small BTC → ATOM swap with it (mind the flat payout fee on small amounts); then the same with a Fast Vault share.
- Not built: Taproot or legacy addresses as a source, sending bitcoin to an address by hand, replace-by-fee, the older single vault. Tests: `test/bitcoin.test.mjs`.

## Swap page (built 2026-12-03, branch `swap-page`, **no swap signed with it yet**)
`/swap` ("Swap" in the navigation): one card for every network the app can swap on. A port of the toknwrks cross-chain card (`components/swap/CrossChainSwap.tsx`, `lib/swap/*`, `lib/evm/swap-tokens.ts`), rebuilt without a browser wallet: the wallets are the app's own and a swap is a job on the server that the page follows. **Keep `swap/assets.mjs` and the providers in step with toknwrks.**
- **Owner's decisions (2026-12-03):** all three backends in the first build; key wallets, Fast Vault shares and Secure Vault shares may sign; **the user needs no API key**: Uniswap and SwapKit each have one key, the owner's, and neither is in this app (see "Both services go through toknwrks.com"); a fee of **0.1%** on every swap (`SWAP_FEE_BIPS = 10`, `FEE_RECIPIENT` in `swap/assets.mjs`: the toknwrks fee addresses; SwapKit pays whoever its key's dashboard names).
- `swap/engine.mjs`: `config`, `quote`, `start`, `getJob`, `cancelJob`, `resume`, `balance`. `PROVIDERS` is the list of backends; the contract is toknwrks `lib/swap/types.ts` (`supports`, `quote`, `execute` as an async generator, `resume`). Add a provider there and the page quotes it. `swap-page.mjs` holds no backend-specific logic; keep it that way.
- Providers (`swap/providers/`):
  - `uniswap.mjs`: Ethereum, Base, Robinhood Chain through the Trading API, one leg at a time (`buildSwapLegs`: up to swap → bridge (Across) → swap, each leg sized by what arrived).
  - `swapkit.mjs`: EVM (also Arbitrum, Optimism, Polygon, BNB Chain, Avalanche), Cosmos Hub (one send with the swap's memo), and Bitcoin / Dogecoin / Litecoin / Bitcoin Cash **paid by deposit** from the owner's own wallet (address, exact amount and QR code; `simpleTransfer` routes only). Solana is **receive only**: the app holds no Solana key.
  - `osmosis.mjs`: any pair on Osmosis (SQS quote, `swapMessage` from `cosmos/swap.mjs`, fee as a send in the same transaction, network fee in OSMO). `cosmos/swap.mjs` (any token to USDC, on the Yield page) is unchanged.
  - There was a fourth, `pools.mjs` (the app's own V3 routing on Base, for when no Uniswap key was set). Removed the same day: with the site holding the key there is always a Uniswap quote, and that one carried no fee.
  - `thorchain.mjs` (2026-12-05, ported from toknwrks; notes in `~/ToknWrks/docs/ideas/btc-thorchain-port-notes.md`): straight through THORChain, **ATOM as the only source**, any THORChain asset out. One send to THORChain's inbound address with its memo. Quote and tracking from the site (`/api/swap/thorchain/{quote,track}`, amounts in 1e8 units whatever the asset). No $1,000 cap. Before signing: a fresh quote naming the destination (the address rotates), refused if over 1% worse, address and memo checked, and the address must be an active vault on a node the site does not run (`isActiveVault`, Liquify gateway). **No swap sent with it yet**, here or on toknwrks. Bitcoin is a source too since the same day: see "Bitcoin wallets". Not built: EVM sources (need THORChain's router).
  - **SwapKit is the fallback** (owner, 2026-12-05; `quote` in `swap/engine.mjs`): when THORChain itself quotes a pair, SwapKit's routes and messages (its $1,000 cap) are left out, even if SwapKit would pay more. Exception: from Bitcoin with no Bitcoin wallet in the app, SwapKit's deposit route is the one shown. THORChain's own refusal (a halted chain) is shown only when nothing else quoted.
  - **Fee warning** (same day): a route carries `feePct` (everything that does not arrive) and `payoutFee`. The page warns from 10% and `start` refuses from 30% without `fee_ok` (the owner's tick). Why: paying out on Bitcoin costs a flat ~2,100 sats; the owner's 2 ATOM → BTC swap lost 58%.
- `swap/senders.mjs`: who can pay. EVM: key wallets (not a Hyperliquid trading-only key), Fast Vault and Secure Vault shares. Cosmos: Keplr-key wallets and the older vault (`vultisig`); **vault shares do not sign on Cosmos here**. A service returns a transaction as `{ to, data, value }`, so a vault signs it with the SDK's `prepareRawEvmTx` (`rawVaultRun`) and the app finds it on chain by the vault's transaction number (nonce) and a scan of recent blocks, not by an event.
- **Rules (do not regress):** owner's click only (`start` needs `confirm: "SWAP"`); nothing on a timer. The page sends the id of a quote made in the last five minutes and which route, never a route; a quote is spent once; every backend prices again before signing. A token the page names is rebuilt from plain facts (`cleanAsset`). Every transaction a service returns is checked against the wallet, the chain and the amount, and run read-only as the owner, before it is signed. **An allowance is for the exact amount**: the spender is read from the service's approve transaction and the (usually unlimited) amount replaced. Only SwapKit and THORChain (`paysElsewhere`) may pay an address other than the paying wallet. A history row (`SWAP`, `BRIDGE`, strategy id `swap`) is written only for a transaction seen on chain. "Sent, not seen" is reported as on its way, never as failed, never sent twice. `TRADER_DRY_RUN=1` quotes and signs nothing.
- **Permit2.** A key wallet or a Fast Vault signs the Trading API's permit (a Fast Vault through `signDigest`). A Secure Vault's other device can only be shown transactions, so it gives the Permit2 allowance **on chain** (`Permit2.approve`, exact amount, 30 minutes) and the leg is quoted again; if the API still asks for a signed permit the swap stops and says so. That the API then stops asking is **assumed, not seen**.
- One unfinished swap is kept in `data/swap-pending.json` (a deposit being waited for, a sent swap being tracked, or a multi-leg swap that stopped partway: the page offers "Finish from there").
- Token search (`swap/tokens.mjs`): each network's short list; every token SwapKit lists, asked of the toknwrks site (about 9,000, with the owner's curation and market-cap order); on Osmosis its own asset list; on Ethereum, Base and Robinhood Chain an ERC-20 pasted by contract address, read from the chain.
- Dialogs are the app's standard modal (see "Dialogs"). A choice among wallets or addresses is a modal with rows ("Pay from", "Receive at"), never a browser `<select>`.
- **Both services go through toknwrks.com** (owner, 2026-12-03. SwapKit first: "That needs to be one key. My commission comes from it and users won't be able easily get one"; then Uniswap: "It's just prohibitive to users to have to get a developer key"; and "lets just use toknwrks routes... can change later if it's a problem"). The repo is public, so no key can ship in it. `swap/apis.mjs` sends every call to the toknwrks site's own routes, which hold the keys on the server and were what this code was ported from: `https://www.toknwrks.com/api/uniswap/trade/{quote,approval,swap}`, `/api/swap/swapkit/{quote,swap,track}`, `/api/swap/tokens`. Use `www.`: the bare name answers a POST with a redirect, and a redirect is refused. Nothing but the request is sent (no key, no account). On the Uniswap routes the site decides who is paid the fee; this app only sends how much (`feeBips: 10`). `SWAP_SERVICE_URL` points it elsewhere (a local toknwrks). A `UNISWAP_API_KEY` or `SWAPKIT_API_KEY` in `.env` calls that service directly instead: the owner's own testing only. **There is no key field anywhere in the app** (a Settings tab and a dialog on the Swap page existed for a few hours that day and were removed; do not bring them back). The owner's `.env` still holds a Uniswap key from that morning, so the owner's own app calls Uniswap directly until that line is removed. Known limits, accepted: the routes are open to anyone and have no per-user limit; swaps on every network but Osmosis stop when the site is down; SwapKit's $1,000 a swap cap applies to everyone. The alternative discussed and not built: the same routes on agentsignal.app with the keys set by an admin account and calls tied to `AGENT_API_KEY`.
- `/settings#swaps` (any `#<tab key>`) opens Settings on that tab.
- Routes: `GET /swap`, `GET /api/swap/{config,tokens,job}`, `POST /api/swap/{quote,balance,start,cancel,resume,dismiss}`.
- **Checked 2026-12-03 in dry-run, against the live services:** quotes came back through toknwrks.com for BTC → ETH (deposit), ETH on Base → SOL, ATOM → ETH (THORChain) and USDC → ETH on Base, each carrying the 0.1% fee; through the site with no key in the app, Uniswap quoted USDC → ETH on Base, an ETH bridge Base → Ethereum (Across, no fee), USDC on Base → WBTC on Ethereum (bridge then swap) and USDG → NVDA on Robinhood Chain, each swap carrying the fee; token search through the site answered for Base and Solana; an Osmosis quote; balances. **Not checked:** any signature, any `/swap` build call (it opens a deposit channel or screens addresses, so it was not called for a look), the dialogs clicked through in a browser.
- **First real tests, in this order:** an Osmosis swap of a dollar with the Keplr-key wallet; with a Uniswap key, USDC → ETH on Base for a few dollars with the Default wallet, then the same with ToknWrks Fast, then Midgard (the on-chain Permit2 path); then a small EVM → Bitcoin swap through SwapKit.
- **Open question, not acted on:** the Trading API's Permit2 permit, which a key wallet or a Fast Vault signs, is for the largest possible amount and about 30 days (seen in a live quote), to Uniswap's router only. The on-chain token allowance is exact, but this signed permit is not, which sits badly with "an allowance is for the exact amount". Making every wallet use the on-chain Permit2 allowance (exact, 30 minutes) instead would fix it at the cost of one more transaction per swap. The owner has been told.
- Not built: a Solana or Bitcoin wallet in the app, memo routes for Bitcoin (THORChain, Maya), UniswapX orders, vault shares on Cosmos, the older single vault on EVM, a per-swap value limit, the site's `/admin/tokens` curation, deep links.
- Tests: `test/swap.test.mjs`.
