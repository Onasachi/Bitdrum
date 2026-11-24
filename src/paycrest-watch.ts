import fs from "node:fs";
import Database from "better-sqlite3";
import { now, type Store } from "./db/index.js";
import { errorMessage } from "./errors.js";
import { applyPaycrestOrder } from "./paycrest-webhook.js";
import { isOrderId, parseReference, type PaycrestClient, type PaycrestOrder } from "./wallet/paycrest.js";

/** How often open Paycrest payouts are checked. */
export const WATCH_EVERY_MS = 60_000;
/** A locked wallet file is left for the next round rather than waited for: these reads block the server. */
const READ_WAIT_MS = 100;
/** Older payouts are left to the wallet, which settles them when it next opens, so a stuck one isn't asked about forever. */
const WATCH_SECS = 7 * 86_400;

export interface OpenPaycrestPayout {
  userId: string;
  payoutId: string;
  orderId: string;
}

/**
 * The Paycrest payouts in one wallet that are still waiting on Paycrest. Read-only
 * and with no passkey, like the totals page. The scan reads every wallet, so at a
 * few thousand wallets it would be cheaper to keep a list of open payouts instead.
 */
export function openPaycrestPayouts(userId: string, file: string): OpenPaycrestPayout[] {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: READ_WAIT_MS });
  try {
    const columns = new Set((db.pragma("table_info(naira_payouts)") as Array<{ name: string }>).map((c) => c.name));
    // A wallet not opened since before Paycrest payouts existed can't have one.
    if (!columns.has("provider")) return [];
    const rows = db
      .prepare(`SELECT id, textile_id FROM naira_payouts
                WHERE provider = 'paycrest' AND status IN ('sending', 'processing', 'refund_pending') AND textile_id IS NOT NULL AND created_at >= ?`)
      .all(now() - WATCH_SECS) as Array<{ id: string; textile_id: unknown }>;
    return rows.flatMap((r) => (isOrderId(r.textile_id) ? [{ userId, payoutId: r.id, orderId: r.textile_id }] : []));
  } finally {
    db.close();
  }
}

export interface PaycrestWatchDeps {
  client: Pick<PaycrestClient, "order">;
  /** Every wallet's user id and records file. */
  wallets: () => Iterable<{ id: string; file: string }>;
  /** Runs on a user's records without opening their wallet. */
  withStore: (userId: string, work: (store: Store) => boolean) => boolean | undefined;
  log: (msg: string) => void;
}

/**
 * Checks every open Paycrest payout once a minute and records what Paycrest
 * says, the same way the webhook does. A payout then finishes even when no one
 * asks about it, and without Paycrest's API secret. Each answer is read from
 * Paycrest with the API key, so nothing outside can change a payout's state.
 */
export function watchPaycrestPayouts(deps: PaycrestWatchDeps, everyMs = WATCH_EVERY_MS): { check: () => Promise<number>; stop: () => void } {
  let running: Promise<number> | undefined;

  const pass = async (): Promise<number> => {
    const open: OpenPaycrestPayout[] = [];
    for (const wallet of deps.wallets()) {
      try {
        if (fs.existsSync(wallet.file)) open.push(...openPaycrestPayouts(wallet.id, wallet.file));
      } catch {
        // Locked or unreadable: the next round tries again.
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    let recorded = 0;
    for (const payout of open) {
      let order: PaycrestOrder;
      try {
        order = await deps.client.order(payout.orderId);
      } catch (err) {
        deps.log(`paycrest check: payout ${payout.payoutId}: ${errorMessage(err)}`);
        // Busy: the rest wait for the next round rather than add to the load.
        if ((err as { status?: number }).status === 429) break;
        continue;
      }
      // The order must name this payout, as Bitdrum wrote it when booking.
      const named = parseReference(order.reference);
      if (named?.userId !== payout.userId || named.payoutId !== payout.payoutId) continue;
      try {
        if (deps.withStore(payout.userId, (store) => applyPaycrestOrder(store, payout.payoutId, order))) recorded++;
      } catch (err) {
        deps.log(`paycrest check: payout ${payout.payoutId}: ${errorMessage(err)}`);
      }
    }
    return recorded;
  };

  // One round at a time: a slow round makes the next one wait, not overlap.
  const check = (): Promise<number> => (running ??= pass().finally(() => { running = undefined; }));
  const timer = setInterval(() => {
    void check().catch((err) => deps.log(`paycrest check: ${errorMessage(err)}`));
  }, everyMs);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
