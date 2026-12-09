import { Transaction, Wallet, getAddress } from "ethers";
import { describe, expect, it } from "vitest";
import { BnbGasSponsor, MAX_TOPUP_WEI } from "../src/wallet/gas-sponsor.js";
import { keySigner, type EvmReceipt, type EvmRpc } from "../src/wallet/evm.js";

const KEY = `0x${"11".repeat(32)}`;
const TO = "0x00000000000000000000000000000000000c0ffe";
const GWEI = 1_000_000_000n;

class Bsc implements Partial<EvmRpc> {
  coins = 10n ** 17n;
  raws: string[] = [];
  receipts = new Map<string, EvmReceipt>();
  status = 1;
  async balance() { return this.coins; }
  async nonce() { return 7; }
  async fees() { return { gasPrice: GWEI / 10n }; }
  async sendRaw(raw: string) {
    this.raws.push(raw);
    this.receipts.set(Transaction.from(raw).hash!, { status: this.status, gasUsed: 21_000n, effectiveGasPrice: GWEI / 10n, l1Fee: 0n });
  }
  async receipt(hash: string) { return this.receipts.get(hash) ?? null; }
}

const sponsor = (chain = new Bsc(), dailySends = 3, price: number | null = 900) => ({
  chain,
  s: new BnbGasSponsor(keySigner(KEY), chain as unknown as EvmRpc, async () => (price === null ? {} : { binancecoin: price }), { dailySends, pollMs: 1 }),
});

describe("Bitdrum's BNB account", () => {
  it("sends exactly the BNB asked, as a plain transfer on BNB Smart Chain, and says when it landed", async () => {
    const { chain, s } = sponsor();
    let seen = "";
    const r = await s.send(TO, 100_000_000_000_000n, (h) => (seen = h));
    expect(r.status).toBe("success");
    const tx = Transaction.from(chain.raws[0]!);
    expect([tx.from, tx.to, tx.value, tx.data, tx.chainId, tx.nonce, tx.gasLimit]).toEqual([new Wallet(KEY).address, getAddress(TO), 100_000_000_000_000n, "0x", 56n, 7, 21_000n]);
    expect(seen).toBe(tx.hash);
    expect(r.hash).toBe(tx.hash);
  });

  it("prices BNB from CoinGecko and its own send at 21,000 gas", async () => {
    expect(await sponsor().s.usdPrice()).toBe(900);
    expect(await sponsor(new Bsc(), 3, null).s.usdPrice()).toBeUndefined();
    expect(await sponsor().s.sendCost()).toBe(21_000n * ((GWEI / 10n) * 12n / 10n));
  });

  it("refuses too much at once, more than it holds, its own address, and past its daily number", async () => {
    const { chain, s } = sponsor();
    expect((await s.send(TO, MAX_TOPUP_WEI + 1n, () => {})).status).toBe("failed");
    expect((await s.send(s.address, 1n, () => {})).status).toBe("failed");
    chain.coins = 10n ** 12n;
    expect(await s.send(TO, 10n ** 12n, () => {})).toMatchObject({ status: "failed", error: "Bitdrum's BNB account is too low right now." });
    chain.coins = 10n ** 17n;
    for (let i = 0; i < 3; i++) expect((await s.send(TO, 1n, () => {})).status).toBe("success");
    expect(await s.send(TO, 1n, () => {})).toMatchObject({ status: "failed", error: "Bitdrum has sent as much BNB as it does in a day." });
    expect(chain.raws).toHaveLength(3);
  });

  it("reports a transfer that reverted", async () => {
    const chain = new Bsc();
    chain.status = 0;
    expect((await sponsor(chain).s.send(TO, 1n, () => {})).status).toBe("failed");
  });
});
