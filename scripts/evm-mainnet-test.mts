// Mainnet test of the EVM USDT balance through Bitdrum's real payment flow
// (quote, limits, approval, send, settlement, receipt), on a throwaway test
// wallet kept in .bitdrum/mainnet-evm-test/ (gitignored). Its 24 words are
// in test-mnemonic.txt there: the only key to whatever it holds.
//
//   npx tsx scripts/evm-mainnet-test.mts info                            (moves nothing)
//   npx tsx scripts/evm-mainnet-test.mts quote <chain> <0xAddress> <usd> [native|usdt]   (moves nothing)
//   npx tsx scripts/evm-mainnet-test.mts pay <chain> <0xAddress> <usd> [native|usdt]     (moves real USDT)
//   npx tsx scripts/evm-mainnet-test.mts sweep <chain> <0xAddress>           (sends all its USDT on that chain)
//   npx tsx scripts/evm-mainnet-test.mts status <paymentId>
//
// `pay` and `sweep` approve the payment themselves: run them only after the
// human has approved that exact payment. BITDRUM_EVM_CHAINS narrows the
// chains (default: all). native|usdt picks what pays Celo's network fee.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { ApprovalCodes, type CodeChannel } from "../src/approvals.js";
import { loadConfig, loadEnvFiles } from "../src/config.js";
import { Store } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { EVM_CHAINS } from "../src/wallet/evm-chains.js";
import { EvmUsdt, coingeckoPrices, gasText, jsonRpc, roundUpFee } from "../src/wallet/evm.js";
import { FakeWallet } from "../src/wallet/fake.js";
import { WithEvmUsdt } from "../src/wallet/with-evm.js";

loadEnvFiles();
const config = loadConfig({ ...process.env, BITDRUM_NETWORK: "mainnet", BITDRUM_EVM_CHAINS: process.env.BITDRUM_EVM_CHAINS || "all" });
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".bitdrum", "mainnet-evm-test");
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const mnemonicFile = path.join(dir, "test-mnemonic.txt");
if (!fs.existsSync(mnemonicFile)) fs.writeFileSync(mnemonicFile, `${generateMnemonic(wordlist, 256)}\n`, { mode: 0o600, flag: "wx" });
const mnemonic = fs.readFileSync(mnemonicFile, "utf8").trim();

const [cmd, arg1, arg2, arg3, arg4] = process.argv.slice(2);
if (arg4 !== undefined && arg4 !== "native" && arg4 !== "usdt") throw new Error(`The fee choice must be native or usdt, not ${arg4}.`);
const feeIn = arg4 ? { pay_fee_in: arg4 as "native" | "usdt" } : {};
const evm = await EvmUsdt.connect({ seed: { type: "mnemonic", mnemonic }, chains: config.evmUsdt!.chains, rpc: config.evmUsdt!.rpc, dataDir: dir, log: console.log });
const prices = coingeckoPrices();

/** Live BTC/USD, only to count payments against limits in sats. */
const rate = Number(((await (await fetch("https://mempool.space/api/v1/prices")).json()) as { USD: number }).USD);
const wallet = new WithEvmUsdt(new FakeWallet({ balanceSats: 0, btcUsdRate: rate }), evm, prices);
class Capture implements CodeChannel {
  readonly name = "test";
  last?: string;
  body?: string;
  async send(title: string, body: string) {
    this.last = /(\d{6})/.exec(title)?.[1];
    this.body = body;
  }
}
const channel = new Capture();
const store = new Store(path.join(dir, "test.db"));
const service = new PaymentService({ store, wallet: async () => wallet, approvalMode: "code", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [channel], log: console.log });
service.attachWallet(wallet);
const show = (label: string, v: unknown) => console.log(`${label}: ${JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2)}`);

async function payNow(chain: string, to: string, usd: number) {
  const quote = await service.quote({ destination: to, amount: usd, currency: "usd", pay_from: "evm_usdt", chain, ...feeIn });
  console.log(`\n${quote.summary}\n`);
  const pending = await service.pay(quote.quote_id);
  console.log(`approval prompt sent to the human:\n${channel.body}\n`);
  const sent = await service.confirm(pending.payment_id, channel.last!);
  show("payment", sent);
  // Settles in seconds on most chains: wait for it, polling like payment_status does.
  for (let i = 0; i < 24 && (await service.status(sent.payment_id)).status === "pending"; i++) await new Promise((r) => setTimeout(r, 5_000));
  await service.reconcile(wallet, sent.payment_id);
  const final = await service.status(sent.payment_id);
  show("final", final);
  if (final.status === "sent") console.log(`\n${service.receipt(sent.payment_id).text}`);
}

try {
  switch (cmd) {
    case "info": {
      console.log(`address: ${evm.address}   <- send USDT here on any chain below (plus a little gas coin; optional on Celo, not needed on Stable)`);
      const bals = await evm.balances();
      const usd = await prices([...new Set(evm.chains.map((c) => c.gasPriceId))]);
      // What a plain USDT transfer would be capped at now, from each chain's live fee data. In USDT, Celo's limit includes its fee adapter's gas.
      const rows = [];
      for (const c of evm.chains) {
        const b = bals.find((x) => x.chain === c.id)!;
        let cap = "?";
        try {
          const rpc = jsonRpc(c.rpc);
          const f = await rpc.fees();
          const perGas = !c.legacy && f.baseFee !== undefined ? f.baseFee * 2n + f.tip! : (f.gasPrice * 12n) / 10n;
          const wei = roundUpFee(72_000n * perGas);
          const price = usd[c.gasPriceId];
          cap = `${gasText(wei)} ${c.gas}${price ? ` (≈ $${(Number(gasText(wei)) * price).toPrecision(2)})` : ""}`;
          if (c.feeCurrency) {
            const u = await rpc.fees(c.feeCurrency);
            cap += `, or ${gasText(roundUpFee(192_000n * (u.baseFee! * 2n + u.tip!)))} USDT`;
          }
        } catch (err) {
          cap = `unavailable (${(err as Error).message.slice(0, 50)})`;
        }
        rows.push(`${c.id.padEnd(10)} USDT ${String(b.usdt ?? "?").padEnd(10)} ${b.gasFromUsdt ? `gas from ${c.gas}`.padEnd(22) : `gas ${String(b.gas ?? "?").padEnd(12)} ${c.gas.padEnd(5)}`}  fee cap now ≈ ${cap}`);
      }
      console.log(rows.join("\n"));
      console.log(`test wallet: ${dir}`);
      break;
    }
    case "quote":
      show("quote", await service.quote({ destination: arg2!, amount: Number(arg3), currency: "usd", pay_from: "evm_usdt", chain: arg1!, ...feeIn }));
      break;
    case "pay":
      await payNow(arg1!, arg2!, Number(arg3));
      break;
    case "sweep": {
      const c = evm.chain(arg1!);
      const b = (await evm.balances()).find((x) => x.chain === c.id);
      if (b?.usdt == null) throw new Error(`Couldn't read the USDT balance on ${c.name}.`);
      // Whole cents (the service pays dollar amounts); on Celo and Stable the fee can come out of the same balance.
      const left = Math.floor((b.usdt - (c.gasIsUsdt || c.feeCurrency ? 0.01 : 0)) * 100) / 100;
      if (!(left >= 0.01)) throw new Error(`Nothing to sweep on ${c.name}: ${b.usdt} USDT.`);
      console.log(`sweeping ${left} USDT on ${c.name}`);
      await payNow(c.id, arg2!, left);
      break;
    }
    case "status": {
      await service.reconcile(wallet, arg1);
      const p = await service.status(arg1!);
      show("payment", p);
      if (p.status === "sent") console.log(`\n${service.receipt(arg1!).text}`);
      break;
    }
    default:
      console.log(`commands: info | quote <chain> <0x…> <usd> | pay <chain> <0x…> <usd> | sweep <chain> <0x…> | status <paymentId>\nchains: ${Object.keys(EVM_CHAINS).join(", ")}`);
  }
} finally {
  await wallet.close();
  store.close();
}
process.exit(0);
