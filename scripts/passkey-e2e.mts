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
import { loadConfig } from "../src/config.ts";
import { PasskeyBridge } from "../src/passkey/bridge.ts";
import { PasskeyKeys } from "../src/passkey/index.ts";
import type { NairaSender } from "../src/naira-sender.ts";
import { createRuntime } from "../src/runtime.ts";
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

  // Self-custody: one passkey tap approves and lets the page derive the keys; the server learns only
  // proven addresses, and the page signs what the approval allows and nothing else.
  {
    const { deriveWalletKeys } = await import("../src/signer/keys.js");
    const { evmTxToJson } = await import("../src/signer/sign.js");
    const { Interface, Transaction, getAddress } = await import("ethers");
    const words = (seed as { mnemonic: string }).mnemonic;
    const expected = deriveWalletKeys(words);
    const usdt = getAddress("0x55d398326f99059fF775485246999027B3197955");
    const payee = getAddress("0x1111111111111111111111111111111111111111");
    const erc20 = new Interface(["function transfer(address,uint256)"]);
    const tx = (to: string, units: bigint) =>
      evmTxToJson({ type: 2, chainId: 56, nonce: 0, to: usdt, value: 0n, data: erc20.encodeFunctionData("transfer", [to, units]), gasLimit: 65_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n });
    const plan = {
      id: "e2e_pay",
      expiresAt: Date.now() + 600_000,
      spends: [{ chainId: 56, token: usdt, to: { address: payee }, maxUnits: (10n ** 18n).toString() }],
      swaps: [],
      gas: [{ chainId: 56, asset: "native" as const, maxUnits: (10n ** 15n).toString() }],
      tron: [],
      proofs: false,
    };
    const group = crypto.randomUUID();
    presses.length = 0;
    const addresses = await wallet.approveCustody({ title: "Pay 1 USDT", rows: [{ label: "To", value: payee }], action: "Approve with passkey", tone: "pay" }, group, plan);
    check(addresses.evm === expected.evm.address && addresses.tron === expected.tron.address, `a self-custodial approval proved the wallet's own addresses, without its key (${presses.join(" → ")})`);
    const raw = await wallet.pageSigner.sign(group, { kind: "evm", planId: plan.id, tx: tx(payee, 10n ** 18n) });
    check(Transaction.from(raw).from === expected.evm.address, "the page signed the approved payment with keys only it holds");
    const refused = await wallet.pageSigner
      .sign(group, { kind: "evm", planId: plan.id, tx: tx(getAddress("0x2222222222222222222222222222222222222222"), 1n) })
      .then(() => false, (e: Error) => /someone you didn't approve/.test(e.message));
    check(refused, "the page refused a payment outside what was approved");
    wallet.bridge.release(group);
  }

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
  const freshWallet = async (opts: { label?: string; derivation?: "native"; keepOthers?: boolean } = {}) => {
    const { keepOthers, ...keyOpts } = opts;
    if (!keepOthers) await page("WebAuthn.clearCredentials", { authenticatorId });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-e2e-recovery-"));
    dirs.push(dataDir);
    const keys = new PasskeyKeys({ dataDir, openBrowser: false, ...keyOpts });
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
  const openRecovery = async (keys: PasskeyKeys, fragment = "") => {
    // Same-document navigation wouldn't reload the page: go through a blank one so each visit starts clean.
    await page("Page.navigate", { url: "about:blank" });
    await page("Page.navigate", { url: `${keys.bridge.origin}/recovery${fragment}` });
    await until(`[...document.querySelectorAll("#view button")].some((b) => b.textContent === "Show my recovery phrase") && ticket !== null`, "the recovery page");
  };

  // An older tab holds the prompt: the page the human just opened shows it, and the old one can't answer.
  const tabsWallet = await freshWallet();
  pressing = true;
  await page("Page.navigate", { url: tabsWallet.keys.bridge.url });
  await tabsWallet.keys.unlock();
  pressing = false;
  await new Promise((r) => setTimeout(r, 300));
  const prompted = tabsWallet.keys.approve({ title: "Send Naira to this bank account?", rows: [{ label: "You send", value: "200 cNGN" }], action: "Approve with passkey", tone: "pay" });
  prompted.catch(() => {});
  await until(`document.querySelector("#view h1").textContent === "Send Naira to this bank account?"`, "the prompt in the first tab");
  const second = await cdp.send("Target.createTarget", { url: tabsWallet.keys.bridge.url });
  const secondSession = (await cdp.send("Target.attachToTarget", { targetId: second.targetId, flatten: true })).sessionId;
  await cdp.send("Runtime.enable", {}, secondSession);
  const inSecond = async (expression: string) => (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, userGesture: true }, secondSession)).result.value;
  for (let i = 0; i < 200 && (await inSecond(`document.querySelector("#view h1")?.textContent`)) !== "Send Naira to this bank account?"; i++) await new Promise((r) => setTimeout(r, 50));
  check((await inSecond(`document.querySelector("#view h1").textContent`)) === "Send Naira to this bank account?", "a newly opened tab shows a prompt an older tab was holding, instead of Ready");
  await tapButton("Approve with passkey");
  await until(`document.querySelector("#view h1").textContent === "This prompt has ended"`, "the old tab's notice");
  check(true, "the older tab says the prompt moved instead of claiming it was approved");
  // Virtual authenticators belong to one tab, so the new tab answers this one by declining.
  await inSecond(`[...document.querySelectorAll("#view button")].find((b) => b.textContent === "Decline").click()`);
  check(await prompted.then(() => false, (e: Error) => /declined/.test(e.message)), "the new tab's answer is the one that counts");
  await page("Page.navigate", { url: "about:blank" });
  await new Promise((r) => setTimeout(r, 400));
  const movedApproval = tabsWallet.keys.approve({ title: "Second prompt", action: "Approve with passkey", tone: "pay" });
  for (let i = 0; i < 200 && (await inSecond(`document.querySelector("#view h1")?.textContent`)) !== "Second prompt"; i++) await new Promise((r) => setTimeout(r, 50));
  await page("Page.navigate", { url: tabsWallet.keys.bridge.url });
  await until(`document.querySelector("#view h1")?.textContent === "Second prompt"`, "the prompt in the reopened tab");
  await tapButton("Approve with passkey");
  await movedApproval;
  check(true, "a prompt that moved tabs is approved with the real passkey");
  await cdp.send("Target.closeTarget", { targetId: second.targetId });
  await page("Page.bringToFront");
  await tabsWallet.keys.close();

  // The sender's details for a Naira payout: typed and signed on the real page, and never part of a job.
  const senderWallet = await freshWallet();
  pressing = true;
  await page("Page.navigate", { url: senderWallet.keys.bridge.url });
  await senderWallet.keys.unlock();
  pressing = false;
  await new Promise((r) => setTimeout(r, 300));
  const accepted: NairaSender[] = [];
  const beforeForm = cdp.events.length;
  const senderForm = senderWallet.keys.collectSender(
    { title: "Who is sending this payout?", detail: ["Busha needs this once."], action: "Save with passkey", tone: "pay" },
    async (d) => {
      accepted.push(d);
      return accepted.length === 1 ? "Busha wants a different postal code." : undefined;
    },
  );
  const fill = (values: Record<string, string>) =>
    evaluate(`(() => { for (const [k, v] of Object.entries(${JSON.stringify(values)})) document.querySelector('form.sender input[name="' + k + '"]').value = v; })()`);
  const onCheckScreen = `document.querySelector("#view h1").textContent === "Check your details"`;
  await until(`!!document.querySelector("form.sender")`, "the sender form");
  await page("Page.reload");
  await until(`!!document.querySelector("form.sender")`, "the sender form after a reload");
  check(senderWallet.keys.bridge.busy, "reloading the page brings the unfinished form back");
  await tapButton("Continue");
  check((await heading()) === "Who is sending this payout?", "the form won't continue while it's empty");
  await fill({ firstName: "  Adaeze ", lastName: "O'Neill-Obi", email: "adaeze@example.com", phone: "0801 234 5678", birthDate: "1990-02-14", line1: "12  Marina Road", line2: "", city: "Lagos", state: "Lagos", postalCode: "101233" });
  await tapButton("Continue");
  check((await heading()) === "Who is sending this payout?", "or without accepting Busha's terms");
  await evaluate(`document.querySelector('form.sender input[type="checkbox"]').click()`);
  await tapButton("Continue");
  await until(onCheckScreen, "the check screen");
  const checkText = (await evaluate(`document.querySelector("#view").innerText`)) as string;
  check(["Adaeze O'Neill-Obi", "+2348012345678", "14-02-1990", "12 Marina Road, Lagos, Lagos, 101233"].every((v) => checkText.includes(v)), "the check screen shows the cleaned-up values to confirm");

  // How a browser reports Face ID being cancelled. Chrome's virtual authenticator can't recover from a real failed check.
  await evaluate(`(() => { const c = navigator.credentials; c.get = () => { delete c.get; return Promise.reject(new DOMException("cancelled", "NotAllowedError")); }; })()`);
  await tapButton("Save with passkey");
  await until(`(document.querySelector("#view .status.err")?.textContent ?? "").includes("cancelled")`, "the cancelled passkey message");
  check(accepted.length === 0 && (await evaluate(onCheckScreen)), "a cancelled passkey prompt sends nothing and loses nothing");

  await tapButton("Save with passkey");
  await until(`(document.querySelector("#view .status.err")?.textContent ?? "").includes("different postal code")`, "Busha's message on the form");
  check((await evaluate(`document.querySelector('form.sender input[name="email"]').value`)) === "adaeze@example.com", "Busha's refusal comes back to the form with everything still filled in");
  await fill({ postalCode: "100001" });
  await tapButton("Continue");
  await until(onCheckScreen, "the check screen again");
  await tapButton("Save with passkey");
  await until(`document.querySelector("#view h1").textContent === "Details saved"`, "the saved screen");
  await senderForm;
  check(
    JSON.stringify(accepted.at(-1)) ===
      JSON.stringify({ firstName: "Adaeze", lastName: "O'Neill-Obi", email: "adaeze@example.com", phone: "+2348012345678", birthDate: "14-02-1990", line1: "12 Marina Road", line2: "", city: "Lagos", state: "Lagos", postalCode: "100001", acceptedTerms: true }),
    "the server verified the page's passkey signature over exactly what was typed",
  );
  const formRequests = cdp.events.slice(beforeForm).filter((e) => e.sessionId === sessionId && e.method === "Network.requestWillBeSent").map((e) => e.params.request);
  const carrying = formRequests.filter((r) => (r.url + (r.postData ?? "")).includes("adaeze@example.com"));
  check(carrying.length === 2 && carrying.every((r) => r.url === `${senderWallet.keys.bridge.origin}/api/result` && r.method === "POST"), "the details left the page only in its two signed answers to Bitdrum");
  await senderWallet.keys.close();

  // The way to Busha's ID check, through the real server's wiring: the link reaches the page only in reply to the passkey, as a real link to tap.
  const idWallet = await freshWallet();
  await idWallet.keys.close();
  const idHome = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-e2e-identity-"));
  dirs.push(idHome);
  fs.mkdirSync(path.join(idHome, "regtest"), { recursive: true });
  fs.copyFileSync(idWallet.file, path.join(idHome, "regtest", "passkey.json"));
  const idRuntime = await createRuntime(loadConfig({ BITDRUM_HOME: idHome, BITDRUM_NETWORK: "regtest", BITDRUM_DESKTOP_NOTIFY: "0" }), { openBrowser: false });
  const KYC_LINK = "https://in.sumsub.com/websdk/p/e2e-session-token";
  let linkAsks = 0;
  // Only the wallet is a stand-in: the tool's service, the runtime's wiring, the page and the passkey are real.
  idRuntime.session.get = (async () => ({
    nairaPayouts: {
      senderRegistered: async () => true,
      identityState: async () => "unverified",
      identityPage: async () => (++linkAsks === 1 ? "Textile is busy right now. Try again in a minute." : { open: KYC_LINK, notes: ["The photo was blurry."] }),
    },
  })) as never;
  pressing = true;
  await page("Page.navigate", { url: idRuntime.passkeys!.bridge.url });
  await idRuntime.passkeys!.unlock();
  pressing = false;
  await new Promise((r) => setTimeout(r, 300));
  const beforeIdCheck = cdp.events.length;
  const idCheck = idRuntime.service.nairaVerifyIdentity();
  const onIdPrompt = `document.querySelector("#view h1")?.textContent === "Verify your identity with Busha"`;
  await until(onIdPrompt, "the ID check prompt");
  await page("Page.reload");
  await until(onIdPrompt, "the ID check prompt after a reload");
  check(idRuntime.passkeys!.bridge.busy, "reloading the page brings the ID check back");
  check(!String(await evaluate(`document.documentElement.outerHTML`)).includes("e2e-session-token"), "the page has no link before the passkey");
  await evaluate(`(() => { const c = navigator.credentials; c.get = () => { delete c.get; return Promise.reject(new DOMException("cancelled", "NotAllowedError")); }; })()`);
  await tapButton("Continue with passkey");
  await until(`(document.querySelector("#view .status.err")?.textContent ?? "").includes("cancelled")`, "the cancelled passkey message");
  check(linkAsks === 0, "a cancelled passkey prompt asks Textile for nothing");
  await tapButton("Continue with passkey");
  await until(`(document.querySelector("#view .status.err")?.textContent ?? "").includes("busy")`, "Textile's busy message");
  await tapButton("Continue with passkey");
  await until(`!!document.querySelector("#view a.btn-primary")`, "the link to Busha's page");
  const idAnswer = (await idCheck) as { status?: string };
  check(idAnswer.status === "opened" && !JSON.stringify(idAnswer).includes("e2e-session-token"), "the agent learns the prompt was answered and never sees the link");
  const shownLink = (await evaluate(`(() => { const a = document.querySelector("#view a.btn-primary"); return { href: a.href, rel: a.rel, target: a.target, text: document.querySelector("#view").innerText }; })()`)) as { href: string; rel: string; target: string; text: string };
  check(shownLink.href === KYC_LINK && shownLink.target === "_blank" && /noopener/.test(shownLink.rel) && /noreferrer/.test(shownLink.rel), "the signed answer gets a real link that opens apart from this page");
  check(shownLink.text.includes("in.sumsub.com") && shownLink.text.includes("The photo was blurry."), "the page names the site and Busha's last answer");
  const idRequests = cdp.events.slice(beforeIdCheck).filter((e) => e.sessionId === sessionId && e.method === "Network.requestWillBeSent").map((e) => e.params.request);
  check(!idRequests.some((r) => r.url.includes("sumsub")), "nothing goes to Busha's page until the human taps the link");
  await new Promise((r) => setTimeout(r, 21_000)); // past one idle poll
  check(!!(await evaluate(`!!document.querySelector("#view a.btn-primary")`)), "the link stays on screen instead of going back to Ready");
  await idRuntime.close();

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
  const posted = data[0]?.postData ? JSON.parse(data[0].postData) : {};
  check(
    data.length === 1 && data[0].url === `${plain.keys.bridge.origin}/recovery/record` && Object.keys(posted).sort().join() === "authenticatorData,challenge,clientDataJSON,credentialId,signature",
    "revealing them sent one request: the passkey's signature, with no PRF output or words",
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
  const finishing = (await evaluate(`[...document.querySelectorAll("#view button")].map((b) => b.textContent).join("|")`)) as string;
  check(finishing === "Back to Bitdrum|Show the words again", "finishing offers the way back, and the words again only on request, never a fresh backup");
  const savedNote = JSON.parse((await evaluate(`sessionStorage.getItem("bd_recovery_saved")`)) as string);
  check(savedNote.credentialId === plain.record().credentialId && savedNote.checked === true && Object.keys(savedNote).length === 2, "and leaves the page that sent it only the passkey's id and that the copy was checked");
  await plain.keys.close();

  // The first wallets were labelled "LightPay": the default label would derive a different, empty wallet.
  const oldLabel = await freshWallet({ label: "LightPay" });
  await openRecovery(oldLabel.keys);
  await tapButton("Show my recovery phrase");
  await until(`!!document.querySelector("ol.words")`, "the older wallet's words");
  check((await shownWords()) === oldLabel.phrase, "a wallet from before the rename showed its own words, in one passkey prompt");
  check(/Checked/.test(await evaluate(`document.querySelector("#view").innerText`)), "and they were checked against its record");
  await oldLabel.keys.close();

  // A label the page didn't ask for up front takes one more prompt, and shows nothing until it has it.
  const otherLabel = await freshWallet({ label: "Custom" });
  await openRecovery(otherLabel.keys);
  await tapButton("Show my recovery phrase");
  await until(`document.querySelector("#view h1").textContent === "One more check"`, "the second check");
  check((await shownWords()) === "", "another label's words wait for a second check");
  await tapButton("Continue with passkey");
  await until(`!!document.querySelector("ol.words")`, "the custom label's words");
  check((await shownWords()) === otherLabel.phrase, "and are then that wallet's");
  await otherLabel.keys.close();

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

  // A passkey the server lost: it could be either wallet, so neither is presented as confirmed.
  const noRecord = await freshWallet({ label: "LightPay" });
  const defaultRecord = noRecord.record();
  fs.rmSync(noRecord.file);
  await openRecovery(noRecord.keys);
  await tapButton("Show my recovery phrase");
  await until(`document.querySelector("#view h1").textContent === "Bitdrum has no record of this passkey"`, "the no-record screen");
  check((await shownWords()) === "", "a passkey with no record shows no words until asked");
  await tapButton("Show the words anyway");
  await until(`!!document.querySelector("ol.words")`, "the words of a passkey with no record");
  const newerGuess = await shownWords();
  check(newerGuess !== noRecord.phrase && /Not confirmed/.test(await evaluate(`document.querySelector("#view").innerText`)) && !/Checked/.test(await evaluate(`document.querySelector("#view").innerText`)), "the unconfirmed words are never called checked");
  await tapButton("Show the other set of words");
  await until(`[...document.querySelectorAll("ol.words li")].map((x) => x.textContent).join(" ") !== ${JSON.stringify(newerGuess)}`, "the older wallet's words");
  check((await shownWords()) === noRecord.phrase, "and a wallet from before the rename can still get its real words");
  void defaultRecord;
  await noRecord.keys.close();

  // Some browsers return only one of the two PRF outputs: the other set then takes one more prompt.
  const oneOutput = await freshWallet({ label: "LightPay" });
  fs.rmSync(oneOutput.file);
  await openRecovery(oneOutput.keys);
  await evaluate(`(() => { const real = PublicKeyCredential.prototype.getClientExtensionResults; PublicKeyCredential.prototype.getClientExtensionResults = function () { const r = real.call(this); if (r.prf?.results) delete r.prf.results.second; return r; }; })()`);
  await tapButton("Show my recovery phrase");
  await until(`document.querySelector("#view h1").textContent === "Bitdrum has no record of this passkey"`, "the no-record screen");
  await tapButton("Show the words anyway");
  await until(`!!document.querySelector("ol.words")`, "the first set");
  await tapButton("Show the other set of words");
  await until(`document.querySelector("#view h1").textContent === "One more check"`, "the extra prompt");
  await tapButton("Continue with passkey");
  await until(`!!document.querySelector("ol.words")`, "the other set");
  check((await shownWords()) === oneOutput.phrase, "a browser that returns one PRF output still reaches the older wallet's words");
  await oneOutput.keys.close();

  // Sent from one wallet's backup step, the page asks for that wallet's passkey even if the device has another.
  const walletA = await freshWallet();
  await walletA.keys.close();
  const walletB = await freshWallet({ keepOthers: true });
  fs.copyFileSync(walletA.file, walletB.file);
  await openRecovery(walletB.keys, `#c=${walletA.record().credentialId}`);
  await tapButton("Show my recovery phrase");
  await until(`!!document.querySelector("ol.words")`, "the words for the named passkey");
  check((await shownWords()) === walletA.phrase, "a backup link opens the wallet it was made for, not another passkey on the device");
  await walletB.keys.close();

  // The backup step before a redirect: nothing stays open on the server, and an expired code isn't followed.
  const late = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum", openBrowser: false });
  await late.start();
  await page("Page.navigate", { url: late.url });
  await late.call("redirect", ["http://localhost:1/never"], {
    title: "Connected",
    detail: ["Returning you…"],
    action: "",
    walletReady: true,
    backup: { detail: ["Save it."], action: "Continue", validUntil: Date.now() - 1_000 },
  });
  check(!late.busy, "the backup step leaves no job open on the server");
  await until(`document.querySelector("#view h1").textContent === "Save your recovery phrase"`, "the backup step");
  await tapButton("Continue");
  await until(`document.querySelector("#view h1").textContent === "Connect again"`, "the expired-code screen");
  await new Promise((r) => setTimeout(r, 21_000)); // past one idle poll
  check((await heading()) === "Connect again", "an expired code isn't followed, and the instruction stays on screen");
  await late.stop();

  // The backup step after sign-up, when the recovery page opens in place of it (in-app browsers have no tabs):
  // finishing there goes back, and the sign-up page carries on to the app instead of asking again.
  const signup = await freshWallet();
  const signupId = signup.record().credentialId as string;
  // Any page that loads will do as the app: a real file, so the browser shows it rather than an error page.
  const landed = `${signup.keys.bridge.origin}/assets/favicon.png?back-in-the-app`;
  const finishPrompt = () => ({ title: "Connected", detail: ["Returning you…"], action: "", walletReady: true, backup: { credentialId: signupId, detail: ["Save it."], action: "Continue to Claude", validUntil: Date.now() + 9 * 60_000 } });
  await page("Page.navigate", { url: "about:blank" });
  await page("Page.navigate", { url: signup.keys.bridge.url });
  await signup.keys.bridge.call("redirect", [landed], finishPrompt());
  await until(`document.querySelector("#view h1").textContent === "Save your recovery phrase"`, "the sign-up backup step");
  await evaluate(`(() => { const a = document.querySelector("#view a.btn-primary"); a.target = "_self"; a.click(); return true; })()`);
  await until(`location.pathname === "/recovery" && [...document.querySelectorAll("#view button")].some((b) => b.textContent === "Show my recovery phrase") && ticket !== null`, "the recovery page in the same tab");
  await tapButton("Show my recovery phrase");
  await until(`!!document.querySelector("ol.words")`, "the new wallet's words");
  const signupWords = (await shownWords()).split(" ");
  check(signupWords.join(" ") === signup.phrase, "the recovery page shows the new wallet's own words");
  await tapButton("I've written them down");
  await until(`document.querySelectorAll("input.field").length === 2`, "the copy check");
  await evaluate(`(() => { const words = ${JSON.stringify(signupWords)}; for (const f of document.querySelectorAll("input.field")) f.value = words[Number(/\\d+/.exec(f.placeholder)[0]) - 1]; })()`);
  await tapButton("Confirm");
  await until(`document.querySelector("#view h1").textContent === "You're backed up"`, "the finished backup");
  await tapButton("Back to Bitdrum");
  await until(`location.pathname === "/" && document.querySelector("#view h1")?.textContent === "Recovery phrase saved"`, "the sign-up page again");
  check((await evaluate(`[...document.querySelectorAll("#view button")].map((b) => b.textContent).join("|")`)) === "Continue to Claude", "back on the sign-up page, the words show as saved and Continue leads");
  await tapButton("Continue to Claude");
  await until(`location.href === ${JSON.stringify(landed)}`, "the app's redirect");
  check(await evaluate(`sessionStorage.getItem("bd_resume") === null && sessionStorage.getItem("bd_recovery_saved") === null`), "and it carries on to the app, leaving nothing in the tab");

  // With tabs, the recovery tab tells the sign-up tab, and its Done closes it rather than starting over.
  await page("Page.navigate", { url: "about:blank" });
  await page("Page.navigate", { url: signup.keys.bridge.url });
  await signup.keys.bridge.call("redirect", [landed], finishPrompt());
  await until(`document.querySelector("#view h1").textContent === "Save your recovery phrase"`, "the backup step in the sign-up tab");
  const recoveryTab = await cdp.send("Target.createTarget", { url: `${signup.keys.bridge.origin}/recovery#c=${signupId}` });
  const recoverySession = (await cdp.send("Target.attachToTarget", { targetId: recoveryTab.targetId, flatten: true })).sessionId;
  await cdp.send("Runtime.enable", {}, recoverySession);
  const inRecovery = async (expression: string) => (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, userGesture: true }, recoverySession)).result.value;
  for (let i = 0; i < 200 && !(await inRecovery(`typeof done === "function" && !!document.querySelector("#view h1")`)); i++) await new Promise((r) => setTimeout(r, 50));
  // Virtual authenticators belong to one tab, so this tab goes straight to the end of a backup.
  await inRecovery(`(() => { shownFor = ${JSON.stringify(signupId)}; done(true); return true; })()`);
  await until(`document.querySelector("#view h1")?.textContent === "Recovery phrase saved"`, "the sign-up tab hearing the backup finished");
  check(true, "a finished backup in another tab shows on the sign-up tab, which then leads with Continue");
  const tabButtons = (await inRecovery(`[...document.querySelectorAll("#view button")].map((b) => b.textContent).join("|")`)) as string;
  check(tabButtons === "Done|Show the words again" || tabButtons === "Back to Bitdrum|Show the words again", `the recovery tab ends with a way out, not another backup (${tabButtons})`);
  if (tabButtons.startsWith("Done")) {
    await inRecovery(`[...document.querySelectorAll("#view button")].find((b) => b.textContent === "Done").click()`);
    await new Promise((r) => setTimeout(r, 700));
    const open = ((await cdp.send("Target.getTargets")).targetInfos as Array<{ targetId: string }>).some((t) => t.targetId === recoveryTab.targetId);
    check(!open || (await inRecovery(`document.querySelector("#view h1").textContent`)) === "All set", `Done closes the tab, or says where to go (${open ? "said where to go" : "closed"})`);
    if (open) await cdp.send("Target.closeTarget", { targetId: recoveryTab.targetId });
  } else {
    await cdp.send("Target.closeTarget", { targetId: recoveryTab.targetId });
  }
  await page("Page.bringToFront");
  await signup.keys.close();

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
