// Live read-only check of the Tron USDT balance on Nile: derives a throwaway
// (or WALLET_DIR's) account, prints its GasFree deposit address, balance and
// fee quote, and the raw GasFree responses. Moves no money.
//   npx tsx scripts/tron-nile-smoke.mts [dataDir]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { loadConfig, loadEnvFiles } from "../src/config.js";
import { TRON_NETWORKS, TronUsdt, gasFreeRequester } from "../src/wallet/tron.js";

loadEnvFiles();
const config = loadConfig({ ...process.env, BITDRUM_NETWORK: "regtest" });
if (!config.tronUsdt) throw new Error("Set TESTNET_GASFREE_API_KEY and TESTNET_GASFREE_API_SECRET");
const dir = process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-nile-"));
const mnemonicFile = path.join(dir, "nile-test-mnemonic.txt");
if (!fs.existsSync(mnemonicFile)) fs.writeFileSync(mnemonicFile, generateMnemonic(wordlist, 256), { mode: 0o600 });
const mnemonic = fs.readFileSync(mnemonicFile, "utf8").trim();

const request = gasFreeRequester(TRON_NETWORKS.regtest, config.tronUsdt);
const show = (label: string, v: unknown) => console.log(`${label}: ${JSON.stringify(v)}`);
show("providers", await request("GET", "/api/v1/config/provider/all"));
show("tokens", await request("GET", "/api/v1/config/token/all"));

const tron = await TronUsdt.connect({ network: "regtest", mnemonic, credentials: config.tronUsdt, dataDir: dir, log: console.log });
const owner = await (tron as unknown as { ownerAddress(): Promise<string> }).ownerAddress();
show("address info", await request("GET", `/api/v1/address/${owner}`));
console.log(`owner (key) address : ${owner}`);
console.log(`deposit (GasFree)   : ${await tron.depositAddress()}`);
console.log(`USDT contract       : ${tron.usdt}`);
console.log(`spendable USDT      : ${await tron.balance()}`);
show("fee quote", await tron.quoteFee());
console.log(`wallet dir          : ${dir}`);
tron.close();
