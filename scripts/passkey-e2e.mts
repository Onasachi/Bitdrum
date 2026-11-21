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
  readonly events: Array<{ method: string; params: any; sessionId?: string }> = [];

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
  let pressing = true;
  void (async () => {
    while (!stop) {
      if (!pressing) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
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
    .createPublicKey(crypto.createPrivateKey({ key: Buffer.from(nativeCreds.find((c: { credentialId: string }) => Buffer.from(c.credentialId, "base64").toString("base64url") === nativeMeta.credentialId).privateKey, "base64"), format: "der", type: "pkcs8" }))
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

  // The recovery phrase page: worked out in this browser, sent nowhere, and only ever this wallet's words.
  await page("Page.bringToFront");
  await page("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page("Network.enable");
  const evaluate = async (expression: string) =>
    (await page("Runtime.evaluate", { expression, userGesture: true, returnByValue: true, awaitPromise: true })).result.value;
  const until = async (expression: string, what: string) => {
    for (let i = 0; i < 300; i++) {
      if (await evaluate(expression).catch(() => false)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`FAILED: timed out waiting for ${what}. Page says: ${await evaluate(`document.querySelector("#view").innerText`)}`);
  };
  const tapButton = (label: string) =>
    evaluate(`(() => { const b = [...document.querySelectorAll("#view button")].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true; })()`);
  const shownWords = () => evaluate(`[...document.querySelectorAll("ol.words li")].map((x) => x.textContent).join(" ")`) as Promise<string>;
  const heading = () => evaluate(`document.querySelector("#view h1").textContent`) as Promise<string>;
  const dirs: string[] = [];
  /** A wallet whose passkey is the only one on the authenticator, so the page's open passkey prompt picks it. */
  const freshWallet = async (opts: { label?: string; derivation?: "native" } = {}) => {
    await page("WebAuthn.clearCredentials", { authenticatorId });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-e2e-recovery-"));
    dirs.push(dataDir);
    const keys = new PasskeyKeys({ dataDir, openBrowser: false, ...opts });
    await keys.bridge.start();
    pressing = true;
    await page("Page.navigate", { url: keys.bridge.url });
    const madeSeed = await keys.register();
    pressing = false;
    await new Promise((r) => setTimeout(r, 200));
    await keys.close();
    const reopened = new PasskeyKeys({ dataDir, openBrowser: false, ...(opts.derivation ? { derivation: opts.derivation } : {}) });
    await reopened.bridge.start();
    const file = path.join(dataDir, "passkey.json");
    return { keys: reopened, phrase: (madeSeed as { mnemonic: string }).mnemonic, file, record: () => JSON.parse(fs.readFileSync(file, "utf8")) };
  };
  const openRecovery = async (keys: PasskeyKeys) => {
    await page("Page.navigate", { url: `${keys.bridge.origin}/recovery` });
    await until(`[...document.querySelectorAll("#view button")].some((b) => b.textContent === "Show my recovery phrase")`, "the recovery page");
  };

  const plain = await freshWallet();
  await openRecovery(plain.keys);
  const before = cdp.events.length;
  await tapButton("Show my recovery phrase");
  await until(`!!document.querySelector("ol.words")`, "the words");
  check((await shownWords()) === plain.phrase, "the recovery page showed exactly this wallet's 12 words");
  check(/Checked/.test(await evaluate(`document.querySelector("#view").innerText`)), "and says it checked them against the wallet's record");
  // This tab only: the earlier passphrase tab is still polling its own closed server.
  const sent = cdp.events.slice(before).filter((e) => e.sessionId === sessionId && e.method === "Network.requestWillBeSent").map((e) => e.params.request);
  // Fonts and the icon load when first needed: fixed files, with nothing in their address.
  const data = sent.filter((r) => !(r.method === "GET" && !r.postData && /^\/assets\/[\w.-]+$/.test(new URL(r.url).pathname) && !new URL(r.url).search));
  check(
    data.length === 1 && data[0].method === "GET" && !data[0].postData && data[0].url === `${plain.keys.bridge.origin}/recovery/record?credential=${plain.record().credentialId}`,
    "revealing them sent one request, carrying only the public passkey id",
  );
  await tapButton("I've written them down");
  await until(`document.querySelectorAll("input.field").length === 2`, "the copy check");
  await evaluate(`(() => { for (const f of document.querySelectorAll("input.field")) f.value = "wrong"; })()`);
  await tapButton("Confirm");
  check((await heading()) === "Check your copy", "a wrong copy isn't accepted");
  const list = plain.phrase.split(" ");
  await evaluate(`(() => { const words = ${JSON.stringify(list)}; for (const f of document.querySelectorAll("input.field")) f.value = words[Number(/\\d+/.exec(f.placeholder)[0]) - 1]; })()`);
  await tapButton("Confirm");
  check((await heading()) === "You're backed up", "the right copy finishes the backup");
  check(!(await evaluate(`document.body.innerText`) as string).includes(plain.phrase), "and the words are off the page");
  await plain.keys.close();

  // The first wallets were labelled "LightPay": the default label would derive a different, empty wallet.
  const oldLabel = await freshWallet({ label: "LightPay" });
  await openRecovery(oldLabel.keys);
  await tapButton("Show my recovery phrase");
  await until(`document.querySelector("#view h1").textContent === "One more check"`, "the second check for an older wallet");
  check((await shownWords()) === "", "an older wallet's default-label words were never shown");
  await tapButton("Continue with passkey");
  await until(`!!document.querySelector("ol.words")`, "the older wallet's words");
  check((await shownWords()) === oldLabel.phrase, "an older wallet showed its own words");
  await oldLabel.keys.close();

  const native = await freshWallet({ derivation: "native" });
  await openRecovery(native.keys);
  await tapButton("Show my recovery phrase");
  await until(`!!document.querySelector("ol.words")`, "the native wallet's words");
  check((await shownWords()) === native.phrase && native.phrase.split(" ").length === 24, "a native wallet showed its 24 words");
  await native.keys.close();

  const mismatch = await freshWallet();
  fs.writeFileSync(mismatch.file, JSON.stringify({ ...mismatch.record(), walletCheck: "00".repeat(32) }));
  await openRecovery(mismatch.keys);
  await tapButton("Show my recovery phrase");
  await until(`document.querySelector("#view h1").textContent === "Not shown"`, "the refusal");
  check((await shownWords()) === "" && !(await evaluate(`document.body.innerText`) as string).includes(mismatch.phrase), "words that don't match the wallet's record are refused");
  await mismatch.keys.close();

  const noRecord = await freshWallet();
  fs.rmSync(noRecord.file);
  await openRecovery(noRecord.keys);
  await tapButton("Show my recovery phrase");
  await until(`!!document.querySelector("ol.words")`, "the words of a passkey with no record");
  check((await shownWords()) === noRecord.phrase, "a passkey the server lost still gets its words back");
  check(/no record/.test(await evaluate(`document.querySelector("#view").innerText`)), "and the page says it couldn't double-check");
  await noRecord.keys.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  pressing = true;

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
