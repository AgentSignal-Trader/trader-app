/**
 * One Hyperliquid account as the Portfolio page shows it: what it is worth,
 * what is tied up in positions, and the open positions themselves.
 *
 * What an account is worth depends on its mode:
 *  - unified account: spot and perp are ONE balance. The spot USDC figure is
 *    the whole account, margin in positions included, so adding the perp
 *    account value to it counts that margin twice.
 *  - otherwise: two ledgers, perp account value + spot USDC.
 */

const API = "https://api.hyperliquid.xyz/info";
const num = v => { const n = parseFloat(v ?? "0"); return Number.isFinite(n) ? n : 0; };
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const usd = (v, d = 2) => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const price = v => usd(v, v >= 1000 ? 0 : v >= 1 ? 2 : 4);

async function ask(fetcher, body) {
  const r = await fetcher(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`Hyperliquid answered ${r.status}`);
  return r.json();
}

/** Pure: the three raw answers → figures. */
export function summarize({ perp, spot, mode }) {
  const unified = mode === "unifiedAccount" || mode === "portfolioMargin";
  const perpValue = num(perp?.marginSummary?.accountValue);
  const spotUsdc = num(spot?.balances?.find(b => b.coin === "USDC")?.total);
  const marginUsed = num(perp?.marginSummary?.totalMarginUsed);
  const positions = (perp?.assetPositions ?? [])
    .map(a => a.position)
    .filter(p => p && num(p.szi) !== 0)
    .map(p => {
      const size = num(p.szi), value = num(p.positionValue);
      return {
        coin: p.coin, side: size > 0 ? "Long" : "Short", size: Math.abs(size),
        entry: num(p.entryPx), mark: size ? value / Math.abs(size) : 0, value,
        pnl: num(p.unrealizedPnl), margin: num(p.marginUsed),
        leverage: p.leverage?.value ?? null, isolated: p.leverage?.type === "isolated",
        liquidation: p.liquidationPx == null ? null : num(p.liquidationPx),
      };
    });
  const equity = unified ? spotUsdc : perpValue + spotUsdc;
  return {
    unified, equity, marginUsed,
    available: unified ? Math.max(0, spotUsdc - marginUsed) : num(perp?.withdrawable) + spotUsdc,
    positionValue: positions.reduce((s, p) => s + p.value, 0),
    unrealizedPnl: positions.reduce((s, p) => s + p.pnl, 0),
    positions,
  };
}

/** Reads one account. Throws when Hyperliquid cannot be read: a failed read is not "empty". */
export async function readHlAccount(address, { fetcher = fetch } = {}) {
  const [perp, spot, mode] = await Promise.all([
    ask(fetcher, { type: "clearinghouseState", user: address }),
    ask(fetcher, { type: "spotClearinghouseState", user: address }),
    ask(fetcher, { type: "userAbstraction", user: address }).catch(() => "default"),
  ]);
  return { address, ...summarize({ perp, spot, mode }) };
}

/** `accounts`: [{ name, address, trading, error?, ...summary }]. */
export function renderHlAccounts(accounts) {
  if (!accounts.length) return `<p class="hint">No Hyperliquid account to show. Add a trading wallet in Settings.</p>`;
  return accounts.map(a => {
    const short = a.address.slice(0, 6) + "…" + a.address.slice(-4);
    const head = `<div style="display:flex;align-items:baseline;justify-content:space-between;gap:1rem;margin-bottom:0.9rem">
        <div style="font-weight:600">${esc(a.name)}${a.trading ? ` <span style="margin-left:0.5rem;font-size:0.62rem;font-weight:600;text-transform:uppercase;letter-spacing:0.06em;padding:0.12rem 0.45rem;border-radius:999px;background:rgba(168,241,247,0.1);color:#A8F1F7;vertical-align:1px">trading account</span>` : ""}</div>
        <div style="font-size:0.7rem;color:rgba(255,255,255,0.4);font-family:ui-monospace,monospace">${esc(short)}</div>
      </div>`;
    if (a.error) return `<div class="card">${head}<p class="hint" style="color:#f87171">Could not be read: ${esc(a.error)}. Its balance is missing from Total Value until this is fixed.</p></div>`;
    const stat = (label, value, title = "") => `<div${title ? ` title="${esc(title)}"` : ""}>
        <div style="font-size:0.62rem;text-transform:uppercase;letter-spacing:0.08em;color:rgba(255,255,255,0.4);margin-bottom:0.25rem">${label}</div>
        <div style="font-size:1rem;font-weight:600;color:#fafafa;font-variant-numeric:tabular-nums">${value}</div></div>`;
    const stats = `<div style="display:flex;gap:2rem;flex-wrap:wrap;margin-bottom:${a.positions.length ? "1.1rem" : "0"}">
        ${stat("Account value", usd(a.equity), a.unified ? "Unified account: one balance for spot and perp, margin in positions included" : "Perp account value plus spot USDC")}
        ${stat("In positions", usd(a.marginUsed), "Margin held by open positions")}
        ${stat("Available", usd(a.available))}
        ${a.positions.length ? stat("Open P&L", `<span style="color:${a.unrealizedPnl >= 0 ? "#4ade80" : "#f87171"}">${a.unrealizedPnl >= 0 ? "+" : "−"}${usd(Math.abs(a.unrealizedPnl))}</span>`) : ""}
      </div>`;
    const rows = a.positions.map(p => `<tr>
        <td style="font-weight:600">${esc(p.coin)}</td>
        <td><span style="color:${p.side === "Long" ? "#4ade80" : "#f87171"};font-weight:600">${p.side}</span>${p.leverage ? ` <span style="color:rgba(255,255,255,0.45)">${esc(p.leverage)}x${p.isolated ? " isolated" : ""}</span>` : ""}</td>
        <td class="num">${+p.size.toPrecision(6)}</td>
        <td class="num">${price(p.entry)}</td>
        <td class="num">${price(p.mark)}</td>
        <td class="num">${usd(p.value)}</td>
        <td class="num" style="color:${p.pnl >= 0 ? "#4ade80" : "#f87171"}">${p.pnl >= 0 ? "+" : "−"}${usd(Math.abs(p.pnl))}</td>
        <td class="num">${p.liquidation == null ? "—" : price(p.liquidation)}</td>
      </tr>`).join("");
    const table = a.positions.length ? `<div style="overflow-x:auto"><table>
        <thead><tr><th>Position</th><th>Side</th><th class="num">Size</th><th class="num">Entry</th><th class="num">Now</th><th class="num">Value</th><th class="num">Open P&amp;L</th><th class="num">Liquidation</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`
      : `<p class="hint" style="margin-top:0.9rem">No open positions.</p>`;
    return `<div class="card">${head}${stats}${table}</div>`;
  }).join("");
}
