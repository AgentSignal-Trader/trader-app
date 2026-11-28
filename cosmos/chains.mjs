/**
 * The Cosmos chains the app reads. Ported from toknwrks
 * (components/toknwrks/chains.ts, COSMOS_PORTFOLIO_CHAINS).
 *
 * `sharedKey`: the chain derives accounts the usual Cosmos way (coin type 118),
 * so one account has an address on every such chain, differing only in the
 * prefix. Injective and TX (formerly Coreum) derive a different key: an inj1
 * or core1 address says nothing about the others.
 *
 * `chainId` is the chain's own id: a signature is bound to it. `registry` is
 * the chain's folder in the Cosmos chain registry, where its gas price is published.
 *
 * `id` is only a label inside this app, in the same slot the EVM reader uses
 * for a chain id. `ibcOnOsmosis` is the chain's token as it trades on Osmosis,
 * used to price it.
 */
const list = [
  { key: "cosmos", chainId: "cosmoshub-4", registry: "cosmoshub",    name: "Cosmos Hub", prefix: "cosmos",   symbol: "ATOM",  denom: "uatom",  decimals: 6,  rest: "https://cosmos-rest.publicnode.com",        cgId: "cosmos",             sharedKey: true,  ibcOnOsmosis: "ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2" },
  { key: "osmosis", chainId: "osmosis-1", registry: "osmosis",   name: "Osmosis",    prefix: "osmo",     symbol: "OSMO",  denom: "uosmo",  decimals: 6,  rest: "https://osmosis-rest.publicnode.com",       cgId: "osmosis",            sharedKey: true,  ibcOnOsmosis: "uosmo" },
  { key: "akash", chainId: "akashnet-2", registry: "akash",     name: "Akash",      prefix: "akash",    symbol: "AKT",   denom: "uakt",   decimals: 6,  rest: "https://akash-rest.publicnode.com",         cgId: "akash-network",      sharedKey: true,  ibcOnOsmosis: "ibc/1480B8FD20AD5FCAE81EA87584D269547DD4D436843C1D20F15E00EB64743EF4" },
  { key: "regen", chainId: "regen-1", registry: "regen",     name: "Regen",      prefix: "regen",    symbol: "REGEN", denom: "uregen", decimals: 6,  rest: "https://rest-regen.ecostake.com",           cgId: "regen",              sharedKey: true,  ibcOnOsmosis: "ibc/1DCC8A6CB5689018431323953344A9F6CC4D0BFB261E88C9F7777372C10CD076" },
  { key: "celestia", chainId: "celestia", registry: "celestia",  name: "Celestia",   prefix: "celestia", symbol: "TIA",   denom: "utia",   decimals: 6,  rest: "https://celestia-rest.publicnode.com",      cgId: "celestia",           sharedKey: true,  ibcOnOsmosis: "ibc/D79E7D83AB399BFFF93433E54FAA480C191248FC556924A2A8351AE2638B3877" },
  { key: "atomone", chainId: "atomone-1", registry: "atomone",   name: "AtomOne",    prefix: "atone",    symbol: "ATONE", denom: "uatone", decimals: 6,  rest: "https://rest.cosmos.directory/atomone",     cgId: "atomone",            sharedKey: true,  ibcOnOsmosis: "ibc/BC26A7A805ECD6822719472BCB7842A48EF09DF206182F8F259B2593EB5D23FB" },
  { key: "injective", chainId: "injective-1", registry: "injective", name: "Injective",  prefix: "inj",      symbol: "INJ",   denom: "inj",    decimals: 18, rest: "https://injective-rest.publicnode.com",     cgId: "injective-protocol", sharedKey: false, ibcOnOsmosis: "ibc/64BA6E31FE887D66C6F8F31C7B1A80C7CA179239677B4088BB55F5EA07DBE273" },
  { key: "tx", chainId: "coreum-mainnet-1", registry: "coreum",        name: "TX",         prefix: "core",     symbol: "TX",    denom: "ucore",  decimals: 6,  rest: "https://rest-01.mainnet-1.tx.org",          cgId: "tx",                 sharedKey: false, ibcOnOsmosis: "ibc/F3166F4D31D6BA1EC6C9F5536F5DDDD4CC93DBA430F7419E7CDC41C497944A65" },
  { key: "juno", chainId: "juno-1", registry: "juno",      name: "Juno",       prefix: "juno",     symbol: "JUNO",  denom: "ujuno",  decimals: 6,  rest: "https://juno-rest.publicnode.com",          cgId: "juno-network",       sharedKey: true,  ibcOnOsmosis: "ibc/46B44899322F3CD854D2D46DEEF881958467CDD4B3B10086DA49296BBED94BED" },
  { key: "arkeo", chainId: "arkeo-main-v1", registry: "arkeo",     name: "Arkeo",      prefix: "arkeo",    symbol: "ARKEO", denom: "uarkeo", decimals: 8,  rest: "https://arkeo-mainnet.api.stakevillage.net", cgId: "arkeo",             sharedKey: true,  ibcOnOsmosis: "ibc/AD969E97A63B64B30A6E4D9F598341A403B849F5ACFEAA9F18DBD9255305EC65" },
  { key: "sentinel", chainId: "sentinelhub-2", registry: "sentinel",  name: "Sentinel",   prefix: "sent",     symbol: "P2P",   denom: "udvpn",  decimals: 6,  rest: "https://api-sentinel.busurnode.com",        cgId: "sentinel",           sharedKey: true,  ibcOnOsmosis: "ibc/9712DBB13B9631EDFA9BF61B55F1B2D290B2ADB67E3A4EB3A875F3B6081B3B84" },
  { key: "jackal", chainId: "jackal-1", registry: "jackal",    name: "Jackal",     prefix: "jkl",      symbol: "JKL",   denom: "ujkl",   decimals: 6,  rest: "https://rest.cosmos.directory/jackal",      cgId: "jackal-protocol",    sharedKey: true,  ibcOnOsmosis: "ibc/8E697BDABE97ACE8773C6DF7402B2D1D5104DD1EEABE12608E3469B7F64C15BA" },
];

export const COSMOS_CHAINS = list.map((c, i) => ({ ...c, id: 118000 + i }));
export const COSMOS_CHAIN_BY_ID = new Map(COSMOS_CHAINS.map(c => [c.id, c]));
export const OSMOSIS = COSMOS_CHAINS.find(c => c.key === "osmosis");
