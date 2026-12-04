// Ported from toknwrks lib/evm/client.ts (types removed, logic unchanged) on 2026-11-27.
// The same reader backs toknwrks' /defi/multiwallet/portfolio page: keep the two in step.
// Server-only: builds Alchemy URLs from ALCHEMY_API_KEY. Do not import from client components.
import { createPublicClient, defineChain, http } from 'viem';
import { MULTICALL3, getEvmChain } from './chains.mjs';

export function alchemyRpcUrl(chain) {
    return `https://${chain.alchemyNetwork}.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`;
}

export function alchemyNftUrl(chain) {
    return `https://${chain.alchemyNetwork}.g.alchemy.com/nft/v3/${process.env.ALCHEMY_API_KEY}`;
}

const clients = new Map();

/** Cached viem client with multicall batching. Throws for a chain not in EVM_CHAINS. */
export function getEvmClient(chainId) {
    const cached = clients.get(chainId);
    if (cached)
        return cached;

    const chain = getEvmChain(chainId);
    if (!chain)
        throw new Error(`Unsupported EVM chain ${chainId}`);

    const rpcUrl = alchemyRpcUrl(chain);
    const client = createPublicClient({
        chain: defineChain({
            id: chain.id,
            name: chain.name,
            nativeCurrency: { name: chain.native?.name ?? 'Ether', symbol: chain.native?.symbol ?? 'ETH', decimals: 18 },
            rpcUrls: { default: { http: [rpcUrl] } },
            contracts: { multicall3: { address: MULTICALL3 } },
        }),
        transport: http(rpcUrl),
        // Bigger multicall chunks: fewer round trips, kinder to Alchemy rate limits.
        batch: { multicall: { batchSize: 8192 } },
    });

    clients.set(chainId, client);
    return client;
}

/** Raw JSON-RPC call for Alchemy-specific methods (alchemy_getTokenBalances etc.). */
export async function alchemyRpc(chain, method, params) {
    const res = await fetch(alchemyRpcUrl(chain), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) {
        // Alchemy says why in the body (a network switched off in the app is a 403)
        const why = await res.json().then((d) => d?.error?.message).catch(() => null);
        throw new Error(`Alchemy ${chain.name} ${method}: HTTP ${res.status}${why ? ` ${why}` : ''}`);
    }
    const data = await res.json();
    if (data.error)
        throw new Error(`Alchemy ${chain.name} ${method}: ${data.error.message}`);
    return data.result;
}
