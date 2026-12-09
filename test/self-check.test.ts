import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDocDate, SelfChecks } from "../src/identity/checks.js";
import { SelfClient, signSelfWebhook, verifySelfWebhook, type VerificationCompleted } from "../src/identity/self.js";

const SECRET = `whsec_${Buffer.from("a test secret for Self's webhooks").toString("base64")}`;
const NOW = Date.UTC(2026, 11, 8, 12);
const dirs: string[] = [];
const open: SelfChecks[] = [];

afterEach(() => {
  for (const c of open.splice(0)) c.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A fake Self API: sessions it created, and what `getSession` answers. */
function fakeSelf(key = "sk_live_x") {
  const created: Array<{ flowId: string; externalUuid: string }> = [];
  let n = 0;
  let status = "pending";
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      created.push(body);
      n++;
      return new Response(JSON.stringify({ id: `00000000-0000-4000-8000-00000000000${n}`, verificationUrl: `https://verify.self.xyz/s/${n}`, expiresAt: new Date(NOW + 3600_000).toISOString(), status: "pending" }), { status: 201 });
    }
    return new Response(JSON.stringify({ id: url.split("/").pop(), status, expiresAt: new Date(NOW + 3600_000).toISOString() }), { status: 200 });
  }) as typeof fetch;
  return { client: new SelfClient({ apiKey: key, flowId: "flow-1", fetch: fetchImpl }), created, setStatus: (s: string) => (status = s) };
}

function setup(o: { key?: string; now?: () => number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "self-check-"));
  dirs.push(dir);
  const self = fakeSelf(o.key);
  const logs: string[] = [];
  const checks = new SelfChecks({ client: self.client, webhookSecret: SECRET, dataDir: dir, now: o.now ?? (() => NOW), log: (m) => logs.push(m) });
  open.push(checks);
  return { dir, checks, self, logs };
}

const ATTRS = { ofac: true, minimumAge: 18, excludedCountries: ["PRK", "IRN"], name: "ADA OBI", dateOfBirth: "1990-04-02", nationality: "NGA", idNumber: "A01234567", issuingState: "NGA", expiryDate: "2030-01-31" };

function event(externalUuid: string, over: Partial<VerificationCompleted> = {}): VerificationCompleted {
  return {
    type: "verification.completed",
    verification_id: `v-${Math.random()}`,
    external_uuid: externalUuid,
    environment: "live",
    status: "valid",
    proof_attributes: { ...ATTRS },
    nullifier: "0xdoc1",
    verified_at: new Date(NOW).toISOString(),
    ...over,
  };
}

/** Opens a check for `user` and returns Bitdrum's id for it, as Self echoes it back. */
async function opened(s: ReturnType<typeof setup>, user: string) {
  await s.checks.link(user, "0xWallet");
  return s.self.created.at(-1)!.externalUuid;
}

describe("Self's webhook signature (Standard Webhooks)", () => {
  const body = JSON.stringify({ type: "verification.completed" });
  const at = Math.floor(NOW / 1000);
  const headers = (sig: string, ts = at) => ({ "webhook-id": "msg_1", "webhook-timestamp": String(ts), "webhook-signature": sig });

  it("accepts Self's signature, also under Svix's header names", () => {
    const sig = signSelfWebhook(SECRET, "msg_1", at, body);
    expect(verifySelfWebhook(body, headers(sig), SECRET, at)).toBe(true);
    expect(verifySelfWebhook(body, { "svix-id": "msg_1", "svix-timestamp": String(at), "svix-signature": `v1,bad ${sig}` }, SECRET, at)).toBe(true);
  });

  it("refuses another secret, a changed body, and an old delivery", () => {
    const sig = signSelfWebhook(SECRET, "msg_1", at, body);
    expect(verifySelfWebhook(body, headers(sig), `whsec_${Buffer.from("other").toString("base64")}`, at)).toBe(false);
    expect(verifySelfWebhook(body + " ", headers(sig), SECRET, at)).toBe(false);
    expect(verifySelfWebhook(body, headers(sig), SECRET, at + 6 * 60)).toBe(false);
    expect(verifySelfWebhook(body, {}, SECRET, at)).toBe(false);
  });
});

describe("document dates", () => {
  it("reads Self's formats", () => {
    expect(parseDocDate("2030-01-31", "expiry")).toBe(Date.UTC(2030, 0, 31));
    expect(parseDocDate("31-01-2030", "expiry")).toBe(Date.UTC(2030, 0, 31));
    expect(parseDocDate("31-01-30", "expiry", NOW)).toBe(Date.UTC(2030, 0, 31));
    expect(parseDocDate("02-04-90", "birth", NOW)).toBe(Date.UTC(1990, 3, 2));
    expect(parseDocDate("900402", "birth", NOW)).toBe(Date.UTC(1990, 3, 2));
    expect(parseDocDate("02-04-05", "birth", NOW)).toBe(Date.UTC(2005, 3, 2));
    expect(parseDocDate("soon", "expiry")).toBeUndefined();
  });
});

describe("Self's ID check for the Paycrest route", () => {
  it("passes a wallet once Self's signed result arrives, and keeps the KYC record outside the wallet's folder", async () => {
    const s = setup();
    const id = await opened(s, "u1");
    expect(s.self.created[0]).toMatchObject({ flowId: "flow-1", externalUuid: id });
    expect(await s.checks.state("u1")).toEqual({ state: "pending" });
    expect(s.checks.passed("u1")).toBe(false);
    expect(s.checks.apply(event(id))).toBe("verified");
    expect(s.checks.passed("u1")).toBe(true);
    expect(await s.checks.state("u1")).toEqual({ state: "verified" });
    expect(fs.existsSync(path.join(s.dir, "identity", "self.db"))).toBe(true);
    expect(s.checks.record("u1").identity).toMatchObject({ name: "ADA OBI", date_of_birth: "1990-04-02", nationality: "NGA", document_number: "A01234567", issuing_state: "NGA", expiry_date: "2030-01-31", wallet: "0xWallet", nullifier: "0xdoc1" });
  });

  it("reads the reveals under the dashboard's names too", async () => {
    const s = setup();
    const { name, idNumber, expiryDate, ...rest } = ATTRS;
    expect(s.checks.apply(event(await opened(s, "u1"), { proof_attributes: { ...rest, fullName: name, documentNumber: idNumber, expirationDate: expiryDate } }))).toBe("verified");
    expect(s.checks.record("u1").identity).toMatchObject({ name: "ADA OBI", document_number: "A01234567", expiry_date: "2030-01-31" });
  });

  it("reuses an open link instead of making a new session each time", async () => {
    const s = setup();
    const a = await s.checks.link("u1");
    const b = await s.checks.link("u1");
    expect(a).toBe(b);
    expect(s.self.created).toHaveLength(1);
  });

  it("offers a new link once a check has sat unfinished at Self for 10 minutes, and still takes the old one's result", async () => {
    let now = NOW;
    const s = setup({ now: () => now });
    const first = await opened(s, "u1");
    now += 9 * 60_000;
    expect(await s.checks.state("u1")).toEqual({ state: "pending" });
    expect(await s.checks.link("u1")).toBe("https://verify.self.xyz/s/1");
    now += 2 * 60_000;
    expect(await s.checks.state("u1")).toEqual({ state: "stalled" });
    expect(await s.checks.link("u1")).toBe("https://verify.self.xyz/s/2");
    expect(await s.checks.state("u1")).toEqual({ state: "pending" });
    // Self finishing the first one late still passes the wallet.
    expect(s.checks.apply(event(first))).toBe("verified");
    expect(s.checks.passed("u1")).toBe(true);
  });

  it("keeps waiting when Self has verified the scan and its result is on the way", async () => {
    let now = NOW;
    const s = setup({ now: () => now });
    await opened(s, "u1");
    s.self.setStatus("valid");
    now += 20 * 60_000;
    expect(await s.checks.state("u1")).toEqual({ state: "pending" });
  });

  it("ignores events for sessions Bitdrum didn't open, and repeats of one it has applied", async () => {
    const s = setup();
    expect(s.checks.apply(event("not-ours"))).toBe("ignored");
    const id = await opened(s, "u1");
    const e = event(id);
    expect(s.checks.apply(e)).toBe("verified");
    expect(s.checks.apply(e)).toBe("duplicate");
  });

  it("lets one document verify only one wallet, and flags the attempt", async () => {
    const s = setup();
    s.checks.apply(event(await opened(s, "u1")));
    expect(s.checks.apply(event(await opened(s, "u2")))).toBe("refused");
    expect(s.checks.passed("u2")).toBe(false);
    expect(await s.checks.state("u2")).toMatchObject({ state: "refused", reason: expect.stringMatching(/only one wallet/) });
    expect(s.checks.record("u2").flags).toMatchObject([{ kind: "document_reused" }]);
    expect(s.logs.join("\n")).not.toContain("ADA");
  });

  it("refuses a test result on a live key", async () => {
    const s = setup();
    expect(s.checks.apply(event(await opened(s, "u1"), { environment: "test" }))).toBe("refused");
    expect(s.checks.passed("u1")).toBe(false);
  });

  it("refuses a flow that doesn't screen OFAC, check age, or reveal the KYC record", async () => {
    const s = setup();
    expect(s.checks.apply(event(await opened(s, "u1"), { proof_attributes: { ...ATTRS, ofac: false } }))).toBe("refused");
    expect(s.checks.apply(event(await opened(s, "u2"), { proof_attributes: { ...ATTRS, minimumAge: undefined } }))).toBe("refused");
    const { idNumber: _gone, ...noNumber } = ATTRS;
    expect(s.checks.apply(event(await opened(s, "u3"), { proof_attributes: noNumber }))).toBe("refused");
    expect(s.logs.some((l) => l.includes("idNumber"))).toBe(true);
    expect(["u1", "u2", "u3"].some((u) => s.checks.passed(u))).toBe(false);
  });

  it("refuses documents from sanctioned jurisdictions, expired documents and minors", async () => {
    const s = setup();
    expect(s.checks.apply(event(await opened(s, "u1"), { proof_attributes: { ...ATTRS, issuingState: "IRN" } }))).toBe("refused");
    expect(s.checks.record("u1").flags).toMatchObject([{ kind: "sanctioned_jurisdiction" }]);
    expect(s.checks.apply(event(await opened(s, "u2"), { nullifier: "0xdoc2", proof_attributes: { ...ATTRS, expiryDate: "2026-01-01" } }))).toBe("refused");
    expect(s.checks.apply(event(await opened(s, "u3"), { nullifier: "0xdoc3", proof_attributes: { ...ATTRS, dateOfBirth: "2010-01-01" } }))).toBe("refused");
  });

  it("records Self's refusal, and flags a possible OFAC match", async () => {
    const s = setup();
    expect(s.checks.apply(event(await opened(s, "u1"), { status: "invalid", reason: "OFAC check failed", nullifier: null }))).toBe("refused");
    expect(await s.checks.state("u1")).toMatchObject({ state: "refused" });
    expect(s.checks.record("u1").flags).toMatchObject([{ kind: "possible_ofac_match" }]);
  });

  it("stops passing when the document expires", async () => {
    let now = NOW;
    const s = setup({ now: () => now });
    s.checks.apply(event(await opened(s, "u1"), { proof_attributes: { ...ATTRS, expiryDate: "2027-01-01" } }));
    expect(s.checks.passed("u1")).toBe(true);
    now = Date.UTC(2027, 0, 2);
    expect(s.checks.passed("u1")).toBe(false);
    expect(await s.checks.state("u1")).toEqual({ state: "expired" });
  });

  it("keeps a record five years from the wallet's last Paycrest payout", async () => {
    let now = NOW;
    const s = setup({ now: () => now });
    s.checks.apply(event(await opened(s, "u1")));
    now = NOW + 3 * 365 * 86_400_000;
    s.checks.paidOut("u1", "po_1");
    now = NOW + 6 * 365 * 86_400_000;
    expect(s.checks.forgetOld()).toBe(0);
    expect(s.checks.record("u1").payouts).toMatchObject([{ payout_id: "po_1" }]);
    now = NOW + 8.1 * 365 * 86_400_000;
    expect(s.checks.forgetOld()).toBe(1);
    expect(s.checks.record("u1").identity).toBeUndefined();
  });

  it("serves the webhook: signed events apply, others are refused", async () => {
    const s = setup();
    const id = await opened(s, "u1");
    const server = http.createServer((req, res) => void s.checks.webhook()(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/webhooks/self`;
    try {
      const body = JSON.stringify(event(id));
      const at = Math.floor(NOW / 1000);
      const bad = await fetch(url, { method: "POST", body, headers: { "webhook-id": "m1", "webhook-timestamp": String(at), "webhook-signature": "v1,AAAA" } });
      expect(bad.status).toBe(400);
      expect(s.checks.passed("u1")).toBe(false);
      expect(s.logs).toContain("self webhook: refused a delivery with a bad signature (sent 0 s ago): check SELF_WEBHOOK_SECRET against Self's dashboard");
      const good = await fetch(url, { method: "POST", body, headers: { "webhook-id": "m1", "webhook-timestamp": String(at), "webhook-signature": signSelfWebhook(SECRET, "m1", at, body) } });
      expect(good.status).toBe(200);
      expect(await good.text()).toBe("verified");
      expect(s.checks.passed("u1")).toBe(true);
      expect(s.logs).toContain("self webhook: verification.completed, verified");
      expect(s.logs.join("\n")).not.toContain("ADA OBI");
    } finally {
      server.close();
    }
  });
});
