/** Provider boundary regressions; synthetic SDK responses only. */
import { describe, expect, it, vi } from "vitest";
import { BreezWallet } from "../src/wallet/breez.js";

describe("security: payment adapter exchange rates", () => {
  it.each([0, -100_000, NaN, Infinity, -Infinity])("rejects and does not cache invalid USD rate %s", async (value) => {
    const listFiatRates = vi.fn()
      .mockResolvedValueOnce({ rates: [{ coin: "USD", value }] })
      .mockResolvedValueOnce({ rates: [{ coin: "USD", value: 100_000 }] });
    const wallet = Reflect.construct(BreezWallet, [{ listFiatRates }, "mainnet"]) as BreezWallet;
    await expect(wallet.btcUsdRate()).rejects.toThrow(/invalid USD rate/);
    expect(await wallet.btcUsdRate()).toBe(100_000);
    expect(await wallet.btcUsdRate()).toBe(100_000);
    expect(listFiatRates).toHaveBeenCalledTimes(2);
  });
});
