import { describe, expect, it } from "vitest";
import { AbiCoder, Interface, getAddress } from "ethers";
import { bridgeSignPlan, nairaSignPlan, routeSignPlan, swapSignPlan, tokenOn } from "../src/signer/plans.js";
import { PlanLedger, type EvmSignRequest } from "../src/signer/verify.js";
import type { SignPlan } from "../src/signer/plan.js";
import { deriveWalletKeys } from "../src/signer/keys.js";
import { ORDER, REACTOR } from "../src/wallet/swap-check.js";
import { SWAP_VENUES } from "../src/wallet/swap-pairs.js";

const keys = deriveWalletKeys("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
const OWN = { evm: keys.evm.address, tron: keys.tron.address };
const NOW = 1_795_000_000_000;
const ERC20 = new Interface(["function transfer(address,uint256)", "function approve(address,uint256)"]);
const BSC_USDT = getAddress("0x55d398326f99059fF775485246999027B3197955");
const CELO_USDT = getAddress("0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e");
const BSC_CNGN = getAddress(tokenOn("bsc", "cNGN"));
const BUSHA = getAddress("0xe8d8000000000000000000000000000000003f9c");
const FEE_ADDRESS = getAddress("0xaf3b000000000000000000000000000000009a35");
const LAYERSWAP = "0x2fc617e933a52713247ce25730f6695920b3befe";
const ledger = (p: SignPlan) => new PlanLedger(p, OWN, "mainnet", () => NOW);
const tx = (chainId: number, to: string, data: string, nonce = 0): EvmSignRequest["tx"] =>
  ({ type: 2, chainId, nonce, to, value: 0n, data, gasLimit: 100_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n }) as EvmSignRequest["tx"];
const send = (chainId: number, token: string, to: string, units: bigint, nonce = 0, tag = ""): EvmSignRequest => ({ opId: `${chainId}:${nonce}`, tx: tx(chainId, token, ERC20.encodeFunctionData("transfer", [to, units]) + tag, nonce) });

/** A Textile batch that sells `paid` BSC USDT for `got` cNGN, reserved for this wallet. */
function batch(paid: bigint, got: bigint): string {
  const venue = SWAP_VENUES.bsc!;
  const coder = AbiCoder.defaultAbiCoder();
  const maker = getAddress("0x3333333333333333333333333333333333333333");
  const order = coder.encode([ORDER], [[[venue.reactor, maker, 1n, BigInt(Math.floor(NOW / 1000) + 600), venue.validator, coder.encode(["address[]", "uint256"], [[OWN.evm], 0n])], [BSC_CNGN, got, got], [[BSC_USDT, paid, maker]]]]);
  return REACTOR.encodeFunctionData("executeBatch", [[[order, "0x" + "11".repeat(65)]]]);
}

describe("plans built from what the human approved", () => {
  it("a swap names the pinned tokens by address, with its caps and gas", () => {
    const p = swapSignPlan("swap_1", { chain: "bsc", sell: "USDT", buy: "cNGN", sellUnits: 2n * 10n ** 18n, minBuyUnits: 2_800_000_000n, maxFee: 10n ** 15n, feeIn: "native" }, NOW);
    expect(p.swaps).toEqual([{ chainId: 56, venue: "textile", sell: BSC_USDT, buy: BSC_CNGN, maxSell: (2n * 10n ** 18n).toString(), minBuy: "2800000000" }]);
    expect(p.gas).toEqual([{ chainId: 56, asset: "native", maxUnits: (10n ** 15n).toString() }]);
    expect(p.expiresAt).toBe(NOW + 15 * 60_000);
    expect(() => swapSignPlan("x", { chain: "bsc", sell: "USDT", buy: "DOGE", sellUnits: 1n, minBuyUnits: 1n, maxFee: 1n, feeIn: "native" })).toThrow(/doesn't know DOGE/);
  });

  it("a move lets the page sign only Layerswap's tagged deposit, paying gas in USDT on Celo", () => {
    const p = bridgeSignPlan("br_1", { from: "celo", to: "bsc", sendUnits: 5_000_000n, minReceiveUnits: 4_900_000n, refuel: false, maxFee: 10n ** 16n, feeIn: "usdt" }, NOW);
    expect(p.spends).toEqual([{ chainId: 42220, token: CELO_USDT, to: { partner: "layerswap" }, maxUnits: "5000000" }]);
    expect(p.gas).toEqual([{ chainId: 42220, asset: "usdt", maxUnits: (10n ** 16n).toString() }]);
  });

  it("a Busha payout lets the page pay Busha and Bitdrum's fee in cNGN, and sign Textile's proofs", () => {
    const p = nairaSignPlan("np_1", { sendUnits: 2_865_930_000n, minKobo: 1n, maxFee: 10n ** 14n, feeUnits: 10_000_000n }, "busha", "bsc", NOW);
    expect(p.proofs).toBe(true);
    expect(p.gas).toEqual([{ chainId: 56, asset: "native", maxUnits: (2n * 10n ** 14n).toString() }]);
    const l = ledger(p);
    l.checkEvmTx(send(56, BSC_CNGN, BUSHA, 2_865_930_000n, 0));
    l.checkEvmTx(send(56, BSC_CNGN, FEE_ADDRESS, 10_000_000n, 1));
    expect(() => l.checkEvmTx(send(56, BSC_CNGN, BUSHA, 1n, 2))).toThrow(/more than you approved/);
  });

  it("a Paycrest payout lets the page fund only the order, fees included", () => {
    const p = nairaSignPlan("np_2", { sendUnits: 1_000_000_000_000_000_000n, totalUnits: 1_010_000_000_000_000_000n, minKobo: 1n, maxFee: 10n ** 14n, feeUnits: 0n, chain: "bsc", feeIn: "native" }, "paycrest", "bsc", NOW);
    expect(p.spends).toEqual([{ chainId: 56, token: BSC_USDT, to: { partner: "paycrest" }, maxUnits: "1010000000000000000" }]);
  });

  it("the one-approval route covers the move, a swap of what arrived, the payout and the fee", () => {
    const p = routeSignPlan(
      "np_3",
      {
        move: { sendUnits: 10_000_000n, maxFee: 10n ** 16n, feeIn: "usdt" },
        swap: { sellUnits: 9_402_283n * 10n ** 12n, buyUnits: 13_517_000_000n, minBuyUnits: 13_461_000_000n, maxFee: 10n ** 15n },
        payoutMaxFee: 10n ** 14n,
        feeMaxUnits: 500_000_000n,
      },
      NOW,
    );
    expect(p.gas).toEqual([
      { chainId: 42220, asset: "usdt", maxUnits: (10n ** 16n).toString() },
      { chainId: 56, asset: "native", maxUnits: (10n ** 15n + 2n * 10n ** 14n).toString() },
    ]);
    const l = ledger(p);
    // The Celo deposit pays its gas in USDT through the pinned adapter, as approved.
    l.checkEvmTx({
      opId: "42220:0",
      tx: { type: 0x7b, chainId: 42220, nonce: 0, to: CELO_USDT, value: 0n, data: ERC20.encodeFunctionData("transfer", [LAYERSWAP, 10_000_000n]) + "ab".repeat(32), gasLimit: 250_000n, maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 1n, feeCurrency: "0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72" } as never,
    });
    expect(() => new PlanLedger(p, OWN, "mainnet", () => NOW).checkEvmTx(send(42220, CELO_USDT, LAYERSWAP, 10_000_000n, 0, "ab".repeat(32)))).toThrow(/network fee you didn't approve/);
    // The move delivered a little less: the swap sells that, with the floor scaled to it.
    const arrived = 9_300_000n * 10n ** 12n;
    const venue = SWAP_VENUES.bsc!;
    l.checkEvmTx({ opId: "56:0", tx: tx(56, BSC_USDT, ERC20.encodeFunctionData("approve", [venue.reactor, arrived])) });
    l.checkEvmTx({ opId: "56:1", tx: tx(56, venue.reactor, batch(arrived, 13_370_000_000n), 1) });
    expect(() => new PlanLedger(p, OWN, "mainnet", () => NOW).checkEvmTx({ opId: "56:1", tx: tx(56, venue.reactor, batch(arrived, 13_000_000_000n), 1) })).toThrow(/less than the minimum/);
    l.checkEvmTx(send(56, BSC_CNGN, BUSHA, 13_360_000_000n, 2));
    l.checkEvmTx(send(56, BSC_CNGN, FEE_ADDRESS, 10_000_000n, 3));
  });
});
