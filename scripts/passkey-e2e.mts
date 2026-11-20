/**
 * End-to-end check of the passkey page in a real browser: Chrome with a
 * virtual WebAuthn authenticator (PRF, user verification) drives the actual
 * page through registration, unlock and approvals, and Node checks every
 * answer the way production does.
 *
 *   npx tsx scripts/passkey-e2e.mts            (CHROME_PATH to override the browser)
 *
 * It proves what unit tests can't: that the page's own approval assertion
 * yields the same PRF output the Breez provider enrolled, that the public key
 * captured at registration verifies its signatures, and that older wallets
 * recover the right key.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PasskeyKeys } from "../src/passkey/index.ts";
import { PassphraseKeys } from "../src/wallet/passphrase.ts";
import { createSeed } from "../src/wallet/seed.ts";

const CHROME =
  process.env.CHROME_PATH ??
  (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");

/** A minimal Chrome DevTools Protocol client over the built-in WebSocket. */
class Cdp {
  private next = 0;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly events: Array<{ method: string; params: any }> = [];

  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === undefined) return void this.events.push(msg);
      const w = this.waiting.get(msg.id);
      this.waiting.delete(msg.id);
      if (msg.error) w?.reject(new Error(`${msg.error.message} ${msg.error.data ?? ""}`));
      else w?.resolve(msg.result);
    };
  }

  static async connect(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
    return new Cdp(ws);
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.next;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }

  close(): void {
    this.ws.close();
  }
}

function check(ok: unknown, what: string): void {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok: ${what}`);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-e2e-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-e2e-chrome-"));
let wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], {
  stdio: ["ignore", "ignore", "pipe"],
});
let stop = false;

try {
  await wallet.bridge.start();
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let log = "";
    chrome.stderr!.on("data", (d) => {
      log += String(d);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (m) resolve(m[1]!);
    });
    chrome.on("exit", () => reject(new Error(`Chrome exited: ${log}`)));
  });
  const cdp = await Cdp.connect(wsUrl);
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method: string, params: object = {}) => cdp.send(method, params, sessionId);
  await page("Runtime.enable");
  await page("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await page("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      automaticPresenceSimulation: true,
    },
  });
  await page("Page.navigate", { url: wallet.bridge.url });

  // The human: press the prompt's button whenever one shows.
  const presses: string[] = [];
  void (async () => {
    while (!stop) {
      const { result } = await page("Runtime.evaluate", {
        expression: `(() => { const b = document.querySelector("#view button.btn-ink, #view button.btn-primary"); if (!b || b.disabled) return null; const t = document.querySelector("#view h1").textContent; b.click(); return t; })()`,
        userGesture: true,
        returnByValue: true,
      }).catch(() => ({ result: {} }));
      if (result?.value) presses.push(result.value);
      await new Promise((r) => setTimeout(r, 150));
    }
  })();

  const meta = () => JSON.parse(fs.readFileSync(path.join(dir, "passkey.json"), "utf8"));
  const restartWallet = async () => {
    await wallet.close();
    wallet = new PasskeyKeys({ dataDir: dir, openBrowser: false });
    await wallet.bridge.start();
    await page("Page.navigate", { url: wallet.bridge.url });
  };
  const seed = await wallet.register();
  check(seed.type === "mnemonic", `registration created a wallet (${presses.join(" → ")})`);
  const { credentials } = await page("WebAuthn.getCredentials", { authenticatorId });
  const realKey = crypto
    .createPublicKey(crypto.createPrivateKey({ key: Buffer.from(credentials[0].privateKey, "base64"), format: "der", type: "pkcs8" }))
    .export({ format: "der", type: "spki" })
    .toString("base64");
  check(JSON.stringify(meta().publicKeys) === JSON.stringify([realKey]) && meta().publicKeyAlg === -7, "registration recorded the passkey's public key");

  presses.length = 0;
  check(JSON.stringify(await wallet.unlock()) === JSON.stringify(seed), "unlock derived the registered wallet");

  // A wallet from before the unlock commitment: the next grouped unlock records it.
  const { walletCheck, ...older } = meta();
  fs.writeFileSync(path.join(dir, "passkey.json"), JSON.stringify(older));
  await restartWallet();
  presses.length = 0;
  check(JSON.stringify(await wallet.unlock()) === JSON.stringify(seed), `an older wallet unlocked (${presses.join(" → ")})`);
  check(meta().walletCheck === walletCheck, "and its commitment was recorded");

  await wallet.approve({ title: "Approve payment", rows: [{ label: "Amount", value: "5,000 sats" }], action: "Approve with passkey", tone: "pay" });
  check(true, "an approval from the page verified: same PRF approval key as enrolled, signature checked against the recorded key");

  // An older wallet: prove the committed seed before enrolling its missing key.
  fs.writeFileSync(path.join(dir, "passkey.json"), JSON.stringify({ ...meta(), publicKeys: undefined, publicKeyAlg: undefined }));
  await restartWallet();
  await wallet.unlock();
  await wallet.approve({ title: "Approve payment", rows: [{ label: "Amount", value: "1 sat" }], action: "Approve with passkey", tone: "pay" });
  check(meta().publicKeys.includes(realKey), `the migrated key verifies approvals (${meta().publicKeys.length} candidates)`);
  await wallet.approve({ title: "Raise spending limits?", action: "Approve with passkey" });
  check(JSON.stringify(meta().publicKeys) === JSON.stringify([realKey]), "the second approval narrowed it to the real key");

  // Native derivation (WDK wallets): plain WebAuthn on the same page, no Breez module involved.
  const nativeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-e2e-native-"));
  await wallet.close();
  wallet = new PasskeyKeys({ dataDir: nativeDir, openBrowser: false, derivation: "native" });
  await wallet.bridge.start();
  await page("Page.navigate", { url: wallet.bridge.url });
  presses.length = 0;
  const nativeSeed = await wallet.register();
  const nativeMeta = JSON.parse(fs.readFileSync(path.join(nativeDir, "passkey.json"), "utf8"));
  check(nativeSeed.type === "mnemonic" && nativeSeed.mnemonic.split(" ").length === 24 && nativeMeta.derivation === "native", `native registration made a 24-word wallet (${presses.join(" → ")})`);
  const nativeCreds = (await page("WebAuthn.getCredentials", { authenticatorId })).credentials;
  const nativeKey = crypto
    .createPublicKey(crypto.createPrivateKey({ key: Buffer.from(nativeCreds.at(-1).privateKey, "base64"), format: "der", type: "pkcs8" }))
    .export({ format: "der", type: "spki" })
    .toString("base64");
  check(nativeMeta.publicKeys?.includes(nativeKey), "and recorded the passkey's public key");
  await wallet.close();
  wallet = new PasskeyKeys({ dataDir: nativeDir, openBrowser: false });
  await wallet.bridge.start();
  await page("Page.navigate", { url: wallet.bridge.url });
  presses.length = 0;
  check(JSON.stringify(await wallet.unlock()) === JSON.stringify(nativeSeed), `native unlock re-derived the same wallet in one ceremony (${presses.join(" → ")})`);
  await wallet.approve({ title: "Approve payment", rows: [{ label: "Amount", value: "2,000 sats" }], action: "Approve with passkey", tone: "pay" });
  check(true, "a native wallet's approval verified (PRF approval key + signature)");
  fs.rmSync(nativeDir, { recursive: true, force: true });

  // Mnemonic wallets: the same page asks for the passphrase instead of a passkey.
  const phraseDir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-e2e-phrase-"));
  const words = createSeed(phraseDir, "correct horse battery staple");
  const phrases = new PassphraseKeys({ dataDir: phraseDir, openBrowser: false });
  await phrases.bridge.start();
  let typing = "correct horse battery staple";
  const tab = await cdp.send("Target.createTarget", { url: phrases.bridge.url });
  const tabSession = (await cdp.send("Target.attachToTarget", { targetId: tab.targetId, flatten: true })).sessionId;
  await cdp.send("Runtime.enable", {}, tabSession);
  void (async () => {
    while (!stop) {
      await cdp
        .send(
          "Runtime.evaluate",
          {
            expression: `(() => { const f = document.querySelector("#view input.secret"); const b = document.querySelector("#view button.btn-ink, #view button.btn-primary"); if (!f || !b || b.disabled) return; f.value = ${JSON.stringify(typing)}; b.click(); })()`,
            userGesture: true,
          },
          tabSession,
        )
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
    }
  })();
  check((await phrases.unlock()) === words, "a mnemonic wallet unlocked with the passphrase typed on the page");
  await phrases.approve({ title: "Approve payment", rows: [{ label: "Amount", value: "1,000 sats" }], action: "Approve", tone: "pay" });
  check(true, "and approved a payment with it");
  typing = "a wrong guess";
  const refused = await phrases.approve({ title: "Approve payment", action: "Approve", tone: "pay" }).then(() => false, (e: Error) => /Wrong passphrase/.test(e.message));
  check(refused, "a wrong passphrase was refused");
  const foot = await cdp.send("Runtime.evaluate", { expression: `document.querySelector(".foot").textContent`, returnByValue: true }, tabSession);
  check(/wallet passphrase/.test(foot.result.value), "the page says approvals use the wallet passphrase");
  await phrases.close();
  fs.rmSync(phraseDir, { recursive: true, force: true });

  const errors = cdp.events.filter((e) => e.method === "Runtime.exceptionThrown");
  check(errors.length === 0, `no exceptions on the pages${errors.length ? `: ${JSON.stringify(errors[0])}` : ""}`);
  cdp.close();
  console.log("\nAll passkey page checks passed.");
} finally {
  stop = true;
  const exited = new Promise((resolve) => chrome.once("exit", resolve));
  chrome.kill();
  await exited;
  await wallet.close();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(0);
