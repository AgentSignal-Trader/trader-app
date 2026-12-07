/**
 * swap/chains.mjs — every network the Swap page offers, and how the app reaches it.
 *
 * Ported from toknwrks lib/swap/assets.ts (CHAINS). What differs: there is no browser
 * wallet here. `signs` says which of the app's own wallets can pay on a chain:
 *   evm      key wallets and vault shares (Settings → Wallets)
 *   cosmos   Keplr-key wallets and the older Vultisig vault
 *   deposit  nobody: the owner pays an address from a wallet outside the app
 *   none     receive only (Solana: the app holds no Solana key)
 *
 * `vault` is the Vultisig SDK's name for an EVM chain; without one only a key signs there.
 */

import { createPublicClient, defineChain, http } from "viem";
import { LP_CHAINS, lpClient } from "../lp/chains.mjs";
import { COSMOS_CHAINS } from "../cosmos/chains.mjs";

const alchemy = net => { const k = process.env.ALCHEMY_API_KEY; return k ? `https://${net}.g.alchemy.com/v2/${k}` : null; };
const EVM_ADDRESS = "^0x[0-9a-fA-F]{40}$";
const ICONS = "https://raw.githubusercontent.com/0xsquid/assets/main/images/webp128/chains";
const SK_LOGOS = "https://tokens.swapkit.dev/images";

// The chains Uniswap's Trading API serves for us come from lp/chains.mjs (same RPC, same vault name). Arbitrum since
// 2026-12-07 (it was SwapKit's alone): the fee then goes to the owner's own address, with the other Uniswap chains.
const uni = (key, code, icon) => {
  const c = LP_CHAINS[key];
  return { key, name: c.name, kind: "evm", signs: "evm", evmChainId: c.id, vault: c.vault, swapkitChainId: String(c.id), swapkitCode: code, uniswap: true, native: "ETH", icon: `${ICONS}/${icon}.webp`, explorer: c.explorer, addressPattern: EVM_ADDRESS };
};
// EVM chains only SwapKit serves. Public RPCs unless an Alchemy key is set.
const sk = (key, name, id, code, native, nativeName, icon, explorer, net, publicRpc, vault) =>
  ({ key, name, kind: "evm", signs: "evm", evmChainId: id, vault, swapkitChainId: String(id), swapkitCode: code, native, nativeName, icon: `${ICONS}/${icon}.webp`, explorer, addressPattern: EVM_ADDRESS, rpc: () => alchemy(net) ?? publicRpc });

const cosmos = (key, code, pattern, mintscan) => {
  const c = COSMOS_CHAINS.find(x => x.key === key);
  return { key: key === "cosmos" ? "cosmoshub" : key, cosmosKey: key, name: c.name, kind: "cosmos", signs: "cosmos", swapkitChainId: c.chainId, swapkitCode: code, rest: c.rest, icon: `${ICONS}/${key === "cosmos" ? "cosmoshub" : key}.webp`, explorer: `https://www.mintscan.io/${mintscan}`, addressPattern: pattern };
};
const utxo = (key, name, code, pattern, explorerTx, icon) =>
  ({ key, name, kind: "utxo", signs: "deposit", swapkitChainId: key, swapkitCode: code, icon, explorerTx, addressPattern: pattern });

export const CHAINS = [
  uni("ethereum", "ETH", "ethereum"),
  uni("base", "BASE", "base"),
  uni("robinhood", "HOOD", "robinhood"),
  uni("arbitrum", "ARB", "arbitrum"),
  sk("optimism", "Optimism", 10, "OP", "ETH", "Ethereum", "optimism", "https://optimistic.etherscan.io", "opt-mainnet", "https://mainnet.optimism.io", "Optimism"),
  sk("polygon", "Polygon", 137, "POL", "POL", "Polygon", "polygon", "https://polygonscan.com", "polygon-mainnet", "https://polygon-bor-rpc.publicnode.com", "Polygon"),
  sk("bsc", "BNB Chain", 56, "BSC", "BNB", "BNB", "binance", "https://bscscan.com", "bnb-mainnet", "https://bsc-rpc.publicnode.com", "BSC"),
  sk("avalanche", "Avalanche", 43114, "AVAX", "AVAX", "Avalanche", "avalanche", "https://snowtrace.io", "avax-mainnet", "https://api.avax.network/ext/bc/C/rpc", "Avalanche"),
  cosmos("cosmos", "GAIA", "^cosmos1[02-9ac-hj-np-z]{38}$", "cosmos"),
  { ...cosmos("osmosis", null, "^osmo1[02-9ac-hj-np-z]{38}$", "osmosis"), swapkitChainId: null, swapkitCode: null },
  utxo("bitcoin", "Bitcoin", "BTC", "^([13][1-9A-HJ-NP-Za-km-z]{25,34}|bc1[02-9ac-hj-np-z]{11,71})$", "https://mempool.space/tx/", `${ICONS}/bitcoin.webp`),
  { key: "solana", name: "Solana", kind: "solana", signs: "solana", swapkitChainId: "solana", swapkitCode: "SOL", icon: `${ICONS}/solana.webp`, explorerTx: "https://solscan.io/tx/", addressPattern: "^[1-9A-HJ-NP-Za-km-z]{32,44}$" },
  utxo("dogecoin", "Dogecoin", "DOGE", "^[DA9][1-9A-HJ-NP-Za-km-z]{33}$", "https://dogechain.info/tx/", `${SK_LOGOS}/doge.doge.png`),
  utxo("litecoin", "Litecoin", "LTC", "^([LM3][1-9A-HJ-NP-Za-km-z]{26,33}|ltc1[02-9ac-hj-np-z]{11,71})$", "https://litecoinspace.org/tx/", `${SK_LOGOS}/ltc.ltc.png`),
  utxo("bitcoincash", "Bitcoin Cash", "BCH", "^((bitcoincash:)?[qp][02-9ac-hj-np-z]{41}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$", "https://blockchair.com/bitcoin-cash/transaction/", `${SK_LOGOS}/bch.bch.png`),
];

const byKey = new Map(CHAINS.map(c => [c.key, c]));
export function getChain(key) {
  const c = byKey.get(String(key ?? ""));
  if (!c) throw new Error(`The Swap page does not offer "${key}".`);
  return c;
}
export const chainByEvmId = id => CHAINS.find(c => c.evmChainId === Number(id)) ?? null;
export const txUrl = (chain, hash) => { const c = typeof chain === "string" ? getChain(chain) : chain; return c.explorerTx ? c.explorerTx + hash : `${c.explorer}/tx/${hash}`; };
export const validAddress = (chain, address) => new RegExp((typeof chain === "string" ? getChain(chain) : chain).addressPattern).test(String(address ?? ""));

const clients = new Map();
/** A read client for any EVM chain on the page. */
export function evmClient(key) {
  const c = getChain(key);
  if (c.kind !== "evm") throw new Error(`${c.name} is not an EVM chain.`);
  if (LP_CHAINS[c.key]) return lpClient(c.key);
  const url = c.rpc();
  const hit = clients.get(c.key);
  if (hit && hit.url === url) return hit.client;
  const chain = defineChain({ id: c.evmChainId, name: c.name, nativeCurrency: { name: c.nativeName, symbol: c.native, decimals: 18 }, rpcUrls: { default: { http: [url] } } });
  const client = createPublicClient({ chain, transport: http(url) });
  clients.set(c.key, { url, client });
  return client;
}
export const evmRpc = key => { const c = getChain(key); return LP_CHAINS[c.key] ? LP_CHAINS[c.key].rpc() : c.rpc(); };
