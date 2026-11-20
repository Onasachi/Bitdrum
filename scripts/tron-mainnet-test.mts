// Mainnet test of the Tron USDT balance through Bitdrum's real payment flow
// (quote, limits, approval, send, settlement, receipt), on a throwaway test
// wallet kept in .bitdrum/mainnet-tron-test/ (gitignored). Its 24 words are
// in test-mnemonic.txt there: the only key to whatever USDT it holds.
//
//   npx tsx scripts/tron-mainnet-test.mts info
//   npx tsx scripts/tron-mainnet-test.mts quote <tronAddress> <usd>     (moves nothing)
//   npx tsx scripts/tron-mainnet-test.mts pay <tronAddress> <usd>       (moves real USDT)
//   npx tsx scripts/tron-mainnet-test.mts sweep <tronAddress>           (sends everything left, less the fee)
//   npx tsx scripts/tron-mainnet-test.mts status <paymentId>
//
// `pay` and `sweep` approve the payment themselves: run them only after the
// human has approved that exact payment.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { ApprovalCodes, type CodeChannel } from "../src/approvals.js";
import { loadConfig, loadEnvFiles } from "../src/config.js";
import { Store } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { FakeWallet } from "../src/wallet/fake.js";
import { TRON_NETWORKS, TronUsdt, gasFreeRequester } from "../src/wallet/tron.js";
import { WithTronUsdt } from "../src/wallet/with-tron.js";

loadEnvFiles();
const config = loadConfig({ ...process.env, BITDRUM_NETWORK: "mainnet" });
if (!config.tronUsdt) throw new Error("Set GASFREE_API_KEY and GASFREE_API_SECRET in src/.env");
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".bitdrum", "mainnet-tron-test");
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const mnemonicFile = path.join(dir, "test-mnemonic.txt");
if (!fs.existsSync(mnemonicFile)) fs.writeFileSync(mnemonicFile, `${generateMnemonic(wordlist, 256)}\n`, { mode: 0o600, flag: "wx" });
const mnemonic = fs.readFileSync(mnemonicFile, "utf8").trim();

const [cmd, arg1, arg2] = process.argv.slice(2);
const request = gasFreeRequester(TRON_NETWORKS.mainnet, config.tronUsdt);
const tron = await TronUsdt.connect({ network: "mainnet", mnemonic, credentials: config.tronUsdt, indexerKey: config.tronUsdt.indexerKey, dataDir: dir, log: console.log });

/** Live BTC/USD, only to count the payment against limits in sats. */
const rate = Number(((await (await fetch("https://mempool.space/api/v1/prices")).json()) as { USD: number }).USD);
const base = new FakeWallet({ balanceSats: 0, btcUsdRate: rate });
const wallet = new WithTronUsdt(base, tron);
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
const show = (label: string, v: unknown) => console.log(`${label}: ${JSON.stringify(v, null, 2)}`);

async function payNow(to: string, usd: number) {
  const quote = await service.quote({ destination: to, amount: usd, currency: "usd", pay_from: "tron_usdt" });
  console.log(`\n${quote.summary}\n`);
  const pending = await service.pay(quote.quote_id);
  console.log(`approval prompt sent to the human:\n${channel.body}\n`);
  const sent = await service.confirm(pending.payment_id, channel.last!);
  show("payment", sent);
  show("journal", JSON.parse(fs.readFileSync(path.join(dir, "tron-usdt-sends.json"), "utf8")));
}

try {
  switch (cmd) {
    case "info": {
      const owner = await (tron as unknown as { ownerAddress(): Promise<string> }).ownerAddress();
      show("provider", ((await request("GET", "/api/v1/config/provider/all")) as { providers: unknown[] }).providers[0]);
      show("account", await request("GET", `/api/v1/address/${owner}`));
      console.log(`key (owner) address : ${owner}`);
      console.log(`deposit address     : ${await tron.depositAddress()}   <- send USDT (TRC-20) here`);
      console.log(`USDT contract       : ${tron.usdt}`);
      console.log(`spendable USDT      : ${await tron.balance()}`);
      show("fee for the next transfer (USDT)", await tron.quoteFee());
      console.log(`BTC/USD             : ${rate}`);
      console.log(`test wallet         : ${dir}`);
      break;
    }
    case "quote": {
      const quote = await service.quote({ destination: arg1!, amount: Number(arg2), currency: "usd", pay_from: "tron_usdt" });
      show("quote", quote);
      break;
    }
    case "pay":
      await payNow(arg1!, Number(arg2));
      break;
    case "sweep": {
      const { fee } = await tron.quoteFee();
      const left = Math.floor((await tron.balance() - fee) * 100) / 100;
      if (!(left >= 0.01)) throw new Error(`Nothing to sweep: ${await tron.balance()} USDT, fee ${fee}.`);
      console.log(`sweeping ${left} USDT (fee ${fee})`);
      await payNow(arg1!, left);
      break;
    }
    case "status": {
      await service.reconcile(wallet, arg1);
      const p = await service.status(arg1!);
      show("payment", p);
      const journal = JSON.parse(fs.readFileSync(path.join(dir, "tron-usdt-sends.json"), "utf8")) as Record<string, { traceId?: string }>;
      const trace = journal[arg1!]?.traceId;
      if (trace) show("GasFree trace (raw)", await request("GET", `/api/v1/gasfree/${trace}`));
      if (p.status === "sent") console.log(`\n${service.receipt(arg1!).text}`);
      break;
    }
    default:
      console.log("commands: info | quote <addr> <usd> | pay <addr> <usd> | sweep <addr> | status <paymentId>");
  }
} finally {
  await wallet.close();
  store.close();
}
process.exit(0);
