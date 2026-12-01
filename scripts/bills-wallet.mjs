#!/usr/bin/env node
// Creates Cracked Studios' bills wallet: it receives what users pay for bills
// (airtime, data, TV, electricity) and sends their refunds.
//
// Run it yourself, in your own terminal: node scripts/bills-wallet.mjs
//
// It writes a new private key to src/.env as BITDRUM_BILLS_KEY and prints only
// the wallet's address, never the key. Copy the key into Render's environment
// from a terminal (for example with pbcopy), not by selecting it in an editor
// an AI assistant can see. Then send a little CELO, and BNB if users pay on
// BNB Smart Chain, to the address for refunds' network fees. The server spends
// from this wallet without asking anyone, so sweep what users pay out of it
// often. The same key opens it in MetaMask (Import account).
import fs from "node:fs";
import { Wallet } from "ethers";

const file = new URL("../src/.env", import.meta.url);
const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const existing = /^BITDRUM_BILLS_KEY="?(0x[0-9a-fA-F]{64})"?\s*$/m.exec(text)?.[1];
if (existing) {
  console.log(`src/.env already has a bills wallet. Its address on Celo and BNB Smart Chain: ${new Wallet(existing).address}`);
  process.exit(0);
}

const wallet = Wallet.createRandom();
fs.appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}BITDRUM_BILLS_KEY=${wallet.privateKey}\n`, { mode: 0o600 });
console.log("Bills wallet created. Its private key is in src/.env as BITDRUM_BILLS_KEY (it isn't shown here).");
console.log(`Address on Celo and BNB Smart Chain: ${wallet.address}`);
console.log("Next: add BITDRUM_BILLS_KEY, BITDRUM_BILLS, FALCONPAY_SECRET_KEY and FALCONPAY_WEBHOOK_SECRET to Render's environment, then send a little CELO to that address.");
