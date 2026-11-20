// Live check of the experimental WDK backend on regtest: connects a throwaway
// wallet and exercises the read-only and receive paths. Moves no money.
//   npm i --no-save --ignore-scripts @tetherto/wdk-wallet-spark@1.0.0-beta.32 light-bolt11-decoder@3.2.0
//   npx tsx scripts/wdk-smoke.mts
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import crypto from "node:crypto";
import { WdkWallet } from "../src/wallet/wdk.js";

const log = (m: string) => console.log(m);
for (const [label, seed] of [
  ["mnemonic", { type: "mnemonic" as const, mnemonic: generateMnemonic(wordlist, 128) }],
  // What a passkey gives: 32 raw PRF bytes, used as the seed directly.
  ["passkey-style entropy", Object.assign([...crypto.randomBytes(32)], { type: "entropy" as const })],
] as const) {
  log(`\n== ${label}`);
  const w = await WdkWallet.connect({ network: "regtest", seed, log });
  try {
    log(`balance:  ${JSON.stringify(await w.getBalance())}`);
    log(`spark:    ${(await w.receive("spark")).paymentRequest}`);
    try {
      const inv = (await w.receive("lightning", 1000, "wdk smoke")).paymentRequest;
      log(`invoice:  ${inv.slice(0, 40)}…`);
      log(`parsed:   ${JSON.stringify(await w.parseDestination(inv))}`);
    } catch (e) {
      log(`lightning receive: ${(e as Error).message}`);
    }
    log(`btc/usd:  ${await w.btcUsdRate()}`);
  } finally {
    await w.close();
  }
}
process.exit(0);
