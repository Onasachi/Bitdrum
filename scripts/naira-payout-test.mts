// Mainnet test of Naira payouts through Bitdrum's real flow (approval, booking, booking check, cNGN send,
// settlement), on the throwaway wallet in .bitdrum/mainnet-evm-test/ (gitignored).
//
//   npx tsx scripts/naira-payout-test.mts info                                  (moves nothing)
//   npx tsx scripts/naira-payout-test.mts banks <name>                          (moves nothing)
//   npx tsx scripts/naira-payout-test.mts sender                                (once per wallet: opens a local form for Busha)
//   npx tsx scripts/naira-payout-test.mts quote <cNGN> <bank code> <account>    (moves nothing; shows the account holder)
//   npx tsx scripts/naira-payout-test.mts status <payout id>                    (moves nothing)
//   npx tsx scripts/naira-payout-test.mts pay <cNGN> <bank code> <account> <least Naira> --accept-busha-terms
//
// `pay` books a real payout and sends real cNGN, without another prompt. Run it only after the human has
// approved that exact payout and accepted Busha's terms (https://busha.io/terms-of-use).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApprovalCodes } from "../src/approvals.js";
import { loadConfig, loadEnvFiles } from "../src/config.js";
import { Store } from "../src/db/index.js";
import { SENDER_FORM_MS, checkNairaSender, type NairaSender } from "../src/naira-sender.js";
import { PasskeyBridge } from "../src/passkey/bridge.js";
import { PaymentService } from "../src/payments.js";
import { EvmUsdt, coingeckoPrices } from "../src/wallet/evm.js";
import { FakeWallet } from "../src/wallet/fake.js";
import { marketPrices } from "../src/wallet/market.js";
import { NairaPayouts, RampClient } from "../src/wallet/ramp.js";
import { SWAP_VENUES } from "../src/wallet/swap-pairs.js";
import { WithEvmUsdt } from "../src/wallet/with-evm.js";

loadEnvFiles();
const config = loadConfig({ ...process.env, BITDRUM_NETWORK: "mainnet", BITDRUM_EVM_CHAINS: "bsc", BITDRUM_NAIRA_PAYOUTS: "on" });
if (!config.textile) throw new Error("Set TEXTILE_LIVE_API in src/.env.");
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".bitdrum", "mainnet-evm-test");
const mnemonicFile = path.join(dir, "test-mnemonic.txt");
if (!fs.existsSync(mnemonicFile)) throw new Error("No test wallet yet: run scripts/evm-mainnet-test.mts info first.");
const mnemonic = fs.readFileSync(mnemonicFile, "utf8").trim();

const evm = await EvmUsdt.connect({ seed: { type: "mnemonic", mnemonic }, chains: config.evmUsdt!.chains, rpc: config.evmUsdt!.rpc, dataDir: dir, tokens: { bsc: SWAP_VENUES.bsc!.tokens } });
const payouts = new NairaPayouts(evm, new RampClient(config.textile.apiKey), marketPrices);
const wallet = new WithEvmUsdt(new FakeWallet({ balanceSats: 0, btcUsdRate: 100_000 }), evm, coingeckoPrices(), undefined, payouts);
const store = new Store(path.join(dir, "payout-test.db"));
// The human approved this exact payout in chat before `pay` was run.
const service = new PaymentService({ store, wallet: async () => wallet, approvalMode: "passkey", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [], autoApprove: false, passkey: { approve: async () => {} } });

const [cmd, a, b, c, d] = process.argv.slice(2);
const show = (v: unknown) => console.log(JSON.stringify(v, null, 2));
const amountOf = (v: string | undefined) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error("Give a positive amount.");
  return n;
};
if (cmd === "info") {
  console.log(`test wallet: ${evm.address}`);
  for (const row of await evm.balances()) console.log(`BNB Smart Chain: ${row.tokens?.map((t) => `${t.amount} ${t.symbol}`).join(", ")}, ${row.gas} ${row.gasAsset}`);
  console.log(`sender on file at Busha: ${(await payouts.senderRegistered()) ? "yes" : "no"}`);
} else if (cmd === "sender") {
  // Typed on a page served from this machine, so the details never go through a chat, a file or a log.
  const code = String(crypto.randomInt(100_000, 1_000_000));
  const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum test wallet", factor: "passphrase", openBrowser: true });
  console.log(`Your browser is opening a page on this computer. When it asks for the wallet passphrase, type this one-time code: ${code}`);
  await bridge.call(
    "senderDetails",
    [],
    {
      title: "Who is sending this payout?",
      detail: [
        "Busha, which pays the bank, needs this once for this test wallet.",
        "Your AI agent never sees it. Bitdrum passes it on and keeps none of it.",
        "Textile keeps your name, email and phone. Your date of birth and address go to Busha.",
        "Where it asks for the wallet passphrase, type the one-time code from your terminal.",
      ],
      action: "Save",
      tone: "pay",
    },
    {
      timeoutMs: SENDER_FORM_MS,
      review: async (raw) => {
        const { details, passphrase } = (raw ?? {}) as { details?: unknown; passphrase?: unknown };
        let clean: NairaSender;
        try {
          clean = checkNairaSender(details);
        } catch (err) {
          return err instanceof Error ? err.message : "Check your details.";
        }
        if (passphrase !== code) return "That isn't the code in your terminal.";
        return payouts.registerSender(clean);
      },
    },
  );
  await bridge.stop();
  console.log("Busha now has the sender's details for this wallet.");
} else if (cmd === "banks") {
  show(await service.findNairaBank(a));
} else if (cmd === "quote") {
  const q = await payouts.quote({ amount: amountOf(a), bankCode: b!, accountNumber: c! });
  show({ send_cngn: Number(q.sendUnits) / 1e6, bank_gets_at_least: Number(q.minKobo) / 100, account_holder: q.recipient.accountName, bank: q.recipient.bankName, gas_at_most: `${Number(q.maxFee) / 1e18} ${q.feeAsset}` });
} else if (cmd === "status") {
  show(await service.nairaPayoutStatus(a));
} else if (cmd === "pay") {
  if (!process.argv.includes("--accept-busha-terms")) throw new Error("`pay` needs --accept-busha-terms, after the human has accepted them.");
  const q = await service.quoteNairaPayout({ amount: amountOf(a), bankCode: b!, accountNumber: c!, minNaira: amountOf(d) });
  show(await service.nairaPayout(q.payout_id));
} else {
  console.log("Commands: info | banks <name> | sender | quote <cNGN> <bank code> <account> | status <payout id> | pay <cNGN> <bank code> <account> <least Naira> --accept-busha-terms");
}
store.close();
await wallet.close();
process.exit(0);
