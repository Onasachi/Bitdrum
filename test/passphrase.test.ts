import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/db/index.js";
import { PaymentService } from "../src/payments.js";
import { createRuntime } from "../src/runtime.js";
import { FakeWallet } from "../src/wallet/fake.js";
import { PassphraseKeys } from "../src/wallet/passphrase.js";
import { createSeed } from "../src/wallet/seed.js";

const PASSPHRASE = "correct horse battery staple";

/** Types `value` into the page's next passphrase prompt, as the human would. */
async function type(keys: PassphraseKeys, value: string): Promise<{ title: string; detail: string[] }> {
  const url = new URL(keys.bridge.url);
  const headers = { "x-bitdrum-token": url.searchParams.get("t")!, "x-bitdrum-page": "human" };
  const job = (await (await fetch(`${url.origin}/api/next`, { headers })).json()) as { id: string; claim: string; method: string; prompt: { title: string; detail: string[] } };
  expect(job.method).toBe("passphrase");
  await fetch(`${url.origin}/api/result`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ id: job.id, claim: job.claim, ok: true, value }) });
  return job.prompt;
}

describe("mnemonic wallets without a stored passphrase (audit C2)", () => {
  let dir: string;
  let keys: PassphraseKeys;
  let words: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-phrase-"));
    words = createSeed(dir, PASSPHRASE);
    keys = new PassphraseKeys({ dataDir: dir, openBrowser: false });
    await keys.bridge.start();
  });

  afterEach(async () => {
    await keys.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("unlocks only with the passphrase the human types", async () => {
    const wrong = expect(keys.unlock()).rejects.toThrow(/didn't unlock the wallet/);
    await type(keys, "guess");
    await wrong;
    const unlocking = keys.unlock();
    expect((await type(keys, PASSPHRASE)).title).toBe("Unlock your Bitdrum wallet");
    expect(await unlocking).toBe(words);
  });

  it("approves only with the same passphrase, checked against memory, not the file on disk", async () => {
    await expect(keys.approve({ title: "Approve payment", action: "Approve" })).rejects.toThrow(/locked/);
    const unlocking = keys.unlock();
    await type(keys, PASSPHRASE);
    await unlocking;

    const ok = keys.approve({ title: "Approve payment", rows: [{ label: "Amount", value: "1,000 sats" }], action: "Approve" });
    expect((await type(keys, PASSPHRASE)).detail).toContain("Type your wallet passphrase to approve.");
    await ok;

    const wrong = expect(keys.approve({ title: "Approve payment", action: "Approve" })).rejects.toThrow(/Wrong passphrase/);
    await type(keys, "not it at all");
    await wrong;

    // An agent that can write files swaps in a seed file under its own passphrase, then answers with that.
    fs.rmSync(path.join(dir, "seed.enc.json"));
    createSeed(dir, "the agent's own passphrase");
    const swapped = expect(keys.approve({ title: "Approve payment", action: "Approve" })).rejects.toThrow(/Wrong passphrase/);
    await type(keys, "the agent's own passphrase");
    await swapped;
  });

  it("tells the page to ask for the passphrase, not a passkey", async () => {
    const html = await (await fetch(keys.bridge.url)).text();
    expect(html).toContain('"factor":"passphrase"');
  });

  it("records passphrase approvals as such", async () => {
    const service = new PaymentService({
      store: new Store(":memory:"),
      wallet: async () => new FakeWallet(),
      approvalMode: "auto",
      quoteTtlSecs: 300,
      codes: new ApprovalCodes(600),
      channels: [],
      passkey: { kind: "passphrase", approve: async () => {} },
    });
    const q = await service.quote({ destination: "amaka@getalby.com", amount: 1_000, currency: "sats" });
    expect(await service.pay(q.quote_id)).toMatchObject({ status: "sent", approval: "passphrase" });
  });
});

describe("the local server and the passphrase", () => {
  it("refuses to start with BITDRUM_PASSPHRASE in its environment", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-phrase-env-"));
    try {
      const config = loadConfig({ BITDRUM_HOME: home, BITDRUM_KEYS: "mnemonic", BITDRUM_PASSPHRASE: PASSPHRASE });
      createSeed(config.dataDir, PASSPHRASE);
      await expect(createRuntime(config, { openBrowser: false })).rejects.toThrow(/BITDRUM_PASSPHRASE is set where an agent on this machine can read it/);
      const rt = await createRuntime({ ...config, passphrase: undefined }, { openBrowser: false });
      expect(rt.passphrases).toBeDefined();
      await expect(rt.session.get(500)).rejects.toThrow(/typing their wallet passphrase/);
      await rt.close();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
