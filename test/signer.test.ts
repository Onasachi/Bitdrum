import { describe, expect, it } from "vitest";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { Transaction, recoverAddress, verifyTypedData } from "ethers";
import { addressesOf, breezMnemonic, deriveWalletKeys, nativeMnemonic, tronAddressFromEvm, tronAddressToHex, wipe } from "../src/signer/keys.js";
import { signEvmTransaction, signEvmTypedData, signTronPermit, tronPermitDigest, TRON_PERMIT_TYPES, type TronPermit } from "../src/signer/sign.js";
import { wdkSigner } from "../src/wallet/evm.js";
import { CIP64_TYPE, parseCip64 } from "../src/wallet/celo-tx.js";

// BIP-39's public test vector. Its addresses are published, so nothing here is a secret.
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SEED = { type: "mnemonic" as const, mnemonic: PHRASE };

describe("the page's signer derives what the server's wallets derive", () => {
  it("makes the published addresses for BIP-39's test phrase", () => {
    const keys = deriveWalletKeys(PHRASE);
    expect(keys.evm.address).toBe("0x9858EfFD232B4033E47d90003D41EC34EcaEda94");
    expect(keys.tron.address).toBe("TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH");
    expect(addressesOf(keys)).toEqual({ evm: keys.evm.address, tron: keys.tron.address });
  });

  it("matches WDK's EVM account and GasFree owner account", async () => {
    const wdk = await wdkSigner(SEED);
    const keys = deriveWalletKeys(PHRASE);
    expect(keys.evm.address).toBe(wdk.address);
    const { default: Manager } = await import("@tetherto/wdk-wallet-tron-gasfree");
    const manager = new Manager(PHRASE, {
      chainId: 728126428,
      provider: "https://api.trongrid.io",
      gasFreeProvider: "https://open.gasfree.io/tron",
      gasFreeApiKey: "unused",
      gasFreeApiSecret: "unused",
      serviceProvider: "TLntW9Z59LYY5KEi9cmwk3PKjQga828ird",
      verifyingContract: "TFFAMQLZybALaLb4uxHA9RBE7pxhUAjF3U",
    } as never);
    const account = (await manager.getAccount(0)) as unknown as { _ownerAccount: { getAddress(): Promise<string> } };
    expect(keys.tron.address).toBe(await account._ownerAccount.getAddress());
    wdk.dispose();
  });

  it("derives Breez's 12 words from the first 16 bytes and native 24 words from all 32", () => {
    const prf = Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 1);
    expect(breezMnemonic(prf)).toBe(entropyToMnemonic(prf.subarray(0, 16), wordlist));
    expect(breezMnemonic(prf).split(" ")).toHaveLength(12);
    expect(nativeMnemonic(prf).split(" ")).toHaveLength(24);
    expect(() => nativeMnemonic(prf.subarray(0, 16))).toThrow();
  });

  it("converts Tron addresses both ways and refuses anything else", () => {
    const evm = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
    const tron = tronAddressFromEvm(evm);
    expect(tronAddressToHex(tron)).toBe(evm.toLowerCase());
    expect(() => tronAddressToHex("TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdX")).toThrow();
    expect(() => tronAddressFromEvm("0x1234")).toThrow();
  });

  it("wipes key bytes", () => {
    const keys = deriveWalletKeys(PHRASE);
    wipe(keys);
    expect(keys.evm.privateKey.every((b) => b === 0)).toBe(true);
    expect(keys.tron.privateKey.every((b) => b === 0)).toBe(true);
  });
});

describe("the page's signer signs byte for byte what WDK signs", () => {
  const base = { chainId: 56, nonce: 7, to: "0x55d398326f99059fF775485246999027B3197955", value: 0n, data: "0xa9059cbb" + "00".repeat(64), gasLimit: 65_000n };

  it("EIP-1559 and legacy transactions", async () => {
    const wdk = await wdkSigner(SEED);
    const key = deriveWalletKeys(PHRASE).evm.privateKey;
    for (const tx of [
      { ...base, type: 2 as const, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 100_000_000n },
      { ...base, type: 0 as const, gasPrice: 50_000_000n },
    ]) {
      const mine = await signEvmTransaction(tx, key);
      expect(mine).toBe(await wdk.signTransaction(tx as never));
      expect(Transaction.from(mine).from).toBe(wdk.address);
    }
    wdk.dispose();
  });

  it("Celo transactions that pay gas in USDT (CIP-64)", async () => {
    const wdk = await wdkSigner(SEED);
    const key = deriveWalletKeys(PHRASE).evm.privateKey;
    const tx = {
      type: CIP64_TYPE,
      chainId: 42220,
      nonce: 3,
      to: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
      value: 0n,
      data: "0xa9059cbb" + "00".repeat(64),
      gasLimit: 120_000n,
      maxFeePerGas: 30_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      feeCurrency: "0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72",
    };
    const mine = await signEvmTransaction(tx as never, key);
    expect(mine).toBe(await wdk.signTransaction(tx as never));
    expect(parseCip64(mine).from).toBe(wdk.address);
    wdk.dispose();
  });

  it("EIP-712 data such as Textile's control proof", async () => {
    const wdk = await wdkSigner(SEED);
    const key = deriveWalletKeys(PHRASE).evm.privateKey;
    const data = {
      domain: { name: "Textile Taker Control", version: "1", chainId: 56 },
      types: { TakerControl: [{ name: "taker", type: "address" }, { name: "chainId", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "issuedAt", type: "uint256" }] },
      message: { taker: wdk.address, chainId: 56, nonce: "0x" + "11".repeat(32), issuedAt: 1_795_000_000_000 },
    };
    const mine = await signEvmTypedData(data, key);
    expect(mine).toBe(await wdk.signTypedData(data));
    expect(verifyTypedData(data.domain, data.types, data.message, mine)).toBe(wdk.address);
    wdk.dispose();
  });

  it("GasFree permits for Tron USDT, as WDK's GasFree account signs them", async () => {
    const keys = deriveWalletKeys(PHRASE);
    const permit: TronPermit = {
      domain: { name: "GasFreeController", version: "V1.0.0", chainId: "728126428", verifyingContract: "TFFAMQLZybALaLb4uxHA9RBE7pxhUAjF3U" },
      message: {
        token: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
        serviceProvider: "TLntW9Z59LYY5KEi9cmwk3PKjQga828ird",
        user: keys.tron.address,
        receiver: "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH",
        value: "2500000",
        maxFee: "1000000",
        deadline: 1_795_000_300,
        version: 1,
        nonce: 4,
      },
    };
    const { utils } = await import("tronweb");
    const theirs = (utils as unknown as { _TypedDataEncoder: { hash(d: unknown, t: unknown, v: unknown): string } })._TypedDataEncoder.hash(permit.domain, TRON_PERMIT_TYPES, permit.message);
    expect(tronPermitDigest(permit)).toBe(theirs);

    const { default: Manager } = await import("@tetherto/wdk-wallet-tron-gasfree");
    const manager = new Manager(PHRASE, {
      chainId: 728126428,
      provider: "https://api.trongrid.io",
      gasFreeProvider: "https://open.gasfree.io/tron",
      gasFreeApiKey: "unused",
      gasFreeApiSecret: "unused",
      serviceProvider: permit.message.serviceProvider,
      verifyingContract: permit.domain.verifyingContract,
    } as never);
    const account = (await manager.getAccount(0)) as unknown as { _signTypedData(d: unknown, v: unknown): string };
    const sig = await signTronPermit(permit, keys.tron.privateKey);
    expect(sig).toBe(account._signTypedData(permit.domain, permit.message));
    // The signature recovers to the Tron key's own 20 bytes.
    expect(recoverAddress(tronPermitDigest(permit), sig).toLowerCase()).toBe(tronAddressToHex(keys.tron.address));
  });
});
