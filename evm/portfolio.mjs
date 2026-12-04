// Ported from toknwrks lib/evm/portfolio.ts (types removed, logic unchanged) on 2026-11-27.
// The same reader backs toknwrks' /defi/multiwallet/portfolio page: keep the two in step.
// Server-only: everything one address holds on one EVM chain, valued in USD.
//
//   - native ETH
//   - ERC-20s discovered by Alchemy (kept only when a price source knows them,
//     which is also what filters airdropped spam)
//   - Uniswap V2 LP tokens (pair verified against the factory), V3 and V4 positions
//   - contracts the user added by hand: any ERC-20, ERC-4626 vault, LP token,
//     or staking contract (see `readManualContracts`)
import { formatUnits, getAddress, isAddress, parseAbi } from 'viem';
import { EVM_CHAINS } from './chains.mjs';
import { alchemyRpc, getEvmClient } from './client.mjs';
import { NATIVE_ADDRESS, fetchTokenPrices } from './prices.mjs';
import { fetchV3Positions, fetchV4Positions } from './uniswap.mjs';

/** Alchemy pages ERC-20 balances 100 at a time. */
const MAX_BALANCE_PAGES = 10;
/** Unpriced discovered tokens checked for being a Uniswap V2 pair. */
const MAX_V2_CANDIDATES = 200;
/** Holdings worth less than this (USD) are dropped as dust. Unpriced ones are kept. */
export const DUST_USD = 0.25;

const ERC20_ABI = parseAbi([
    'function symbol() view returns (string)',
    'function name() view returns (string)',
    'function decimals() view returns (uint8)',
    'function balanceOf(address account) view returns (uint256)',
    'function totalSupply() view returns (uint256)',
]);

const DERIVE_ABI = parseAbi([
    'function asset() view returns (address)',
    'function convertToAssets(uint256 shares) view returns (uint256)',
    'function factory() view returns (address)',
    'function token0() view returns (address)',
    'function token1() view returns (address)',
    'function getReserves() view returns (uint256 reserve0, uint256 reserve1, uint256 blockTimestampLast)',
    'function getPair(address tokenA, address tokenB) view returns (address)',
]);

// Staking contracts have no standard interface. These are the getter names that
// cover the common families (Synthetix StakingRewards, MasterChef-style single
// pools, Curve-style gauges, simple lockers). Each is tried; the first that
// answers wins. A struct return is read as its first word, which is the amount
// in every one of these families.
const STAKED_TOKEN_FNS = [
    'stakingToken', 'stakedToken', 'stakeToken', 'token', 'underlying', 'want', 'lpToken', 'lp_token', 'depositToken', 'asset',
];
const STAKED_BALANCE_FNS = [
    'balanceOf', 'stakedBalanceOf', 'stakedBalance', 'stakeOf', 'getStake', 'stakes', 'staked', 'userInfo', 'deposits', 'depositOf',
];
const REWARD_TOKEN_FNS = ['rewardsToken', 'rewardToken', 'reward_token'];
const REWARD_BALANCE_FNS = ['earned', 'pendingReward', 'pendingRewards', 'claimable'];

const REWARD_LIST_ABI = parseAbi([
    'function rewardTokens() view returns (address[])',
    'function earned(address account, address token) view returns (uint256)',
]);

const addressGetterAbi = (name) => parseAbi([`function ${name}() view returns (address)`]);
const accountUintAbi = (name) => parseAbi([`function ${name}(address account) view returns (uint256)`]);

const lc = (a) => a.toLowerCase();
const isRealAddress = (v) => typeof v === 'string' && isAddress(v) && lc(v) !== NATIVE_ADDRESS;
const toNumber = (raw, decimals) => Number(formatUnits(raw, decimals));
const okValue = (r) => (r && r.status === 'success' ? r.result : undefined);

/** symbol/name/decimals for tokens that answer decimals(). Others are left out. */
async function readBaseMeta(chain, tokens, hints = {}) {
    if (tokens.length === 0)
        return {};
    const results = (await getEvmClient(chain.id).multicall({
        contracts: tokens.flatMap((t) => {
            const address = t;
            return [
                { address, abi: ERC20_ABI, functionName: 'symbol' },
                { address, abi: ERC20_ABI, functionName: 'name' },
                { address, abi: ERC20_ABI, functionName: 'decimals' },
            ];
        }),
    }));

    const out = {};
    tokens.forEach((token, i) => {
        const hint = hints[token];
        const decimals = okValue(results[i * 3 + 2]) ?? hint?.decimals;
        if (decimals === undefined)
            return;
        // Old tokens (MKR) return bytes32 symbols, which fail string decoding: fall back to the price feed's symbol.
        const symbol = okValue(results[i * 3]) || hint?.symbol || '???';
        out[token] = { symbol, name: okValue(results[i * 3 + 1]) || symbol, decimals };
    });
    return out;
}

/**
 * Describe ERC-20s by address (lowercase keys).
 *
 * `discovered`: tokens Alchemy found in a wallet. Only those with a price are
 *   returned. A token with no direct price is still kept if it is a genuine
 *   Uniswap V2 pair (the factory confirms it); nothing else is derived, because
 *   a spam token can fake asset()/convertToAssets().
 * `trusted`: tokens the user added by hand. Every ERC-20 is returned, priced
 *   directly, or failing that as an ERC-4626 vault, a V2-style LP token, or a
 *   1:1 wrapper around its staking token.
 */
async function describeTokens(chain, tokens, mode) {
    const wanted = [...new Set(tokens.map(lc))];
    if (wanted.length === 0)
        return {};
    const client = getEvmClient(chain.id);
    const trusted = mode === 'trusted';

    const direct = await fetchTokenPrices(chain, wanted, trusted ? { alchemyFallback: true, dexFallback: true } : {});
    const unpriced = wanted.filter((t) => !direct[t]);

    // --- Probe unpriced tokens for a way to derive a price -------------------
    const candidates = trusted ? unpriced : chain.uniswap.v2Factory ? unpriced.slice(0, MAX_V2_CANDIDATES) : [];
    const PROBES = 5 + (trusted ? STAKED_TOKEN_FNS.length : 0);
    const probe = candidates.length
        ? (await client.multicall({
            contracts: candidates.flatMap((t) => {
                const address = t;
                return [
                    { address, abi: DERIVE_ABI, functionName: 'factory' },
                    { address, abi: DERIVE_ABI, functionName: 'token0' },
                    { address, abi: DERIVE_ABI, functionName: 'token1' },
                    { address, abi: DERIVE_ABI, functionName: 'getReserves' },
                    { address, abi: ERC20_ABI, functionName: 'totalSupply' },
                    ...(trusted
                        ? STAKED_TOKEN_FNS.map((fn) => ({ address, abi: addressGetterAbi(fn), functionName: fn }))
                        : []),
                ];
            }),
        }))
        : [];
    const pairs = {};
    const vaultAssets = {};
    const wrapped = {};

    candidates.forEach((token, i) => {
        const at = i * PROBES;
        const factory = okValue(probe[at]);
        const token0 = okValue(probe[at + 1]);
        const token1 = okValue(probe[at + 2]);
        const reserves = okValue(probe[at + 3]);
        const totalSupply = okValue(probe[at + 4]);

        if (isRealAddress(token0) && isRealAddress(token1) && reserves && totalSupply && totalSupply > 0n) {
            // Discovered tokens must claim the real Uniswap V2 factory; getPair() confirms it below.
            if (trusted || (factory && lc(factory) === chain.uniswap.v2Factory)) {
                pairs[token] = { token0, token1, reserve0: reserves[0], reserve1: reserves[1], totalSupply };
            }
            return;
        }
        if (!trusted)
            return;

        const getter = (name) => okValue(probe[at + 5 + STAKED_TOKEN_FNS.indexOf(name)]);
        const asset = getter('asset');
        if (isRealAddress(asset)) {
            vaultAssets[token] = asset;
            return;
        }
        const inner = STAKED_TOKEN_FNS.map(getter).find((a) => isRealAddress(a) && lc(a) !== token);
        if (inner)
            wrapped[token] = inner;
    });

    if (!trusted && chain.uniswap.v2Factory && Object.keys(pairs).length > 0) {
        const pairTokens = Object.keys(pairs);
        const checks = (await client.multicall({
            contracts: pairTokens.map((t) => ({
                address: chain.uniswap.v2Factory,
                abi: DERIVE_ABI,
                functionName: 'getPair',
                args: [pairs[t].token0, pairs[t].token1],
            })),
        }));
        pairTokens.forEach((t, i) => {
            const real = okValue(checks[i]);
            if (!real || lc(real) !== t)
                delete pairs[t];
        });
    }

    // --- Metadata for everything we will return, plus the underlying tokens --
    const underlyingTokens = [
        ...new Set([
            ...Object.values(pairs).flatMap((p) => [p.token0, p.token1]),
            ...Object.values(vaultAssets),
            ...Object.values(wrapped),
        ].map(lc)),
    ];
    const keep = trusted ? wanted : wanted.filter((t) => direct[t] || pairs[t]);

    const [meta, underlyingPrices] = await Promise.all([
        readBaseMeta(chain, [...new Set([...keep, ...underlyingTokens])], direct),
        fetchTokenPrices(chain, underlyingTokens, { alchemyFallback: true, dexFallback: trusted }),
    ]);

    // ERC-4626: assets per whole share.
    const vaultTokens = Object.keys(vaultAssets).filter((t) => meta[t]);
    const vaultRates = vaultTokens.length
        ? (await client.multicall({
            contracts: vaultTokens.map((t) => ({
                address: t,
                abi: DERIVE_ABI,
                functionName: 'convertToAssets',
                args: [10n ** BigInt(meta[t].decimals)],
            })),
        }))
        : [];

    const out = {};
    for (const token of keep) {
        const base = meta[token];
        if (!base)
            continue; // not an ERC-20
        const info = { address: token, ...base, priceUsd: direct[token]?.price ?? null, kind: 'token' };

        const pair = pairs[token];
        const assetAddr = vaultAssets[token] ? lc(vaultAssets[token]) : undefined;
        const innerAddr = wrapped[token] ? lc(wrapped[token]) : undefined;

        if (info.priceUsd === null && pair) {
            const m0 = meta[lc(pair.token0)];
            const m1 = meta[lc(pair.token1)];
            if (m0 && m1) {
                const supply = toNumber(pair.totalSupply, base.decimals);
                const per0 = toNumber(pair.reserve0, m0.decimals) / supply;
                const per1 = toNumber(pair.reserve1, m1.decimals) / supply;
                const p0 = underlyingPrices[lc(pair.token0)]?.price ?? null;
                const p1 = underlyingPrices[lc(pair.token1)]?.price ?? null;
                info.kind = 'lp-v2';
                info.symbol = `${m0.symbol}/${m1.symbol}`;
                info.underlying = [
                    { symbol: m0.symbol, perUnit: per0, priceUsd: p0 },
                    { symbol: m1.symbol, perUnit: per1, priceUsd: p1 },
                ];
                // A constant-product pool holds equal value on both sides, so one priced side is enough.
                if (p0 !== null && p1 !== null)
                    info.priceUsd = per0 * p0 + per1 * p1;
                else if (p0 !== null)
                    info.priceUsd = 2 * per0 * p0;
                else if (p1 !== null)
                    info.priceUsd = 2 * per1 * p1;
            }
        }
        else if (info.priceUsd === null && assetAddr && meta[assetAddr]) {
            const rate = okValue(vaultRates[vaultTokens.indexOf(token)]);
            const assetMeta = meta[assetAddr];
            const assetPrice = underlyingPrices[assetAddr]?.price ?? null;
            if (rate !== undefined) {
                const perUnit = toNumber(rate, assetMeta.decimals);
                info.kind = 'vault';
                info.underlying = [{ symbol: assetMeta.symbol, perUnit, priceUsd: assetPrice }];
                if (assetPrice !== null)
                    info.priceUsd = perUnit * assetPrice;
            }
        }
        else if (info.priceUsd === null && innerAddr && meta[innerAddr]) {
            const innerPrice = underlyingPrices[innerAddr]?.price ?? null;
            info.kind = 'staked';
            info.underlying = [{ symbol: meta[innerAddr].symbol, perUnit: 1, priceUsd: innerPrice }];
            info.priceUsd = innerPrice;
        }

        out[token] = info;
    }
    return out;
}

function tokenHolding(chain, info, raw, manual) {
    const amount = toNumber(raw, info.decimals);
    const parts = info.underlying?.map((u) => ({
        symbol: u.symbol,
        amount: u.perUnit * amount,
        usdValue: u.priceUsd !== null ? u.perUnit * amount * u.priceUsd : null,
    }));
    return {
        id: `${chain.id}:${info.kind}:${info.address}`,
        chainId: chain.id,
        kind: info.kind,
        contract: info.address,
        symbol: info.symbol,
        name: info.kind === 'lp-v2' ? `${info.name} LP` : info.name,
        amount,
        priceUsd: info.priceUsd,
        usdValue: info.priceUsd !== null ? amount * info.priceUsd : null,
        parts,
        manual,
    };
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** Non-zero ERC-20 balances of `holder`, lowercase token address → raw balance. */
async function readErc20Balances(chain, holder) {
    const out = {};
    let pageKey;
    for (let page = 0; page < MAX_BALANCE_PAGES; page++) {
        const result = await alchemyRpc(chain, 'alchemy_getTokenBalances', pageKey ? [holder, 'erc20', { pageKey }] : [holder, 'erc20']);

        for (const t of result.tokenBalances ?? []) {
            if (!t.tokenBalance || t.tokenBalance === '0x')
                continue;
            const raw = BigInt(t.tokenBalance);
            if (raw > 0n)
                out[lc(t.contractAddress)] = raw;
        }
        pageKey = result.pageKey;
        if (!pageKey)
            break;
    }
    return out;
}

function positionHolding(chain, p, version) {
    if (!p.hasLiquidity && !p.hasFees)
        return null;

    // A token no feed prices can be valued at the pool's own spot price against the
    // other side, but only while the position is in range and actually holds the
    // priced token. Out of range, the spot price of a thin pool is arbitrary (it
    // can sit at whatever tick it was initialised or pushed to) and would turn a
    // bag of worthless tokens into a huge number.
    let price0 = p.token0.priceUsd;
    let price1 = p.token1.priceUsd;
    let fromPool = '';
    if (p.inRange === true && p.poolPrice !== null && p.poolPrice > 0) {
        if (price0 === null && price1 !== null && p.amount1 > 0) {
            price0 = price1 * p.poolPrice;
            fromPool = p.token0.symbol;
        }
        else if (price1 === null && price0 !== null && p.amount0 > 0) {
            price1 = price0 / p.poolPrice;
            fromPool = p.token1.symbol;
        }
    }

    const sides = [
        { symbol: p.token0.symbol, amount: p.amount0 + parseFloat(p.fees0), fees: parseFloat(p.fees0), price: price0 },
        { symbol: p.token1.symbol, amount: p.amount1 + parseFloat(p.fees1), fees: parseFloat(p.fees1), price: price1 },
    ];
    const parts = sides.map((s) => ({
        symbol: s.symbol,
        amount: s.amount,
        usdValue: s.price !== null ? s.amount * s.price : null,
    }));
    // A side holding nothing does not need a price for the total to be complete.
    const unknown = sides.some((s) => s.amount > 0 && s.price === null);
    const known = parts.reduce((sum, part) => sum + (part.usdValue ?? 0), 0);
    const feesUsd = sides.reduce((sum, s) => sum + (s.price !== null ? s.fees * s.price : 0), 0);

    const range = !p.hasLiquidity ? 'Closed, fees uncollected' : p.inRange === null ? '' : p.inRange ? 'In range' : 'Out of range';
    const feeNote = feesUsd >= 0.01 ? `$${feesUsd.toFixed(2)} uncollected fees` : '';
    const unpricedSymbols = sides.filter((s) => s.amount > 0 && s.price === null).map((s) => s.symbol);
    const priceNote = unknown ? `No price for ${unpricedSymbols.join(' or ')}` : fromPool ? `${fromPool} priced from this pool` : '';

    const manager = version === 'v3' ? chain.uniswap.v3PositionManager : chain.uniswap.v4PositionManager;
    const kind = version === 'v3' ? 'lp-v3' : 'lp-v4';
    return {
        id: `${chain.id}:${kind}:${p.tokenId}`,
        chainId: chain.id,
        kind,
        contract: manager,
        tokenId: p.tokenId,
        symbol: `${p.token0.symbol}/${p.token1.symbol}`,
        name: `Uniswap ${version.toUpperCase()} ${p.feeDisplay} #${p.tokenId}`,
        amount: null,
        priceUsd: null,
        // With one side unpriced the priced side still counts; the note says the total is partial.
        usdValue: unknown && known === 0 ? null : known,
        parts,
        range: p.hasLiquidity && p.currentTick != null ? { tickLower: p.tickLower, tickUpper: p.tickUpper, currentTick: p.currentTick, inRange: p.inRange } : null,
        note: [range, feeNote, priceNote].filter(Boolean).join(' · ') || undefined,
        manual: false,
    };
}

// ---------------------------------------------------------------------------
// Contracts added by hand
// ---------------------------------------------------------------------------

/**
 * Value `holder`'s stake in each contract the user added on this chain.
 *
 * ERC-20s (plain tokens, receipt tokens, vault shares, LP tokens, gauges) are
 * valued through `describeTokens(…, 'trusted')`. Anything else is treated as a
 * staking contract: we look for the holder's staked amount, the token being
 * staked and any pending reward, using the getter names listed at the top.
 */
async function readManualContracts(chain, holder, contracts) {
    if (contracts.length === 0)
        return { holdings: [], warnings: [] };
    const client = getEvmClient(chain.id);

    const PER = 2 + STAKED_BALANCE_FNS.length + STAKED_TOKEN_FNS.length + REWARD_BALANCE_FNS.length + REWARD_TOKEN_FNS.length;
    const results = (await client.multicall({
        contracts: contracts.flatMap((c) => {
            const address = c;
            return [
                { address, abi: ERC20_ABI, functionName: 'decimals' },
                { address, abi: ERC20_ABI, functionName: 'symbol' },
                ...STAKED_BALANCE_FNS.map((fn) => ({ address, abi: accountUintAbi(fn), functionName: fn, args: [holder] })),
                ...STAKED_TOKEN_FNS.map((fn) => ({ address, abi: addressGetterAbi(fn), functionName: fn })),
                ...REWARD_BALANCE_FNS.map((fn) => ({ address, abi: accountUintAbi(fn), functionName: fn, args: [holder] })),
                ...REWARD_TOKEN_FNS.map((fn) => ({ address, abi: addressGetterAbi(fn), functionName: fn })),
            ];
        }),
    }));
    const probes = contracts.map((contract, i) => {
        let at = i * PER;
        const decimals = okValue(results[at]);
        const symbol = okValue(results[at + 1]);
        at += 2;
        const balances = STAKED_BALANCE_FNS.map((_, n) => okValue(results[at + n]));
        at += STAKED_BALANCE_FNS.length;
        const stakedTokens = STAKED_TOKEN_FNS.map((_, n) => okValue(results[at + n]));
        at += STAKED_TOKEN_FNS.length;
        const rewards = REWARD_BALANCE_FNS.map((_, n) => okValue(results[at + n]));
        at += REWARD_BALANCE_FNS.length;
        const rewardTokens = REWARD_TOKEN_FNS.map((_, n) => okValue(results[at + n]));

        const isErc20 = decimals !== undefined && symbol !== undefined && balances[0] !== undefined;
        const stakedToken = stakedTokens.find((a) => isRealAddress(a) && lc(a) !== contract);
        const rewardToken = rewardTokens.find(isRealAddress);
        return {
            contract,
            isErc20,
            // ERC-20: balanceOf is the answer. Staking contract: the first getter reporting a non-zero amount.
            balance: isErc20 ? balances[0] : balances.find((b) => b !== undefined && b > 0n),
            stakedToken: stakedToken ? lc(stakedToken) : undefined,
            reward: rewards.find((r) => r !== undefined && r > 0n),
            rewardToken: rewardToken ? lc(rewardToken) : undefined,
        };
    });

    const erc20s = probes.filter((p) => p.isErc20).map((p) => p.contract);
    const stakingProbes = probes.filter((p) => !p.isErc20);

    // Multi-reward staking contracts list their reward tokens and pay earned(account, token).
    if (stakingProbes.length > 0) {
        const lists = (await client.multicall({
            contracts: stakingProbes.map((p) => ({ address: p.contract, abi: REWARD_LIST_ABI, functionName: 'rewardTokens' })),
        }));
        const wanted = stakingProbes.flatMap((p, i) => (okValue(lists[i]) ?? []).filter(isRealAddress).slice(0, 10).map((token) => ({ p, token: lc(token) })));
        if (wanted.length > 0) {
            const earned = (await client.multicall({
                contracts: wanted.map(({ p, token }) => ({
                    address: p.contract,
                    abi: REWARD_LIST_ABI,
                    functionName: 'earned',
                    args: [holder, token],
                })),
            }));
            wanted.forEach(({ p, token }, i) => {
                const amount = okValue(earned[i]);
                if (amount !== undefined && amount > 0n)
                    (p.extraRewards ??= []).push({ token, amount });
            });
        }
    }

    // A staked balance with no getter naming the token (project-specific names like
    // imdo()): infer it from what the staking contract itself holds. Tokens the user
    // also added are tried first, then every ERC-20 the contract holds. The token
    // must cover the holder's stake, and reward tokens are ruled out on a tie.
    for (const p of stakingProbes) {
        if (p.stakedToken || p.balance === undefined || p.balance === 0n)
            continue;
        const stake = p.balance;
        const pick = (held) => {
            let options = held.filter((h) => h.amount >= stake && h.token !== p.contract);
            if (options.length > 1) {
                const rewards = new Set([p.rewardToken, ...(p.extraRewards ?? []).map((r) => r.token)]);
                const nonReward = options.filter((o) => !rewards.has(o.token));
                if (nonReward.length > 0)
                    options = nonReward;
            }
            return options.length === 1 ? options[0].token : undefined;
        };

        let found;
        if (erc20s.length > 0) {
            const held = (await client.multicall({
                contracts: erc20s.map((token) => ({
                    address: token,
                    abi: ERC20_ABI,
                    functionName: 'balanceOf',
                    args: [p.contract],
                })),
            }));
            found = pick(erc20s.map((token, i) => ({ token, amount: okValue(held[i]) ?? 0n })));
        }
        if (!found) {
            const held = await readErc20Balances(chain, p.contract).catch(() => ({}));
            found = pick(Object.entries(held).map(([token, amount]) => ({ token, amount })));
        }
        if (found) {
            p.stakedToken = found;
            p.inferred = true;
        }
    }

    const related = stakingProbes
        .flatMap((p) => [p.stakedToken, p.rewardToken, ...(p.extraRewards ?? []).map((r) => r.token)])
        .filter((a) => !!a);
    const info = await describeTokens(chain, [...erc20s, ...related], 'trusted');

    const holdings = [];
    const warnings = [];

    for (const p of probes) {
        const short = `${p.contract.slice(0, 6)}…${p.contract.slice(-4)}`;

        if (p.isErc20) {
            const token = info[p.contract];
            if (token && p.balance && p.balance > 0n)
                holdings.push(tokenHolding(chain, token, p.balance, true));
            continue;
        }

        const hasStake = p.balance !== undefined && p.balance > 0n;
        const hasReward = p.reward !== undefined && p.reward > 0n && !!p.rewardToken;
        const extraRewards = (p.extraRewards ?? []).filter((r) => info[r.token]);
        if (!hasStake && !hasReward && extraRewards.length === 0)
            continue;

        const staked = p.stakedToken ? info[p.stakedToken] : undefined;
        const reward = hasReward ? info[p.rewardToken] : undefined;

        if (hasStake && !staked) {
            warnings.push(`${chain.name} ${short}: found a staked balance but could not tell which token it is. Add the staked token's contract as well.`);
            continue;
        }

        const parts = [];
        let usd = 0;
        const add = (token, raw, label) => {
            const amount = toNumber(raw, token.decimals);
            const value = token.priceUsd !== null ? amount * token.priceUsd : null;
            parts.push({ symbol: label ? `${token.symbol} ${label}` : token.symbol, amount, usdValue: value });
            usd = value === null || usd === null ? null : usd + value;
        };
        if (hasStake && staked)
            add(staked, p.balance);
        if (reward)
            add(reward, p.reward, 'rewards');
        for (const r of extraRewards)
            add(info[r.token], r.amount, 'rewards');
        if (parts.length === 0)
            continue;

        const main = staked ?? reward ?? info[extraRewards[0].token];
        holdings.push({
            id: `${chain.id}:staked:${p.contract}`,
            chainId: chain.id,
            kind: 'staked',
            contract: p.contract,
            symbol: main.symbol,
            name: `Staked in ${short}`,
            amount: hasStake && staked ? toNumber(p.balance, staked.decimals) : null,
            priceUsd: hasStake && staked ? staked.priceUsd : null,
            usdValue: usd,
            parts: parts.length > 1 || reward ? parts : undefined,
            note: p.inferred ? `Token inferred from what ${short} holds` : undefined,
            manual: true,
        });
    }

    return { holdings, warnings };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const message = (err) => (err instanceof Error ? err.message.split('\n')[0] : String(err));

/** Everything `holder` owns on one chain. Partial failures become warnings, not errors. */
export async function fetchChainHoldings(chain, holder, manualContracts) {
    const client = getEvmClient(chain.id);
    const manual = [...new Set(manualContracts.map(lc))].filter((c) => c !== lc(holder));
    const warnings = [];
    const guard = async (label, work, fallback) => {
        try {
            return await work;
        }
        catch (err) {
            warnings.push(`${chain.name} ${label}: ${message(err)}`);
            return fallback;
        }
    };

    const [nativeRaw, balances, v3, v4, manualResult] = await Promise.all([
        client.getBalance({ address: holder }),
        readErc20Balances(chain, holder),
        chain.uniswap.v3PositionManager ? guard('Uniswap V3', fetchV3Positions(chain.id, holder), []) : [],
        chain.uniswap.v4PositionManager ? guard('Uniswap V4', fetchV4Positions(chain.id, holder), []) : [],
        guard('added contracts', readManualContracts(chain, holder, manual), { holdings: [], warnings: [] }),
    ]);
    warnings.push(...manualResult.warnings);

    // Hand-added contracts are valued by readManualContracts; keep them out of discovery.
    const discovered = Object.keys(balances).filter((t) => !manual.includes(t));
    const [tokenInfo, nativePrice] = await Promise.all([
        guard('token prices', describeTokens(chain, discovered, 'discovered'), {}),
        fetchTokenPrices(chain, [NATIVE_ADDRESS]),
    ]);

    const holdings = [];

    if (nativeRaw > 0n) {
        const amount = toNumber(nativeRaw, 18);
        const price = nativePrice[NATIVE_ADDRESS]?.price ?? null;
        holdings.push({
            id: `${chain.id}:native`,
            chainId: chain.id,
            kind: 'native',
            contract: null,
            symbol: chain.native?.symbol ?? 'ETH',
            name: chain.native?.name ?? 'Ether',
            amount,
            priceUsd: price,
            usdValue: price !== null ? amount * price : null,
            manual: false,
        });
    }

    for (const token of discovered) {
        const info = tokenInfo[token];
        if (info)
            holdings.push(tokenHolding(chain, info, balances[token], false));
    }
    for (const p of v3) {
        const h = positionHolding(chain, p, 'v3');
        if (h)
            holdings.push(h);
    }
    for (const p of v4) {
        const h = positionHolding(chain, p, 'v4');
        if (h)
            holdings.push(h);
    }
    holdings.push(...manualResult.holdings);

    const kept = holdings.filter((h) => h.usdValue === null || h.usdValue >= DUST_USD);
    kept.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1));

    return {
        chainId: chain.id,
        holdings: kept,
        totalUsd: kept.reduce((sum, h) => sum + (h.usdValue ?? 0), 0),
        dustHidden: holdings.length - kept.length,
        unpricedHidden: discovered.filter((t) => !tokenInfo[t]).length,
        warnings,
    };
}

/** One address across every supported chain. A chain that fails outright reports `error` and no holdings. */
export async function fetchWalletPortfolio(rawAddress, contracts) {
    const holder = getAddress(rawAddress);
    const chains = await Promise.all(EVM_CHAINS.map(async (chain) => {
        const manual = contracts.filter((c) => c.chainId === chain.id).map((c) => c.address);
        try {
            return await fetchChainHoldings(chain, holder, manual);
        }
        catch (err) {
            // A network switched off in the owner's Alchemy app is said, not counted as a failed read:
            // otherwise no point of the value history would be saved until it is switched on.
            // The first call to fail may not say why, so ask once more in a way that does
            const why = await alchemyRpc(chain, 'eth_chainId', []).then(() => '', message);
            if (/is not enabled for this app/i.test(why))
                return { chainId: chain.id, holdings: [], totalUsd: 0, dustHidden: 0, unpricedHidden: 0, warnings: [`${chain.name} is not read: it is switched off in your Alchemy app`], notEnabled: true };
            console.error(`EVM portfolio ${chain.name} ${holder}:`, message(err));
            return { chainId: chain.id, holdings: [], totalUsd: 0, dustHidden: 0, unpricedHidden: 0, warnings: [], error: message(err) };
        }
    }));
    return { address: holder, chains, totalUsd: chains.reduce((sum, c) => sum + c.totalUsd, 0) };
}

/** What an address is on each chain: wallet, ERC-20, or some other contract. Used when adding to the watchlist. */
export async function identifyAddress(rawAddress) {
    const address = getAddress(rawAddress);
    return Promise.all(EVM_CHAINS.map(async (chain) => {
        try {
            const code = await getEvmClient(chain.id).getCode({ address });
            if (!code || code === '0x')
                return { chainId: chain.id, isContract: false, isToken: false };
            const meta = (await readBaseMeta(chain, [lc(address)]))[lc(address)];
            return { chainId: chain.id, isContract: true, isToken: !!meta, symbol: meta?.symbol, name: meta?.name };
        }
        catch (err) {
            return { chainId: chain.id, isContract: false, isToken: false, error: message(err) };
        }
    }));
}
