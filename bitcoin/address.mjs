/** Bitcoin addresses the app deals with. Paying needs native segwit (bc1q, P2WPKH); any mainnet address can be watched. */
import * as btc from "bitcoinjs-lib";

export const BTC_CHAIN_ID = 8333000;            // the app's own number for Bitcoin, beside its EVM chain ids
export const P2WPKH = /^bc1q[02-9ac-hj-np-z]{38}$/;
const ANY = /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/;
/** Shape and checksum: a mistyped address is refused, not watched or paid. */
const checks = a => { try { btc.address.toOutputScript(a, btc.networks.bitcoin); return true; } catch { return false; } };
export const isSegwitAddress = a => P2WPKH.test(String(a ?? "")) && checks(a);
export const isBitcoinAddress = a => ANY.test(String(a ?? "")) && checks(a);
