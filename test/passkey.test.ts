import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { PasskeyKeys } from "../src/passkey/index.js";
import type { PasskeyBridge } from "../src/passkey/bridge.js";
import { createRuntime } from "../src/runtime.js";

const APPROVAL_SALT = "lightpay/payment-approval/v1";
const CREDENTIAL = new Uint8Array([7, 7, 7]);

interface Job {
  id: string;
  claim: string;
  method: string;
  args: unknown[];
}

const b64 = (bytes: Uint8Array) => ({ $b64: Buffer.from(bytes).toString("base64") });
/** A stand-in authenticator: PRF output = sha256(secret, salt). */
const prf = (secret: string, salt: string) => new Uint8Array(crypto.createHash("sha256").update(`${secret}:${salt}`).digest());

/** Talks to the bridge API the way the passkey page does: anyone with the link can. `page` is its per-load id. */
function client(bridge: PasskeyBridge, page = "human") {
  const url = new URL(bridge.url);
  const headers = { "x-bitdrum-token": url.searchParams.get("t")!, "x-bitdrum-page": page };
  return {
    async next(signal?: AbortSignal): Promise<Job> {
      return (await fetch(`${url.origin}/api/next`, { headers, signal })).json() as Promise<Job>;
    },
    async post(body: Record<string, unknown>): Promise<number> {
      const res = await fetch(`${url.origin}/api/result`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return res.status;
    },
  };
}

/** Answers one ceremony as an authenticator holding `secret` would, from page `secret`. */
async function answer(bridge: PasskeyBridge, secret: string, check?: (job: Job) => void): Promise<void> {
  const page = client(bridge, secret);
  const job = await page.next();
  check?.(job);
  const salts = (job.method === "createPasskey" ? job.args[1] : job.args[0]) as string[];
  const seeds = salts.map((s) => b64(prf(secret, s)));
  const value = job.method === "createPasskey" ? { credential: { credentialId: b64(CREDENTIAL) }, seeds } : { seeds, credentialId: b64(CREDENTIAL) };
  expect(await page.post({ id: job.id, claim: job.claim, ok: true, value })).toBe(200);
}

describe("passkey bridge against a client that holds the link", () => {
  let dir: string;
  let keys: PasskeyKeys;
  let seed: unknown;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-passkey-"));
    keys = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await keys.bridge.start();
    const registering = keys.register();
    await answer(keys.bridge, "human"); // create the passkey (and derive the wallet in the same ceremony)
    await answer(keys.bridge, "human"); // enroll the approval key
    seed = await registering;
  });

  afterEach(async () => {
    await keys.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("unlocks the registered wallet and nothing else", async () => {
    const honest = keys.unlock();
    await answer(keys.bridge, "human");
    expect(await honest).toEqual(seed);

    // The audit's seed substitution: answer the unlock with outputs from another "authenticator".
    const forged = expect(keys.unlock()).rejects.toThrow(/different wallet/);
    await answer(keys.bridge, "attacker");
    await forged;
  });

  it("only lets the page that claimed a job answer it", async () => {
    const approving = keys.approve({ title: "Approve payment", action: "Approve with passkey" });
    const page = client(keys.bridge);
    const job = await page.next();
    const decline = { id: job.id, ok: false, error: { name: "PasskeyUserCancelledError", message: "Declined by the user" } };
    expect(await client(keys.bridge).post(decline)).toBe(404);
    expect(await client(keys.bridge).post({ ...decline, claim: "guessed" })).toBe(404);
    expect(await page.post({ id: job.id, claim: job.claim, ok: true, value: { seeds: [b64(prf("human", APPROVAL_SALT))], credentialId: b64(CREDENTIAL) } })).toBe(200);
    await expect(approving).resolves.toBeUndefined();
  });

  it("rejects an approval key the passkey didn't produce", async () => {
    const approving = expect(keys.approve({ title: "Approve payment", action: "Approve with passkey" })).rejects.toThrow(
      /didn't come from this wallet's passkey/,
    );
    await answer(keys.bridge, "attacker");
    await approving;
  });

  it("proves older wallets once with the approval key, then records the commitment", async () => {
    const meta = path.join(dir, "passkey.json");
    const { walletCheck, ...old } = JSON.parse(fs.readFileSync(meta, "utf8"));
    expect(walletCheck).toMatch(/^[0-9a-f]{64}$/);
    fs.writeFileSync(meta, JSON.stringify(old));

    // The attacker answers the unlock; the proof prompt then goes only to the attacker's page.
    const forged = expect(keys.unlock()).rejects.toThrow(/didn't come from this wallet's passkey/);
    await answer(keys.bridge, "attacker");
    const wait = AbortSignal.timeout(300);
    await expect(client(keys.bridge, "human").next(wait)).rejects.toThrow();
    await answer(keys.bridge, "attacker", (job) => expect(job.args[0]).toEqual([APPROVAL_SALT]));
    await forged;
    expect(JSON.parse(fs.readFileSync(meta, "utf8")).walletCheck).toBeUndefined();

    const honest = keys.unlock();
    await answer(keys.bridge, "human");
    await answer(keys.bridge, "human");
    expect(await honest).toEqual(seed);
    expect(JSON.parse(fs.readFileSync(meta, "utf8")).walletCheck).toBe(walletCheck);
  });
});

describe("hosted wallets", () => {
  it("can't be created through a link the agent relays, only through sign-up", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-hosted-"));
    try {
      const rt = await createRuntime(loadConfig({ BITDRUM_HOME: home }), { origin: "https://bitdrum.example" });
      await expect(rt.session.get(2_000)).rejects.toThrow(/no Bitdrum wallet here yet/);
      expect(rt.passkeys!.bridge.busy).toBe(false);
      await rt.close();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
