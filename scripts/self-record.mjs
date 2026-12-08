#!/usr/bin/env node
// Prints one sender's Self KYC record, for a request from Paycrest about a payout
// (KYC policy 7.5: within two working days). Read-only. Run it where the data lives,
// for example on the server (the image doesn't hold this file, so it goes in on stdin):
//   docker exec -i -w /app <container> node --input-type=module - <payout id | user id> < scripts/self-record.mjs
// The output holds personal data: send it to Paycrest only, and don't paste it anywhere else.
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const key = process.argv.slice(1).find((a) => a !== "-" && !a.endsWith("self-record.mjs"));
if (!key) {
  console.error("usage: node scripts/self-record.mjs <payout id | user id>");
  process.exit(2);
}
const home = process.env.BITDRUM_HOME || path.join(os.homedir(), ".bitdrum");
const network = process.env.BITDRUM_NETWORK || "regtest";
const file = path.join(home, network, "identity", "self.db");
const db = new Database(file, { readonly: true, fileMustExist: true });

const byPayout = db.prepare("SELECT user_id, nullifier FROM payouts WHERE payout_id = ?").get(key);
const userId = byPayout?.user_id ?? key;
const identity = db
  .prepare(
    `SELECT name, date_of_birth, nationality, document_type, document_number, issuing_state, expiry_date,
            wallet, environment, verification_id, nullifier,
            datetime(verified_at / 1000, 'unixepoch') AS verified_at, datetime(last_payout_at / 1000, 'unixepoch') AS last_payout_at
     FROM identities WHERE user_id = ?`,
  )
  .get(userId);
if (!identity) {
  console.error(`No Self record for ${byPayout ? "that payout's sender" : key}.`);
  process.exit(1);
}
const payouts = db.prepare("SELECT payout_id, datetime(at / 1000, 'unixepoch') AS started FROM payouts WHERE user_id = ? ORDER BY at").all(userId);
const flags = db.prepare("SELECT kind, detail, datetime(at / 1000, 'unixepoch') AS at FROM flags WHERE user_id = ? ORDER BY at").all(userId);
if (byPayout && byPayout.nullifier !== identity.nullifier) console.error("Note: the sender verified again with another document after this payout.");
console.log(JSON.stringify({ user_id: userId, identity, payouts, flags }, null, 2));
