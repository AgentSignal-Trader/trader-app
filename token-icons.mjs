/**
 * token-icons.mjs — token icons for the Yield page, from the same lists the Swap page's picker uses.
 *
 * The page writes <img src="/api/token-icon?chain=&symbol=&address="> over the token's initials; the
 * route redirects to the logo, and a token with none leaves the initials showing.
 *
 * A contract address, when there is one, is the only thing matched: any token can call itself USDC.
 */
import { assetsOn } from "./swap/assets.mjs";
import { searchTokens } from "./swap/tokens.mjs";

const SK = "https://tokens.swapkit.dev/images";
const THOR = { RUNE: `${SK}/thor.rune.png`, TCY: `${SK}/thor.tcy.png`, RUJI: `${SK}/thor.ruji.png` };
const ZERO = /^0x0{40}$/i;
// SwapKit's picture for these answers 403 (seen 2026-12-04)
const FIXED = { "arbitrum:0x82af49447d8a07e3bd95bd0d56f35241523fbab1": "https://raw.githubusercontent.com/0xsquid/assets/main/images/tokens/weth.svg" };
const found = new Map();
export const _clearIconCache = () => found.clear();

async function lookUp({ chain, symbol, address }, search) {
  if (chain === "thorchain") {
    const name = symbol.replace(/^s(?=TCY|RUJI)/, "");
    if (THOR[name]) return THOR[name];
    // Pool and savers assets are other chains' coins
    for (const c of ["ethereum", "bitcoin", "cosmoshub", "bsc", "avalanche", "litecoin", "dogecoin", "bitcoincash", "base"]) {
      const hit = assetsOn(c).find(a => a.symbol === name && a.logoURI);
      if (hit) return hit.logoURI;
    }
    return null;
  }
  const fixed = FIXED[`${chain}:${address.toLowerCase()}`];
  if (fixed) return fixed;
  const evm = /^0x[0-9a-f]{40}$/i.test(address);
  const native = evm && (ZERO.test(address) || /^0xe{40}$/i.test(address));
  const matches = a => (native ? a.symbol === symbol : evm ? a.id.toLowerCase().endsWith(`:${address.toLowerCase()}`) : a.symbol === symbol);
  const listed = assetsOn(chain).find(a => matches(a) && a.logoURI);
  if (listed) return listed.logoURI;
  return (await search(chain, symbol)).tokens.find(a => matches(a) && a.logoURI)?.logoURI ?? null;
}

/** The logo's https address, or null. `chain` is a Swap page chain key, or "thorchain". */
export async function tokenIcon({ chain = "", symbol = "", address = "" }, { search = searchTokens } = {}) {
  const ask = { chain: String(chain), symbol: String(symbol).slice(0, 24), address: String(address).slice(0, 64) };
  if (ask.chain === "cosmos") ask.chain = "osmosis";            // Osmosis' list names every Cosmos coin the app reads
  if (!ask.symbol) return null;
  const key = `${ask.chain}|${ask.symbol}|${ask.address.toLowerCase()}`;
  if (!found.has(key)) {
    const work = lookUp(ask, search).then(url => (/^https:\/\//.test(url ?? "") ? url : null));
    found.set(key, work);
    work.catch(() => found.delete(key));                        // a failed look is asked again
  }
  return found.get(key).catch(() => null);
}

export const TOKEN_ICON_CSS = `
.tk { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 50%; background: #17808f; color: #fff; font-size: 9px; font-weight: 700; flex-shrink: 0; vertical-align: middle; overflow: hidden; }
.tk img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; background: #14181c; }
.tk-pair { display: inline-flex; margin-right: 0.55rem; vertical-align: middle; }
.tk-pair .tk + .tk { margin-left: -7px; }
.tk-one { margin-right: 0.55rem; }
`;

export const tokenIconScript = () => `(${tokenIconClient.toString()})();`;

/** Runs in the page: tokIcon(chain, symbol, address) and tokPair(chain, [[symbol, address], …]). */
function tokenIconClient() {
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  window.tokIcon = function (chain, symbol, address) {
    const q = new URLSearchParams({ chain: chain, symbol: symbol || "", address: address || "" });
    return '<span class="tk">' + esc(String(symbol || "?").slice(0, 2).toUpperCase()) + '<img src="/api/token-icon?' + esc(q.toString()) + '" alt="" onerror="this.remove()"></span>';
  };
  window.tokPair = function (chain, tokens) {
    return '<span class="tk-pair">' + tokens.map(t => window.tokIcon(chain, t[0], t[1])).join("") + "</span>";
  };
}
