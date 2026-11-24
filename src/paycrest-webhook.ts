import type http from "node:http";
import type { Store } from "./db/index.js";
import { errorMessage } from "./errors.js";
import { isOrderId, orderProgress, parseReference, verifyPaycrestSignature, type PaycrestClient, type PaycrestOrder } from "./wallet/paycrest.js";

const MAX_BODY = 128 * 1024;
const OPEN = ["sending", "processing", "refund_pending"];

async function rawBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Records a final outcome on the user's payout. In-flight states wait for the
 * next event or check. Only the wallet, which can see its own transaction, may
 * decide that the USDT never left, so this never marks a payout failed.
 */
export function applyPaycrestOrder(store: Store, payoutId: string, order: PaycrestOrder): boolean {
  const row = store.getNairaPayout(payoutId);
  if (!row || row.provider !== "paycrest" || row.textile_id !== order.id || !OPEN.includes(row.status)) return false;
  // While a payout is "sending", its deposit hasn't been seen confirmed on-chain.
  const depositConfirmed = row.status !== "sending" && row.deposit_tx !== null;
  const progress = orderProgress(order, BigInt(row.bitdrum_fee), depositConfirmed);
  if (progress.status === "processing" || progress.status === "failed" || progress.status === row.status) return false;
  store.updateNairaPayout(payoutId, progress);
  return true;
}

export interface PaycrestWebhookDeps {
  secret: string;
  client: Pick<PaycrestClient, "order">;
  /** Runs on a user's records without opening their wallet. */
  withStore: (userId: string, work: (store: Store) => boolean) => boolean | undefined;
  log: (msg: string) => void;
}

/**
 * Paycrest's order events. The signature proves who sent one, but what it
 * means is read back from Paycrest by order id, so a replayed or out-of-order
 * event can't move a payout to a state it isn't in. No wallet key is involved.
 */
export function paycrestWebhook(deps: PaycrestWebhookDeps) {
  const reply = (res: http.ServerResponse, status: number, text: string) => {
    res.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end(text);
  };
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (req.method !== "POST") return reply(res, 405, "POST only");
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return reply(res, 413, "too large");
    const raw = await rawBody(req);
    if (!raw) return reply(res, 413, "too large");
    if (!verifyPaycrestSignature(raw, req.headers["x-paycrest-signature"], deps.secret)) return reply(res, 401, "invalid signature");

    let id: unknown;
    try {
      id = (JSON.parse(raw.toString("utf8")) as { data?: { id?: unknown } } | null)?.data?.id;
    } catch {
      return reply(res, 400, "invalid body");
    }
    if (!isOrderId(id)) return reply(res, 200, "ignored");

    let order: PaycrestOrder;
    try {
      order = await deps.client.order(id);
    } catch (err) {
      if ((err as { status?: number }).status === 404) return reply(res, 200, "ignored");
      // A non-2xx makes Paycrest deliver this event again.
      deps.log(`paycrest webhook: couldn't read order ${id}: ${errorMessage(err)}`);
      return reply(res, 503, "try again");
    }
    // Orders Bitdrum didn't create for a user, such as a manual test, are acknowledged and left alone.
    const route = parseReference(order.reference);
    if (!route) return reply(res, 200, "ignored");
    deps.withStore(route.userId, (store) => applyPaycrestOrder(store, route.payoutId, order));
    reply(res, 200, "ok");
  };
}
