// Ported from toknwrks lib/evm/chains.ts (types removed, logic unchanged) on 2026-11-27.
// 2026-12-04: Arbitrum, Polygon, BNB Chain and Avalanche added here only; toknwrks has not got them.
// The same reader backs toknwrks' /defi/multiwallet/portfolio page: keep the two in step.

export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

export const EVM_CHAINS = [
    {
        id: 1,
        key: 'ethereum',
        name: 'Ethereum',
        alchemyNetwork: 'eth-mainnet',
        llamaPrefix: 'ethereum',
        geckoNetwork: 'eth',
        dexscreenerSlug: 'ethereum',
        explorer: 'https://etherscan.io',
        wrappedNative: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
        alchemyPriceFallback: false,
        uniswap: {
            v3PositionManager: '0xc36442b4a4522e871399cd717abdd847ab11fe88',
            v3Factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
            v4PositionManager: '0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e',
            v4StateView: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227',
            v2Factory: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f',
        },
    },
    {
        id: 8453,
        key: 'base',
        name: 'Base',
        alchemyNetwork: 'base-mainnet',
        llamaPrefix: 'base',
        geckoNetwork: 'base',
        dexscreenerSlug: 'base',
        explorer: 'https://basescan.org',
        wrappedNative: '0x4200000000000000000000000000000000000006',
        alchemyPriceFallback: false,
        uniswap: {
            v3PositionManager: '0x03a520b32c04bf3beef7beb72e919cf822ed34f1',
            v3Factory: '0x33128a8fc17869897dce68ed026d694621f6fdfd',
            v4PositionManager: '0x7c5f5a4bbd8fd63184577525326123b519429bdc',
            v4StateView: '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71',
            v2Factory: '0x8909dc15e40173ff4699343b6eb8132c65e18ec6',
        },
    },
    {
        id: 4663,
        key: 'robinhood',
        name: 'Robinhood Chain',
        alchemyNetwork: 'robinhood-mainnet',
        llamaPrefix: 'robinhood',
        geckoNetwork: 'robinhood',
        dexscreenerSlug: 'robinhood',
        explorer: 'https://robinhoodchain.blockscout.com',
        wrappedNative: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
        alchemyPriceFallback: true,
        uniswap: {
            v3PositionManager: '0x73991a25c818bf1f1128deaab1492d45638de0d3',
            v3Factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
            v4PositionManager: '0x58daec3116aae6d93017baaea7749052e8a04fa7',
            v4StateView: '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b',
        },
    },
    {
        id: 42161,
        key: 'arbitrum',
        name: 'Arbitrum',
        alchemyNetwork: 'arb-mainnet',
        llamaPrefix: 'arbitrum',
        geckoNetwork: 'arbitrum',
        dexscreenerSlug: 'arbitrum',
        explorer: 'https://arbiscan.io',
        wrappedNative: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
        alchemyPriceFallback: false,
        uniswap: {
            v3PositionManager: '0xc36442b4a4522e871399cd717abdd847ab11fe88',
            v3Factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
            v4PositionManager: '0xd88f38f930b7952f2db2432cb002e7abbf3dd869',
            v4StateView: '0x76fd297e2d437cd7f76d50f01afe6160f86e9990',
            v2Factory: '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9',
        },
    },
    // Tokens only below: the app swaps to these but handles no liquidity positions on them.
    {
        id: 137,
        key: 'polygon',
        name: 'Polygon',
        alchemyNetwork: 'polygon-mainnet',
        llamaPrefix: 'polygon',
        geckoNetwork: 'polygon_pos',
        dexscreenerSlug: 'polygon',
        explorer: 'https://polygonscan.com',
        wrappedNative: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
        alchemyPriceFallback: false,
        native: { symbol: 'POL', name: 'POL' },
        uniswap: {},
    },
    {
        id: 56,
        key: 'bsc',
        name: 'BNB Chain',
        alchemyNetwork: 'bnb-mainnet',
        llamaPrefix: 'bsc',
        geckoNetwork: 'bsc',
        dexscreenerSlug: 'bsc',
        explorer: 'https://bscscan.com',
        wrappedNative: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
        alchemyPriceFallback: false,
        native: { symbol: 'BNB', name: 'BNB' },
        uniswap: {},
    },
    {
        id: 43114,
        key: 'avalanche',
        name: 'Avalanche',
        alchemyNetwork: 'avax-mainnet',
        llamaPrefix: 'avax',
        geckoNetwork: 'avax',
        dexscreenerSlug: 'avalanche',
        explorer: 'https://snowtrace.io',
        wrappedNative: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7',
        alchemyPriceFallback: false,
        native: { symbol: 'AVAX', name: 'Avalanche' },
        uniswap: {},
    },
];

export const EVM_CHAIN_IDS = EVM_CHAINS.map((c) => c.id);

export function getEvmChain(chainId) {
    return EVM_CHAINS.find((c) => c.id === chainId);
}

/**
 * Alchemy Modular Account v2 factory, same address on all three chains. Our apps
 * (accumulate-imd) create each user's smart wallet with
 * createSemiModularAccount(ownerEoa, salt 0), so getAddressSemiModular(eoa, 0)
 * gives the smart wallet an EOA controls.
 */
export const ALCHEMY_MAV2_FACTORY = '0x00000000000017c61b5bee81050ec8efc9c6fecd';
