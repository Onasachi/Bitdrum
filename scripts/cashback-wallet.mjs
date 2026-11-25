#!/usr/bin/env node
// Creates Bitdrum's cashback wallet, the one cashback on deposits is paid from.
//
// Run it yourself, in your own terminal: node scripts/cashback-wallet.mjs
//
// It writes a new recovery phrase to src/.env as BITDRUM_CASHBACK_SEED and
// prints only the wallet's address, never the phrase. Copy the phrase from
// src/.env into Render's environment, then send a few dollars of USDT on Celo
// to the address. The server spends from this wallet without asking anyone,
// so keep little in it. The same phrase opens it in MetaMask (the standard
// first account, m/44'/60'/0'/0/0) if you want the rest back.
import fs from "node:fs";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { HDNodeWallet } from "ethers";

const file = new URL("../src/.env", import.meta.url);
const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const existing = /^BITDRUM_CASHBACK_SEED="?([a-z ]+)"?\s*$/m.exec(text)?.[1];
if (existing) {
  console.log(`src/.env already has a cashback wallet. Address on Celo: ${HDNodeWallet.fromPhrase(existing.trim()).address}`);
  process.exit(0);
}

const seed = generateMnemonic(wordlist, 128);
fs.appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}BITDRUM_CASHBACK_SEED="${seed}"\n`, { mode: 0o600 });
console.log("Cashback wallet created. Its recovery phrase is in src/.env as BITDRUM_CASHBACK_SEED (it isn't shown here).");
console.log(`Address on Celo: ${HDNodeWallet.fromPhrase(seed).address}`);
console.log("Next: add BITDRUM_CASHBACK_SEED to Render's environment, then send a few dollars of USDT on Celo to that address.");
