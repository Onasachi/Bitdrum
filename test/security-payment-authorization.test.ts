/** Pending approvals cannot silently gain a higher automatic payment threshold. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCodes, type CodeChannel } from "../src/approvals.js";
import { Store } from "../src/db/index.js";
import { PaymentService, type PasskeyApprover } from "../src/payments.js";
import { FakeWallet } from "../src/wallet/fake.js";

const DESTINATION = "recipient@example.com";
const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

class CaptureChannel implements CodeChannel {
  readonly name = "test channel";
  lastCode = "";
  readonly messages: string[] = [];
  async send(_title: string, body: string): Promise<void> {
    this.messages.push(body);
    this.lastCode = /Confirmation code: (\d{6})/.exec(body)![1]!;
  }
}

function setup(passkey?: PasskeyApprover) {
  const store = new Store(":memory:");
  stores.push(store);
  const wallet = new FakeWallet();
  const channel = new CaptureChannel();
  const logs: string[] = [];
  const service = new PaymentService({ store, wallet: async () => wallet, autoApprove: true,
    approvalMode: passkey ? "passkey" : "code", quoteTtlSecs: 300, passkeyInlineWaitMs: 1,
    codes: new ApprovalCodes(600), channels: [channel], passkey, log: (message) => logs.push(message) });
  return { store, wallet, service, channel, logs };
}

describe("security: payee approval threshold", () => {
  it("rejects an old save code after a raise that did not include the pending payee", async () => {
    const t = setup();
    const initial = await t.service.setLimits({ require_confirm_above: 100, currency: "sats" });
    await t.service.confirmAction(initial.action_id as string, t.channel.lastCode);
    const save = await t.service.addPayee("Receiver", DESTINATION);
    const saveCode = t.channel.lastCode;
    expect(t.channel.messages.at(-1)).toContain("Payments up to 100 sats");

    const raise = await t.service.setLimits({ require_confirm_above: 200, currency: "sats" });
    expect(t.channel.messages.at(-1)).not.toContain(DESTINATION);
    await t.service.confirmAction(raise.action_id as string, t.channel.lastCode);
    await expect(t.service.confirmAction(save.action_id as string, saveCode)).rejects.toThrow(/threshold increased/);
    expect(t.service.listPayees()).toEqual([]);
    expect(t.wallet.sent).toHaveLength(0);
    const quote = await t.service.quote({ destination: DESTINATION, amount: 200, currency: "sats" });
    expect(quote.needs_human_approval).toBe(true);

    // A fresh save shows, and can authorize, the current threshold.
    const fresh = await t.service.addPayee("Receiver", DESTINATION);
    expect(t.channel.messages.at(-1)).toContain("Payments up to 200 sats");
    await t.service.confirmAction(fresh.action_id as string, t.channel.lastCode);
    const freshQuote = await t.service.quote({ payee: "Receiver", amount: 200, currency: "sats" });
    expect(await t.service.pay(freshQuote.quote_id)).toMatchObject({ status: "sent", approval: "auto" });
    expect(t.wallet.sent).toHaveLength(1);
  });

  it("rejects a detached passkey save after the threshold increases", async () => {
    let approveSave!: () => void;
    let prompted!: () => void;
    const waiting = new Promise<void>((resolve) => { prompted = resolve; });
    const approval = new Promise<void>((resolve) => { approveSave = resolve; });
    const t = setup({ approve: async (prompt) => {
      if (prompt.title === "Save a payee?") {
        expect(prompt.detail).toContain("Payments up to 100 sats to this payee will go out without asking you.");
        prompted();
        await approval;
      }
    } });
    await t.service.setLimits({ require_confirm_above: 100, currency: "sats" });
    const save = t.service.addPayee("Receiver", DESTINATION);
    await waiting;
    expect(await save).toMatchObject({ status: "awaiting_confirmation" });
    await t.service.setLimits({ require_confirm_above: 200, currency: "sats" });
    approveSave();
    await vi.waitFor(() => expect(t.logs).toContainEqual(expect.stringContaining("threshold increased")));
    expect(t.service.listPayees()).toEqual([]);
    expect((await t.service.quote({ destination: DESTINATION, amount: 200, currency: "sats" })).needs_human_approval).toBe(true);
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("rejects a threshold increase if a new payee finishes approval after its prompt", async () => {
    const t = setup();
    const initial = await t.service.setLimits({ require_confirm_above: 100, currency: "sats" });
    await t.service.confirmAction(initial.action_id as string, t.channel.lastCode);
    const raise = await t.service.setLimits({ require_confirm_above: 200, currency: "sats" });
    const raiseCode = t.channel.lastCode;
    expect(t.channel.messages.at(-1)).not.toContain(DESTINATION);
    const save = await t.service.addPayee("Receiver", DESTINATION);
    await t.service.confirmAction(save.action_id as string, t.channel.lastCode);

    await expect(t.service.confirmAction(raise.action_id as string, raiseCode)).rejects.toThrow(/Saved payees changed/);
    expect(t.service.getLimits().require_confirm_above_sats).toBe(100);
    expect((await t.service.quote({ payee: "Receiver", amount: 200, currency: "sats" })).needs_human_approval).toBe(true);
    expect(t.wallet.sent).toHaveLength(0);

    const fresh = await t.service.setLimits({ require_confirm_above: 200, currency: "sats" });
    expect(t.channel.messages.at(-1)).toContain(`Paid without asking: Receiver · ${DESTINATION}`);
    await t.service.confirmAction(fresh.action_id as string, t.channel.lastCode);
    expect((await t.service.quote({ payee: "Receiver", amount: 200, currency: "sats" })).needs_human_approval).toBe(false);
  });

  it("rejects a pending increase when a new unapproved payee was saved while automatic payments were off", async () => {
    const t = setup();
    const raise = await t.service.setLimits({ require_confirm_above: 200, currency: "sats" });
    const raiseCode = t.channel.lastCode;
    await t.service.addPayee("Receiver", DESTINATION);
    await expect(t.service.confirmAction(raise.action_id as string, raiseCode)).rejects.toThrow(/Saved payees changed/);
    expect(t.service.getLimits().require_confirm_above_sats).toBe(0);
    expect(t.service.listPayees()).toMatchObject([{ name: "Receiver", pays_without_asking: false }]);
    expect(t.wallet.sent).toHaveLength(0);
  });

  it("keeps an approval valid when the threshold is tightened while pending", async () => {
    const t = setup();
    const initial = await t.service.setLimits({ require_confirm_above: 200, currency: "sats" });
    await t.service.confirmAction(initial.action_id as string, t.channel.lastCode);
    const save = await t.service.addPayee("Receiver", DESTINATION);
    const saveCode = t.channel.lastCode;
    await t.service.setLimits({ require_confirm_above: 100, currency: "sats" });
    expect(await t.service.confirmAction(save.action_id as string, saveCode)).toMatchObject({ pays_without_asking: true });
    expect((await t.service.quote({ payee: "Receiver", amount: 100, currency: "sats" })).needs_human_approval).toBe(false);
    expect((await t.service.quote({ payee: "Receiver", amount: 200, currency: "sats" })).needs_human_approval).toBe(true);
  });
});
