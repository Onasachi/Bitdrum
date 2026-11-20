import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { WdkWallet, lightningStatus, transferIdFor, transferStatus, wdkSeed } from "../src/wallet/wdk.js";

describe("WDK backend", () => {
  it("refuses mainnet before loading the SDK", async () => {
    await expect(WdkWallet.connect({ network: "mainnet", seed: { type: "mnemonic", mnemonic: "x" } })).rejects.toThrow(/regtest only/);
  });

  it("keeps WDK wallets in their own data directory", () => {
    expect(loadConfig({ BITDRUM_WALLET: "wdk", BITDRUM_HOME: "/h" }).dataDir).toBe("/h/regtest-wdk");
    expect(loadConfig({ BITDRUM_HOME: "/h" }).dataDir).toBe("/h/regtest");
  });

  it("passes passkey entropy through as raw seed bytes", () => {
    const entropy = Object.assign(Array.from({ length: 32 }, (_, i) => i), { type: "entropy" as const });
    expect(wdkSeed(entropy)).toEqual(Uint8Array.from(entropy));
    expect(wdkSeed({ type: "mnemonic", mnemonic: "a b c" })).toBe("a b c");
    expect(() => wdkSeed({ type: "mnemonic", mnemonic: "a", passphrase: "p" })).toThrow(/passphrase/);
    expect(() => wdkSeed(Object.assign([1, 2, 3], { type: "entropy" as const }))).toThrow(/16-64 bytes/);
  });

  it("derives one stable UUID transfer id per payment", () => {
    const id = transferIdFor("pay_123");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(transferIdFor("pay_123")).toBe(id);
    expect(transferIdFor("pay_124")).not.toBe(id);
  });

  it("only reports failure when money certainly didn't move", () => {
    expect(lightningStatus("TRANSFER_COMPLETED")).toBe("completed");
    expect(lightningStatus("LIGHTNING_PAYMENT_FAILED")).toBe("failed");
    expect(lightningStatus("PREIMAGE_PROVIDING_FAILED")).toBe("pending");
    expect(lightningStatus("SOMETHING_NEW")).toBe("pending");
    expect(transferStatus(5)).toBe("completed");
    expect(transferStatus(7)).toBe("failed");
    expect(transferStatus(0)).toBe("pending");
  });
});
