// Ported from toknwrks lib/evm/smart-wallets.ts (types removed, logic unchanged) on 2026-11-27.
// The same reader backs toknwrks' /defi/multiwallet/portfolio page: keep the two in step.
// Server-only: links between EOAs and smart contract wallets.
//
//   EOA  -> the Alchemy Modular Account v2 it controls (address predicted by the
//           factory, then checked for deployed code on each chain)
//   SCW  -> who controls it, read from the wallet itself (Modular Account v2
//           fallback signer, owner(), or Safe getOwners())
import { getAddress, isAddress, parseAbi } from 'viem';
import { ALCHEMY_MAV2_FACTORY, EVM_CHAINS as ALL_CHAINS } from './chains.mjs';

// The chains our smart wallets are made on
const EVM_CHAINS = ALL_CHAINS.filter((c) => [1, 8453, 4663].includes(c.id));
import { getEvmClient } from './client.mjs';

const FACTORY_ABI = parseAbi(['function getAddressSemiModular(address owner, uint256 salt) view returns (address)']);
const OWNER_ABI = parseAbi([
    'function getFallbackSignerData() view returns (address fallbackSigner, bool isDisabled)',
    'function owner() view returns (address)',
    'function getOwners() view returns (address[])',
]);

const ZERO = '0x0000000000000000000000000000000000000000';
const hasCode = (code) => !!code && code !== '0x';
/** EIP-7702: an EOA's code is 0xef0100 + the delegate address. */
const is7702 = (code) => !!code && code.toLowerCase().startsWith('0xef0100');

export async function fetchSmartWalletLinks(rawAddress) {
    const address = getAddress(rawAddress);

    const codes = await Promise.all(EVM_CHAINS.map((chain) => getEvmClient(chain.id).getCode({ address }).catch(() => undefined)));
    const delegatedOn = EVM_CHAINS.filter((_, i) => is7702(codes[i])).map((c) => c.id);
    const contractChains = EVM_CHAINS.filter((_, i) => hasCode(codes[i]) && !is7702(codes[i]));

    if (contractChains.length > 0) {
        const owners = new Set();
        await Promise.all(contractChains.map(async (chain) => {
            const [fallback, owner, safeOwners] = await getEvmClient(chain.id).multicall({
                contracts: [
                    { address, abi: OWNER_ABI, functionName: 'getFallbackSignerData' },
                    { address, abi: OWNER_ABI, functionName: 'owner' },
                    { address, abi: OWNER_ABI, functionName: 'getOwners' },
                ],
            });
            const found = [];
            if (fallback.status === 'success' && !fallback.result[1])
                found.push(fallback.result[0]);
            if (owner.status === 'success')
                found.push(owner.result);
            if (safeOwners.status === 'success')
                found.push(...safeOwners.result);
            for (const o of found) {
                if (typeof o === 'string' && isAddress(o) && o.toLowerCase() !== ZERO)
                    owners.add(getAddress(o));
            }
        }));
        return { address, isContract: true, delegatedOn, owners: [...owners], smartWallets: [] };
    }

    // EOA: where would the factory put its Modular Account, and is it deployed there?
    const deployed = new Map();
    await Promise.all(EVM_CHAINS.map(async (chain) => {
        try {
            const client = getEvmClient(chain.id);
            const predicted = await client.readContract({
                address: ALCHEMY_MAV2_FACTORY,
                abi: FACTORY_ABI,
                functionName: 'getAddressSemiModular',
                args: [address, 0n],
            });
            if (hasCode(await client.getCode({ address: predicted }))) {
                deployed.set(predicted, [...(deployed.get(predicted) ?? []), chain.id]);
            }
        }
        catch {
            // factory missing or RPC error on this chain: nothing found there
        }
    }));
    return {
        address,
        isContract: false,
        delegatedOn,
        owners: [],
        smartWallets: [...deployed].map(([scw, chainIds]) => ({ address: scw, kind: 'Alchemy Modular Account v2', chainIds })),
    };
}
