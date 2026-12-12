import crypto from "node:crypto";
import { UserError, errorMessage, replacedError } from "../errors.js";
import { SENDER_FORM_MS, checkNairaSender, type NairaSender } from "../naira-sender.js";
import { PasskeyBridge, type PageReply, type Prompt } from "../passkey/bridge.js";
import { loadSeed } from "./seed.js";

/**
 * Mnemonic-mode keys with no stored passphrase (audit C2). In the
 * environment or a config file, an agent that can read this machine's files
 * could read the passphrase and decrypt the wallet. Instead the human types
 * it into the local Bitdrum page: once to unlock, and again for each
 * approval, checked against a verifier kept only in memory (the encrypted
 * file on disk could be swapped).
 */
export class PassphraseKeys {
  readonly bridge: PasskeyBridge;
  private verifier?: { salt: Buffer; hash: Buffer };
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: { dataDir: string; openBrowser?: boolean; log?: (msg: string) => void }) {
    this.bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum", openBrowser: opts.openBrowser, factor: "passphrase", log: opts.log });
  }

  /** Asks for the passphrase and returns the decrypted 12 words. */
  async unlock(): Promise<string> {
    const passphrase = await this.ask({
      title: "Unlock your Bitdrum wallet",
      detail: ["Your agent asked to use your payments wallet. Type the passphrase that encrypts it; Bitdrum keeps it only in memory while the wallet is open."],
      action: "Unlock",
    });
    let mnemonic: string;
    try {
      mnemonic = loadSeed(this.opts.dataDir, passphrase);
    } catch {
      throw new UserError("That passphrase didn't unlock the wallet. Nothing was unlocked; try again.");
    }
    const salt = crypto.randomBytes(16);
    this.verifier = { salt, hash: crypto.scryptSync(passphrase, salt, 32) };
    return mnemonic;
  }

  /** Asks the human to approve `prompt` by typing their passphrase again. */
  async approve(prompt: Prompt): Promise<void> {
    const verifier = this.verifier;
    if (!verifier) throw new UserError("The wallet is locked. Unlock it first, then approve.");
    let passphrase: string;
    try {
      passphrase = await this.ask({ ...prompt, detail: [...(prompt.detail ?? []), "Type your wallet passphrase to approve."] });
    } catch (err) {
      if (err instanceof Error && err.name === "PasskeyUserCancelledError") throw new UserError("The human declined in the approval prompt.");
      const replaced = replacedError(err);
      if (replaced) throw replaced;
      if (err instanceof UserError) throw err;
      throw new UserError(`Approval didn't complete: ${errorMessage(err)}`);
    }
    if (!crypto.timingSafeEqual(crypto.scryptSync(passphrase, verifier.salt, 32), verifier.hash)) {
      throw new UserError("Wrong passphrase. Nothing was approved.");
    }
  }

  /**
   * Shows the form for a Naira payout's sender, confirmed with the passphrase.
   * A wrong passphrase ends the form, so its link can't be used to keep guessing.
   */
  async collectSender(prompt: Prompt, accept: (details: NairaSender) => Promise<string | undefined>): Promise<void> {
    const verifier = this.verifier;
    if (!verifier) throw new UserError("The wallet is locked. Unlock it first.");
    const review = async (raw: unknown) => {
      const { details, passphrase } = (raw ?? {}) as { details?: unknown; passphrase?: unknown };
      let clean: NairaSender;
      try {
        clean = checkNairaSender(details);
      } catch (err) {
        if (err instanceof UserError) return err.message;
        throw err;
      }
      if (typeof passphrase !== "string" || !crypto.timingSafeEqual(crypto.scryptSync(passphrase, verifier.salt, 32), verifier.hash)) {
        throw new UserError("Wrong passphrase. Nothing was saved.");
      }
      return accept(clean);
    };
    try {
      await this.bridge.call("senderDetails", [], prompt, { timeoutMs: SENDER_FORM_MS, review });
    } catch (err) {
      if (err instanceof UserError) throw err;
      if (err instanceof Error && err.name === "PasskeyUserCancelledError") throw new UserError("The human closed the form. Nothing was saved.");
      throw new UserError(`The details form didn't complete: ${errorMessage(err)}`);
    }
  }

  /** Leads the human to Busha's ID check. Its link goes only to the page that gave the right passphrase. */
  async openIdentityCheck(prompt: Prompt, page: () => Promise<PageReply | string>): Promise<void> {
    const verifier = this.verifier;
    if (!verifier) throw new UserError("The wallet is locked. Unlock it first.");
    const review = async (raw: unknown) => {
      const { passphrase } = (raw ?? {}) as { passphrase?: unknown };
      if (typeof passphrase !== "string" || !crypto.timingSafeEqual(crypto.scryptSync(passphrase, verifier.salt, 32), verifier.hash)) {
        throw new UserError("Wrong passphrase. Nothing was sent.");
      }
      return page();
    };
    try {
      await this.bridge.call("identityCheck", [], prompt, { timeoutMs: SENDER_FORM_MS, review });
    } catch (err) {
      if (err instanceof UserError) throw err;
      if (err instanceof Error && err.name === "PasskeyUserCancelledError") throw new UserError("The human closed the ID check prompt. Nothing was sent.");
      throw new UserError(`The ID check prompt didn't complete: ${errorMessage(err)}`);
    }
  }

  /** One prompt at a time, like passkey ceremonies. */
  private ask(prompt: Prompt): Promise<string> {
    const run = this.turn.then(async () => {
      const value = await this.bridge.call<unknown>("passphrase", [], prompt);
      if (typeof value !== "string" || value.length === 0) throw new UserError("No passphrase was entered.");
      return value;
    });
    this.turn = run.catch(() => {});
    return run;
  }

  async close(): Promise<void> {
    this.verifier = undefined;
    await this.bridge.stop();
  }
}
