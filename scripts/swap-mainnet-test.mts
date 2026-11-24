// Mainnet test of swaps through Bitdrum's real flow (quote, approval, token allowance, firm price,
// transaction check, swap, settlement), on the throwaway wallet in .bitdrum/mainnet-evm-test/ (gitignored).
//
//   npx tsx scripts/swap-mainnet-test.mts info [bsc|celo]                          (moves nothing)
//   npx tsx scripts/swap-mainnet-test.mts quote <bsc|celo> <sell> <buy> <amount>   (moves nothing)
//   npx tsx scripts/swap-mainnet-test.mts swap <bsc|celo> <sell> <buy> <amount> <least to receive>   (moves real tokens)
//
// `swap` runs without another prompt: use it only after the human has approved that exact swap.
// It stops if the live minimum is below the amount they approved.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApprovalCodes } from "../src/approvals.js";
import { loadConfig, loadEnvFiles } from "../src/config.js";
import { Store } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { EVM_CHAINS } from "../src/wallet/evm-chains.js";
import { EvmUsdt, coingeckoPrices } from "../src/wallet/evm.js";
import { FakeWallet } from "../src/wallet/fake.js";
import { marketPrices } from "../src/wallet/market.js";
import { SWAP_VENUES, swapToken } from "../src/wallet/swap-pairs.js";
import { SwapEngine } from "../src/wallet/swap.js";
import { TextileClient } from "../src/wallet/textile.js";
import { WithEvmUsdt } from "../src/wallet/with-evm.js";

loadEnvFiles();
const config = loadConfig({ ...process.env, BITDRUM_NETWORK: "mainnet", BITDRUM_EVM_CHAINS: "bsc,celo" });
if (!config.textile) throw new Error("Set TEXTILE_LIVE_API in src/.env.");
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".bitdrum", "mainnet-evm-test");
const mnemonicFile = path.join(dir, "test-mnemonic.txt");
if (!fs.existsSync(mnemonicFile)) throw new Error("No test wallet yet: run scripts/evm-mainnet-test.mts info first.");
const mnemonic = fs.readFileSync(mnemonicFile, "utf8").trim();

const tokens = Object.fromEntries(Object.values(SWAP_VENUES).map((v) => [v.chain, v.tokens]));
const evm = await EvmUsdt.connect({ seed: { type: "mnemonic", mnemonic }, chains: config.evmUsdt!.chains, rpc: config.evmUsdt!.rpc, dataDir: dir, tokens });
const engine = new SwapEngine(evm, new TextileClient(config.textile.apiKey), marketPrices);
const wallet = new WithEvmUsdt(new FakeWallet({ balanceSats: 0, btcUsdRate: 100_000 }), evm, coingeckoPrices(), engine);
const store = new Store(path.join(dir, "swap-test.db"));
// The human approved this exact swap in chat before `swap` was run.
const service = new PaymentService({ store, wallet: async () => wallet, approvalMode: "passkey", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [], autoApprove: false, passkey: { approve: async () => {} }, log: (m) => console.error(m) });

const [cmd, chain, sell, buy, amount, least] = process.argv.slice(2);
const show = (v: unknown) => console.log(JSON.stringify(v, null, 2));
if (cmd === "info") {
  console.log(`test wallet: ${evm.address}`);
  for (const row of await evm.balances()) {
    if (chain && row.chain !== chain) continue;
    console.log(`${EVM_CHAINS[row.chain]!.name}: ${row.usdt} USDT, ${row.tokens?.map((t) => `${t.amount} ${t.symbol}`).join(", ")}, ${row.gas} ${row.gasAsset}`);
  }
} else if (cmd === "quote") {
  show(await service.quoteSwap({ chain: chain!, sell: sell!, buy: buy!, amount: Number(amount) }));
} else if (cmd === "swap") {
  const floor = Number(least);
  if (!(floor > 0)) throw new Error("Give the least you approved receiving.");
  const q = await service.quoteSwap({ chain: chain!, sell: sell!, buy: buy!, amount: Number(amount) });
  const row = store.getSwap(q.swap_id)!;
  const decimals = swapToken(SWAP_VENUES[row.chain]!, row.buy_symbol)!.decimals;
  if (Number(row.min_buy_units) / 10 ** decimals < floor) throw new Error(`The live minimum is ${q.you_get_at_least}, below the ${floor} approved. Nothing was sent.`);
  show(q);
  show(await service.swap(q.swap_id));
  console.log("after:");
  for (const r of await evm.balances()) if (r.chain === chain) console.log(`${r.usdt} USDT, ${r.tokens?.map((t) => `${t.amount} ${t.symbol}`).join(", ")}, ${r.gas} ${r.gasAsset}`);
} else {
  console.log("Usage: info [chain] | quote <chain> <sell> <buy> <amount> | swap <chain> <sell> <buy> <amount> <least to receive>");
}
store.close();
process.exit(0);
