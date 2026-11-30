/**
 * lp/chains.mjs — where Uniswap lives on each chain the app manages positions on.
 *
 * Every address here was read back from its chain on 2026-11-30 (`checkDeployment`
 * does it again: the position manager's factory and wrapped-native token, the
 * router's factory, the V4 manager's pool manager and Permit2). A wrong address
 * does not fail loudly: on Base, Ethereum's router address is another contract
 * that accepts a swap and does nothing (see uniswap-api.mjs). Run the check
 * after changing anything.
 *
 * `vault` is the name the Vultisig SDK knows the chain by; a chain without one can
 * only be signed for with a key. Robinhood Chain arrived with SDK 11 (the app ran
 * 2.2.1 until 2026-11-30, which did not have it).
 */

import { createPublicClient, defineChain, http, getAddress, parseAbi } from "viem";

const alchemy = net => { const k = process.env.ALCHEMY_API_KEY; return k ? `https://${net}.g.alchemy.com/v2/${k}` : null; };
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

const RAW = {
  base: {
    id: 8453, name: "Base", vault: "Base", explorer: "https://basescan.org",
    rpc: () => alchemy("base-mainnet") ?? "https://mainnet.base.org",
    weth: "0x4200000000000000000000000000000000000006",
    v3: { npm: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1", factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", router: "0x2626664c2603336E57B271c5C0b26F421741e481" },
    v4: { pm: "0x7C5f5A4bBd8fD63184577525326123B519429bDc", poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b", stateView: "0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71" },
  },
  ethereum: {
    id: 1, name: "Ethereum", vault: "Ethereum", explorer: "https://etherscan.io",
    rpc: () => alchemy("eth-mainnet") ?? "https://ethereum-rpc.publicnode.com",
    weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    v3: { npm: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" },
    v4: { pm: "0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e", poolManager: "0x000000000004444c5dc75cB358380D2e3dE08A90", stateView: "0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227" },
  },
  arbitrum: {
    id: 42161, name: "Arbitrum", vault: "Arbitrum", explorer: "https://arbiscan.io",
    rpc: () => alchemy("arb-mainnet") ?? "https://arb1.arbitrum.io/rpc",
    weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    v3: { npm: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" },
    v4: null,                                    // the app does not read V4 positions on Arbitrum
  },
  robinhood: {
    id: 4663, name: "Robinhood Chain", vault: "Robinhood", explorer: "https://robinhoodchain.blockscout.com",
    rpc: () => alchemy("robinhood-mainnet") ?? "https://rpc.mainnet.chain.robinhood.com",
    weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
    v3: { npm: "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3", factory: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA", router: "0xCaf681a66D020601342297493863E78C959E5cb2" },
    v4: { pm: "0x58daEC3116aAE6D93017bAAea7749052E8a04fA7", poolManager: "0x8366a39CC670B4001A1121B8F6A443A643e40951", stateView: "0xF3334192D15450CDd385c8B70e03f9A6bD9E673b" },
  },
};

const sum = o => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, getAddress(v)]));
export const LP_CHAINS = Object.fromEntries(Object.entries(RAW).map(([key, c]) => [key, { ...c, key, weth: getAddress(c.weth), permit2: getAddress(PERMIT2), v3: sum(c.v3), v4: sum(c.v4) }]));

export const NATIVE = "0x0000000000000000000000000000000000000000";

export function lpChain(key) {
  const c = LP_CHAINS[String(key ?? "").toLowerCase()];
  if (!c) throw new Error(`The app does not manage positions on "${key}".`);
  return c;
}

/** The position manager for a version on a chain, or an error that says what is missing. */
export function managerFor(chain, version) {
  const c = typeof chain === "string" ? lpChain(chain) : chain;
  if (version === "v3") return c.v3.npm;
  if (version === "v4") { if (!c.v4) throw new Error(`Uniswap V4 positions on ${c.name} are not handled by the app.`); return c.v4.pm; }
  throw new Error(`Unknown Uniswap version "${version}".`);
}

const clients = new Map();
export function lpClient(key) {
  const c = lpChain(key);
  const url = c.rpc();
  const hit = clients.get(c.key);
  if (hit && hit.url === url) return hit.client;
  const chain = defineChain({ id: c.id, name: c.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } });
  const client = createPublicClient({ chain, transport: http(url), batch: { multicall: true } });
  clients.set(c.key, { url, client });
  return client;
}

export const txLink = (chain, hash) => `${lpChain(chain).explorer}/tx/${hash}`;

/** Read each contract's own idea of its neighbours. Returns the list of things that do not match. */
export async function checkDeployment(key, client = lpClient(key)) {
  const c = lpChain(key), wrong = [];
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const read = (address, sig, name) => client.readContract({ address, abi: parseAbi([sig]), functionName: name });
  const expect = async (what, address, sig, name, want) => {
    try { const got = await read(address, sig, name); if (!same(got, want)) wrong.push(`${what}: ${name}() is ${got}, expected ${want}`); }
    catch (e) { wrong.push(`${what}: ${name}() could not be read (${String(e.shortMessage ?? e.message).slice(0, 80)})`); }
  };
  await expect("V3 position manager", c.v3.npm, "function factory() view returns (address)", "factory", c.v3.factory);
  await expect("V3 position manager", c.v3.npm, "function WETH9() view returns (address)", "WETH9", c.weth);
  await expect("V3 router", c.v3.router, "function factory() view returns (address)", "factory", c.v3.factory);
  await expect("V3 router", c.v3.router, "function WETH9() view returns (address)", "WETH9", c.weth);
  if (c.v4) {
    await expect("V4 position manager", c.v4.pm, "function permit2() view returns (address)", "permit2", c.permit2);
    await expect("V4 position manager", c.v4.pm, "function poolManager() view returns (address)", "poolManager", c.v4.poolManager);
    await expect("V4 state view", c.v4.stateView, "function poolManager() view returns (address)", "poolManager", c.v4.poolManager);
  }
  return wrong;
}
