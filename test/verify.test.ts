import { describe, expect, it } from "vitest";
import { AbiCoder, Interface, getAddress } from "ethers";
import { PlanLedger, Refused, pinnedTokens, type EvmSignRequest } from "../src/signer/verify.js";
import type { SignPlan } from "../src/signer/plan.js";
import { CIP64_TYPE } from "../src/wallet/celo-tx.js";
import { ORDER, REACTOR } from "../src/wallet/swap-check.js";
import { SWAP_VENUES } from "../src/wallet/swap-pairs.js";
import { UNISWAP, encodePath, swapCall } from "../src/wallet/uniswap-core.js";
import { deriveWalletKeys } from "../src/signer/keys.js";
import { signTronPermit, type TronPermit } from "../src/signer/sign.js";

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const keys = deriveWalletKeys(PHRASE);
const OWN = { evm: keys.evm.address, tron: keys.tron.address };

const BSC = 56;
const CELO = 42220;
const BSC_USDT = getAddress("0x55d398326f99059fF775485246999027B3197955");
const CELO_USDT = getAddress("0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e");
const BSC_CNGN = getAddress(SWAP_VENUES.bsc!.tokens.find((t) => t.symbol === "cNGN")!.address);
const CELO_CNGN = getAddress(SWAP_VENUES.celo!.tokens.find((t) => t.symbol === "cNGN")!.address);
const FEE_ADAPTER = "0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72";
const LAYERSWAP = "0x2fc617e933a52713247ce25730f6695920b3befe";
const PAYEE = getAddress("0x1111111111111111111111111111111111111111");
const OTHER = getAddress("0x2222222222222222222222222222222222222222");
const ERC20 = new Interface(["function transfer(address,uint256)", "function approve(address,uint256)"]);
const NOW = 1_795_000_000_000;
const usdt = (n: number) => BigInt(n) * 10n ** 18n;

function plan(over: Partial<SignPlan> = {}): SignPlan {
  return {
    id: "pay_1",
    expiresAt: NOW + 600_000,
    spends: [{ chainId: BSC, token: BSC_USDT, to: { address: PAYEE }, maxUnits: usdt(2).toString() }],
    swaps: [],
    gas: [{ chainId: BSC, asset: "native", maxUnits: (10n ** 15n).toString() }],
    tron: [],
    proofs: false,
    ...over,
  };
}
const ledger = (p: SignPlan = plan()) => new PlanLedger(p, OWN, "mainnet", () => NOW);
const tx = (to: string, data: string, over: Record<string, unknown> = {}) =>
  ({ type: 2, chainId: BSC, nonce: 1, to, value: 0n, data, gasLimit: 65_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 100_000_000n, ...over }) as EvmSignRequest["tx"];
const pay = (to: string, amount: bigint, over: Record<string, unknown> = {}): EvmSignRequest => ({ opId: "send", use: 0, tx: tx(BSC_USDT, ERC20.encodeFunctionData("transfer", [to, amount]), over) });

describe("the page signs a token payment only as approved", () => {
  it("signs the approved payment, and a retry of the same step doesn't count twice", () => {
    const l = ledger();
    l.checkEvmTx(pay(PAYEE, usdt(2)));
    l.checkEvmTx(pay(PAYEE, usdt(2)));
    expect(l.reserved("spend:0")).toBe(usdt(2));
    expect(() => l.checkEvmTx({ ...pay(PAYEE, 1n), opId: "another" })).toThrow(/more than you approved/);
  });

  it.each([
    ["another recipient", pay(OTHER, usdt(2)), /someone you didn't approve/],
    ["a larger amount", pay(PAYEE, usdt(3)), /more than you approved/],
    ["a network Bitdrum doesn't use", pay(PAYEE, usdt(2), { chainId: 999_999 }), /network Bitdrum doesn't use/],
    ["a network the payment wasn't approved on", pay(PAYEE, usdt(2), { chainId: 1 }), /contract Bitdrum doesn't know/],
    ["the chain's own coin", pay(PAYEE, usdt(2), { value: 1n }), /network's own coin/],
    ["an unknown contract", { opId: "x", use: 0, tx: tx(OTHER, ERC20.encodeFunctionData("transfer", [PAYEE, 1n])) }, /contract Bitdrum doesn't know/],
    ["too much gas", pay(PAYEE, usdt(2), { gasLimit: 10_000_000n }), /network fees/],
    ["an unnamed payment to someone else", { ...pay(OTHER, usdt(2)), use: undefined }, /someone you didn't approve/],
    ["extra bytes after a transfer", { opId: "x", use: 0, tx: tx(BSC_USDT, ERC20.encodeFunctionData("transfer", [PAYEE, 1n]) + "00") }, /isn't a plain one/],
  ] as Array<[string, EvmSignRequest, RegExp]>)("refuses %s", (_what, req, why) => {
    const l = ledger();
    expect(() => l.checkEvmTx(req)).toThrow(Refused);
    expect(() => l.checkEvmTx(req)).toThrow(why);
    expect(l.reserved("spend:0")).toBe(0n);
  });

  it("matches a payment that doesn't name itself to the approved one", () => {
    const l = ledger();
    l.checkEvmTx({ ...pay(PAYEE, usdt(2)), use: undefined });
    expect(l.reserved("spend:0")).toBe(usdt(2));
  });

  it("refuses anything once the approval has expired", () => {
    const l = new PlanLedger(plan(), OWN, "mainnet", () => NOW + 700_000);
    expect(() => l.checkEvmTx(pay(PAYEE, 1n))).toThrow(/expired/);
  });

  it("knows each chain's USDT and swap tokens", () => {
    expect(pinnedTokens(BSC).has(BSC_USDT)).toBe(true);
    expect(pinnedTokens(BSC).has(BSC_CNGN)).toBe(true);
    expect(pinnedTokens(BSC).has(OTHER)).toBe(false);
  });
});

describe("partner deposits", () => {
  const tag = "ab".repeat(32);
  const move = (to: string, amount: bigint, tagged = true): EvmSignRequest => ({
    opId: "move",
    use: 0,
    tx: tx(CELO_USDT, ERC20.encodeFunctionData("transfer", [to, amount]) + (tagged ? tag : ""), { chainId: CELO }),
  });
  const movePlan = () =>
    plan({ spends: [{ chainId: CELO, token: CELO_USDT, to: { partner: "layerswap" }, maxUnits: "5000000" }], gas: [{ chainId: CELO, asset: "native", maxUnits: (10n ** 16n).toString() }] });

  it("signs Layerswap's tagged deposit to its pinned address only", () => {
    ledger(movePlan()).checkEvmTx(move(LAYERSWAP, 5_000_000n));
    expect(() => ledger(movePlan()).checkEvmTx(move(OTHER, 5_000_000n))).toThrow(/someone you didn't approve/);
    expect(() => ledger(movePlan()).checkEvmTx(move(LAYERSWAP, 5_000_000n, false))).toThrow(/someone you didn't approve/);
  });

  it("pays Busha's deposit address the server names, within the cap", () => {
    const p = plan({ spends: [{ chainId: BSC, token: BSC_CNGN, to: { partner: "busha" }, maxUnits: "2865930000" }] });
    const send = (amount: bigint): EvmSignRequest => ({ opId: "payout", use: 0, tx: tx(BSC_CNGN, ERC20.encodeFunctionData("transfer", [OTHER, amount])) });
    ledger(p).checkEvmTx(send(2_865_930_000n));
    expect(() => ledger(p).checkEvmTx(send(2_865_930_001n))).toThrow(/more than you approved/);
  });

  it("takes Celo's fee in USDT only through the pinned adapter, within the USDT fee budget", () => {
    const p = plan({ spends: [{ chainId: CELO, token: CELO_USDT, to: { address: PAYEE }, maxUnits: "1000000" }], gas: [{ chainId: CELO, asset: "usdt", maxUnits: (10n ** 16n).toString() }] });
    const cip64 = (feeCurrency: string): EvmSignRequest => ({
      opId: "send",
      use: 0,
      tx: { type: CIP64_TYPE, chainId: CELO, nonce: 0, to: CELO_USDT, value: 0n, data: ERC20.encodeFunctionData("transfer", [PAYEE, 1_000_000n]), gasLimit: 200_000n, maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 1n, feeCurrency } as never,
    });
    ledger(p).checkEvmTx(cip64(FEE_ADAPTER));
    expect(() => ledger(p).checkEvmTx(cip64(OTHER))).toThrow(/fee in a token Bitdrum doesn't know/);
  });
});

describe("swaps", () => {
  const venue = SWAP_VENUES.bsc!;
  const swapPlan = (venueName: "textile" | "uniswap" = "textile", chainId = BSC, sell = BSC_USDT, buy = BSC_CNGN) =>
    plan({
      spends: [],
      swaps: [{ chainId, venue: venueName, sell, buy, maxSell: usdt(2).toString(), minBuy: "2800000000" }],
      gas: [{ chainId, asset: "native", maxUnits: (10n ** 16n).toString() }],
    });

  it("approves exactly the swap's amount to the pinned reactor, never more", () => {
    const approve = (spender: string, amount: bigint): EvmSignRequest => ({ opId: "approve", tx: tx(BSC_USDT, ERC20.encodeFunctionData("approve", [spender, amount])) });
    ledger(swapPlan()).checkEvmTx(approve(venue.reactor, usdt(2)));
    ledger(swapPlan()).checkEvmTx(approve(venue.reactor, usdt(1)));
    expect(() => ledger(swapPlan()).checkEvmTx(approve(venue.reactor, 2n ** 256n - 1n))).toThrow(/more than the swap you approved/);
    expect(() => ledger(swapPlan()).checkEvmTx(approve(OTHER, usdt(2)))).toThrow(/spender you didn't approve/);
  });

  it("checks a Textile batch with the server's own swap check", () => {
    const coder = AbiCoder.defaultAbiCoder();
    const maker = getAddress("0x3333333333333333333333333333333333333333");
    const order = coder.encode(
      [ORDER],
      [[[venue.reactor, maker, 7n, BigInt(Math.floor(NOW / 1000) + 600), venue.validator, coder.encode(["address[]", "uint256"], [[OWN.evm], 0n])], [BSC_CNGN, 2_875_938_937n, 2_875_938_937n], [[BSC_USDT, usdt(2) - 400_000_000_000_000n, maker]]]],
    );
    const data = REACTOR.encodeFunctionData("executeBatch", [[[order, "0x" + "11".repeat(65)]]]);
    const swap = (over: Partial<EvmSignRequest> = {}): EvmSignRequest => ({ opId: "swap", tx: tx(venue.reactor, data, { gasLimit: 600_000n }), firm: { buyAmount: "2875938937", takerPays: usdt(2).toString() }, feeBps: 2, ...over });
    ledger(swapPlan()).checkEvmTx(swap());
    // Without the server's quote figures, the page reads the batch itself.
    ledger(swapPlan()).checkEvmTx(swap({ firm: undefined, feeBps: undefined }));
    const greedy = plan({ ...swapPlan(), swaps: [{ ...swapPlan().swaps[0]!, minBuy: "3000000000" }] });
    expect(() => ledger(greedy).checkEvmTx(swap())).toThrow(/less than the minimum/);
  });

  it("checks a Uniswap swap pays this wallet at least the minimum", () => {
    const d = UNISWAP.celo!;
    const p = swapPlan("uniswap", CELO, CELO_USDT, CELO_CNGN);
    const path = encodePath([CELO_USDT, CELO_CNGN], [500]);
    const call = (recipient: string, minOut: bigint): EvmSignRequest => {
      const c = swapCall(d, path, recipient, usdt(2), minOut, Math.floor(NOW / 1000) + 600);
      return { opId: "swap", tx: tx(c.to, c.data, { chainId: CELO, gasLimit: 1_000_000n }) };
    };
    ledger(p).checkEvmTx(call(OWN.evm, 2_800_000_000n));
    expect(() => ledger(p).checkEvmTx(call(OTHER, 2_800_000_000n))).toThrow(/pays someone else/);
    expect(() => ledger(p).checkEvmTx(call(OWN.evm, 1n))).toThrow(/minimum/);
  });

  it("checks a BNB purchase pays the coin itself to this wallet, through one unwrap", () => {
    const d = UNISWAP.bsc!;
    const wbnb = d.wrappedNative!;
    const p = plan({
      spends: [],
      swaps: [{ chainId: BSC, venue: "uniswap", sell: BSC_USDT, buy: wbnb, maxSell: usdt(6).toString(), minBuy: (10n ** 16n).toString() }],
      gas: [{ chainId: BSC, asset: "native", maxUnits: (10n ** 16n).toString() }],
    });
    const path = encodePath([BSC_USDT, wbnb], [500]);
    const sign = (data: string): EvmSignRequest => ({ opId: "swap", tx: tx(d.router, data, { gasLimit: 400_000n }) });
    ledger(p).checkEvmTx(sign(swapCall(d, path, OWN.evm, usdt(6), 10n ** 16n, Math.floor(NOW / 1000) + 600).data));
    expect(() => ledger(p).checkEvmTx(sign(swapCall(d, path, OTHER, usdt(6), 10n ** 16n, Math.floor(NOW / 1000) + 600).data))).toThrow(/pays someone else/);
    // WBNB paid straight to the wallet, as a Celo swap would be: the page refuses it.
    const ROUTER02 = new Interface(["function exactInput((bytes,address,uint256,uint256)) payable returns (uint256)", "function multicall(uint256,bytes[]) payable returns (bytes[])"]);
    const straight = ROUTER02.encodeFunctionData("multicall", [Math.floor(NOW / 1000) + 600, [ROUTER02.encodeFunctionData("exactInput", [[path, OWN.evm, usdt(6), 10n ** 16n]])]]);
    expect(() => ledger(p).checkEvmTx(sign(straight))).toThrow(/plain swap and unwrap/);
  });

  it("refuses a swap nobody approved", () => {
    const c = swapCall(UNISWAP.celo!, encodePath([CELO_USDT, CELO_CNGN], [500]), OWN.evm, usdt(2), 1n, Math.floor(NOW / 1000) + 600);
    expect(() => ledger().checkEvmTx({ opId: "swap", tx: tx(c.to, c.data, { chainId: CELO }) })).toThrow(/didn't approve a swap/);
  });
});

describe("Textile's control proof", () => {
  const proof = (over: Record<string, unknown> = {}, domain: Record<string, unknown> = {}) => ({
    domain: { name: "Textile Taker Control", version: "1", chainId: BSC, ...domain },
    types: { TakerControl: [{ name: "taker", type: "address" }, { name: "chainId", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "issuedAt", type: "uint256" }] },
    message: { taker: OWN.evm, chainId: BSC, nonce: "0x" + "11".repeat(32), issuedAt: NOW, ...over },
  });
  it("signs a fresh proof for this wallet when the plan allows proofs", () => {
    ledger(plan({ proofs: true })).checkTypedData(proof());
    expect(() => ledger().checkTypedData(proof())).toThrow(/doesn't cover proofs/);
    expect(() => ledger(plan({ proofs: true })).checkTypedData(proof({ taker: OTHER }))).toThrow(/another wallet/);
    expect(() => ledger(plan({ proofs: true })).checkTypedData(proof({ issuedAt: NOW - 3_600_000 }))).toThrow(/fresh/);
    expect(() => ledger(plan({ proofs: true })).checkTypedData(proof({}, { name: "Permit2" }))).toThrow(/isn't Textile's/);
  });
});

describe("Tron USDT permits", () => {
  const RECEIVER = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
  const tronPlan = () => plan({ spends: [], gas: [], tron: [{ to: RECEIVER, maxUnits: "2500000", maxFeeUnits: "1000000" }] });
  const permit = (over: Partial<TronPermit["message"]> = {}, domain: Partial<TronPermit["domain"]> = {}): TronPermit => ({
    domain: { name: "GasFreeController", version: "V1.0.0", chainId: "728126428", verifyingContract: "TFFAMQLZybALaLb4uxHA9RBE7pxhUAjF3U", ...domain },
    message: { token: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", serviceProvider: "TLntW9Z59LYY5KEi9cmwk3PKjQga828ird", user: OWN.tron, receiver: RECEIVER, value: "2500000", maxFee: "1000000", deadline: Math.floor(NOW / 1000) + 300, version: 1, nonce: 4, ...over },
  });
  it("signs the approved payment, then signs nothing more", async () => {
    const l = ledger(tronPlan());
    l.checkTronPermit({ opId: "t", permit: permit(), use: 0 });
    expect(await signTronPermit(permit(), keys.tron.privateKey)).toMatch(/^0x[0-9a-f]{130}$/);
    expect(() => l.checkTronPermit({ opId: "t2", permit: permit({ value: "1" }), use: 0 })).toThrow(/more than you approved/);
  });
  it.each([
    ["another receiver", permit({ receiver: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t" }), /someone you didn't approve/],
    ["a higher fee", permit({ maxFee: "1000001" }), /fee is above/],
    ["another token", permit({ token: "TFFAMQLZybALaLb4uxHA9RBE7pxhUAjF3U" }), /other than USDT/],
    ["another controller", permit({}, { verifyingContract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t" }), /isn't GasFree's/],
    ["another wallet", permit({ user: RECEIVER === OWN.tron ? "TFFAMQLZybALaLb4uxHA9RBE7pxhUAjF3U" : RECEIVER }), /another wallet/],
    ["a long deadline", permit({ deadline: Math.floor(NOW / 1000) + 86_400 }), /too long/],
  ] as Array<[string, TronPermit, RegExp]>)("refuses %s", (_w, p, why) => {
    expect(() => ledger(tronPlan()).checkTronPermit({ opId: "t", permit: p, use: 0 })).toThrow(why);
  });
});
