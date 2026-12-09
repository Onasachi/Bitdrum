/**
 * Addresses Bitdrum pins because a partner's API names them: anything else is
 * refused, with nothing sent. Pure, so the passkey page enforces the same pins
 * as the server before it signs.
 */
import { getAddress } from "ethers";

/**
 * Layerswap's deposit address for USDT moves, the same on Celo and BNB Smart
 * Chain (a plain wallet with tens of thousands of token transfers, checked
 * 2026-11-26). A new address is refused until it's checked and added here.
 */
export const LAYERSWAP_DEPOSIT_ADDRESSES: ReadonlySet<string> = new Set([getAddress("0x2fc617e933a52713247ce25730f6695920b3befe")]);

/**
 * Layerswap on Stellar: deposits are a call to its contract's
 * `deposit(from, id, token, receiver, amount)`, which transfers the USDC
 * straight to its receiving account. Both seen on every swap Layerswap created
 * from Stellar, and the call simulated on mainnet, on 2026-12-09. A swap that
 * names another contract or account is refused until it's checked here.
 */
export const LAYERSWAP_STELLAR_DEPOSITORY = "CBWY75BGXII7KOCWWRHKCJ5LXOZZGKIBS6SVYJODYOIMWQ5WPRFR3GGV";
export const LAYERSWAP_STELLAR_RECEIVER = "GA6SALXTD6P26OK2IO6WRH4TKKBIXVMK4XM6BDT274EF4E7W5VIL27GG";

/**
 * GasFree's controller for Tron USDT payments, from GasFree's and WDK's docs:
 * what a Tron permit's domain must name. Regtest maps to Tron's Nile testnet,
 * whose USDT GasFree lists at runtime.
 */
export const TRON_GASFREE_PINS = {
  mainnet: { chainId: 728126428, verifyingContract: "TFFAMQLZybALaLb4uxHA9RBE7pxhUAjF3U", usdt: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t" },
  regtest: { chainId: 3448148188, verifyingContract: "THQGuFzL87ZqhxkgqYEryRAd7gqFqL5rdc", usdt: undefined },
} as const;
