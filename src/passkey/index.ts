import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PasskeyClient } from "@breeztech/breez-sdk-spark";
import type { CreatePasskeyOutput, DeriveSeedOptions, DeriveSeedsResult, PrfProvider, Seed } from "breez-types";
import { UserError, errorMessage } from "../errors.js";
import { PasskeyBridge, type Prompt } from "./bridge.js";
import { ES256, acceptablePublicKey, approvalChallenge, checkCeremony, recoverP256Keys, verifySignature, type Assertion, type Expected } from "./webauthn.js";

const META_FILE = "passkey.json";
/** PRF salt for payment approvals. Distinct from the SDK's wallet-derivation salts. */
// Predates the Bitdrum rename. Never change it: enrolled approval keys are derived from it.
const APPROVAL_SALT = "lightpay/payment-approval/v1";
export const DEFAULT_LABEL = "Bitdrum";
const DEFAULT_PROMPT: Prompt = { title: "Unlock your Bitdrum wallet", action: "Continue with passkey" };

interface PasskeyMeta {
  version: 1;
  /** Domain the passkey is bound to. The same passkey on another domain derives a different wallet. */
  rpId: string;
  label: string;
  credentialId: string;
  /** sha256 of the approval PRF output. Lets us check approvals without storing anything secret. */
  approvalKeyHash: string;
  /**
   * Commitment to the wallet seed the passkey derived at registration
   * (`walletCheck`). An unlock answer that derives any other wallet is
   * rejected. Missing on wallets created before it existed; set on their next unlock.
   */
  walletCheck?: string;
  /**
   * The passkey's public key (SPKI DER, base64), to check the signature on
   * every approval (audit M10). Saved at registration; for older wallets,
   * recovered from their first signed approval, which can leave two
   * candidates until the next approval tells them apart.
   */
  publicKeys?: string[];
  /** COSE algorithm of `publicKeys` (-7 ES256, -8 EdDSA, -257 RS256). */
  publicKeyAlg?: number;
  createdAt: string;
}

/** What an approval is checked against. */
type ApprovalRecord = Pick<PasskeyMeta, "approvalKeyHash" | "publicKeys" | "publicKeyAlg">;

type Encoded = unknown;
const encode = (v: unknown): Encoded =>
  v instanceof Uint8Array
    ? { $b64: Buffer.from(v).toString("base64") }
    : Array.isArray(v)
      ? v.map(encode)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)]))
        : v;
const decode = (v: unknown): unknown =>
  v && typeof v === "object" && "$b64" in v
    ? new Uint8Array(Buffer.from((v as { $b64: string }).$b64, "base64"))
    : Array.isArray(v)
      ? v.map(decode)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]))
        : v;

/**
 * `PrfProvider` whose ceremonies run in the browser page behind a
 * `PasskeyBridge`. The SDK calls it without context, so callers set the
 * prompt the human will see with `withPrompt`.
 */
class BridgePrfProvider implements PrfProvider {
  private prompt: Prompt = DEFAULT_PROMPT;
  private group?: string;
  private turn: Promise<unknown> = Promise.resolve();
  /** Public key of the passkey the last registration created, when the browser reported it. */
  private created?: { spki: string; alg: number };

  constructor(private readonly bridge: PasskeyBridge) {}

  /**
   * Runs `fn` with `prompt` shown for its ceremonies. One at a time: the SDK
   * calls back without context, so overlapping runs would mix up prompts.
   * `group` keeps the ceremonies on the page that claims the group's first one.
   */
  withPrompt<T>(prompt: Prompt, fn: () => Promise<T>, group?: string): Promise<T> {
    const run = this.turn.then(async () => {
      this.prompt = prompt;
      this.group = group;
      try {
        return await fn();
      } finally {
        this.prompt = DEFAULT_PROMPT;
        this.group = undefined;
      }
    });
    this.turn = run.catch(() => {});
    return run;
  }

  // Arrow properties: the WASM side invokes these detached from the instance.
  deriveSeeds = async (salts: string[], options?: DeriveSeedOptions): Promise<DeriveSeedsResult> => {
    const res = decode(await this.bridge.call("deriveSeeds", [salts, encode(options ?? {})], this.prompt, { group: this.group })) as DeriveSeedsResult;
    if (!Array.isArray(res?.seeds) || res.seeds.length !== salts.length || !res.seeds.every((x) => x instanceof Uint8Array && x.length === 32)) {
      throw new UserError("The passkey page sent back a malformed answer. Nothing was unlocked.");
    }
    return res;
  };

  createPasskey = async (excludeCredentials: Uint8Array[], salts: string[]): Promise<CreatePasskeyOutput> => {
    const res = decode(await this.bridge.call("createPasskey", [encode(excludeCredentials), salts], this.prompt, { group: this.group })) as CreatePasskeyOutput & {
      publicKey?: Uint8Array;
      publicKeyAlg?: number;
    };
    // The SDK gets exactly what it expects; the public key is ours.
    const { publicKey, publicKeyAlg, ...output } = res;
    const spki = acceptablePublicKey(publicKey, publicKeyAlg);
    this.created = spki ? { spki, alg: publicKeyAlg! } : undefined;
    return output;
  };

  /** The public key of the passkey just registered, if any; reading it clears it. */
  takeCreated(): { spki: string; alg: number } | undefined {
    const created = this.created;
    this.created = undefined;
    return created;
  }

  /**
   * An approval ceremony: the approval key (PRF) and the authenticator's
   * signature over `challenge`. `allow` limits it to known passkeys; empty
   * lets the human pick any passkey for this site.
   */
  async assert(challenge: Uint8Array, allow: Uint8Array[]): Promise<Assertion> {
    const res = decode(
      await this.bridge.call("approve", [encode(challenge), encode(allow), APPROVAL_SALT], this.prompt, { group: this.group }),
    ) as Partial<Assertion>;
    const bytes = (v: unknown) => v instanceof Uint8Array && v.length > 0;
    if (!bytes(res?.prf) || res.prf!.length !== 32 || ![res.credentialId, res.authenticatorData, res.clientDataJSON, res.signature].every(bytes)) {
      throw new UserError("The passkey page sent back a malformed answer. Nothing was approved.");
    }
    return res as Assertion;
  }

  // The page checks real PRF support during the ceremony; asking up front would need a browser round trip.
  isSupported = async (): Promise<boolean> => true;
}

export interface PasskeyKeysOptions {
  dataDir: string;
  /** Public origin serving the passkey page (remote mode). Unset: http://localhost. */
  origin?: string;
  apiKey?: string;
  label?: string;
  openBrowser?: boolean;
  log?: (msg: string) => void;
}

/**
 * Passkey-derived wallet keys (Breez passkey login). Nothing secret is
 * stored: the seed is re-derived from the passkey's PRF output on every unlock.
 */
export class PasskeyKeys {
  readonly bridge: PasskeyBridge;
  private readonly provider: BridgePrfProvider;
  private readonly client: PasskeyClient;

  constructor(private readonly opts: PasskeyKeysOptions) {
    this.bridge = new PasskeyBridge({
      rpName: "Bitdrum",
      userName: opts.label ?? DEFAULT_LABEL,
      openBrowser: opts.openBrowser,
      origin: opts.origin,
      log: opts.log,
    });
    this.provider = new BridgePrfProvider(this.bridge);
    this.client = new PasskeyClient(this.provider, opts.apiKey ?? null, { defaultLabel: opts.label ?? DEFAULT_LABEL });
  }

  static exists(dataDir: string): boolean {
    return fs.existsSync(path.join(dataDir, META_FILE));
  }

  private get metaPath(): string {
    return path.join(this.opts.dataDir, META_FILE);
  }

  get registered(): boolean {
    return fs.existsSync(this.metaPath);
  }

  /** base64url credential id of the registered passkey. */
  get credentialId(): string {
    return this.readMeta().credentialId;
  }

  private readMeta(): PasskeyMeta {
    if (!fs.existsSync(this.metaPath)) throw new Error(`No passkey wallet at ${this.metaPath}. Run \`bitdrum-mcp setup\` first.`);
    const meta = JSON.parse(fs.readFileSync(this.metaPath, "utf8")) as PasskeyMeta;
    if (meta.rpId !== this.bridge.rpId) {
      throw new Error(
        `This wallet's passkey belongs to ${meta.rpId}, but the server now runs at ${this.bridge.rpId}. ` +
          "Passkeys are bound to their domain: serve Bitdrum from the original domain to unlock it.",
      );
    }
    return meta;
  }

  /**
   * Creates a new passkey, derives the wallet from it and enrolls the
   * approval key. `client` names the app the wallet is being connected to.
   */
  async register(client?: string): Promise<Seed> {
    if (fs.existsSync(this.metaPath)) throw new Error(`A passkey wallet already exists at ${this.metaPath}; refusing to overwrite it.`);
    const label = this.opts.label ?? DEFAULT_LABEL;
    const res = await this.provider.withPrompt(
      {
        title: "Create your Bitdrum wallet",
        detail: [
          "Your passkey becomes your wallet key. There is no seed phrase to write down.",
          ...(client ? [`When it's ready, you go back to ${client}, which can then use this wallet.`] : []),
        ],
        action: "Create passkey",
      },
      () => this.client.register({ label }),
    );
    if (!res.credential) throw new Error("The passkey provider returned no credential id.");
    const credentialId = res.credential.credentialId;
    const created = this.provider.takeCreated();
    const approvalKey = await this.deriveApprovalKey(credentialId, {
      title: "Enable payment approvals",
      detail: ["One more passkey check so you can approve your agent's payments here."],
      action: "Continue with passkey",
    });
    fs.mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
    const meta: PasskeyMeta = {
      version: 1,
      rpId: this.bridge.rpId,
      label,
      credentialId: Buffer.from(credentialId).toString("base64url"),
      approvalKeyHash: sha256(approvalKey).toString("hex"),
      walletCheck: walletCheck(res.wallet.seed),
      // Browsers without getPublicKey() leave it out; the first approval recovers it then.
      ...(created ? { publicKeys: [created.spki], publicKeyAlg: created.alg } : {}),
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(this.metaPath, JSON.stringify(meta, null, 2), { mode: 0o600, flag: "wx" });
    return res.wallet.seed;
  }

  /**
   * Re-derives the wallet seed from the registered passkey. Anyone holding
   * the page link can answer the ceremony, so the derived wallet must match
   * the commitment made at registration.
   */
  async unlock(): Promise<Seed> {
    const meta = this.readMeta();
    const prompt = { title: "Unlock your Bitdrum wallet", detail: ["Your agent asked to use your payments wallet."], action: "Unlock with passkey" };
    const signIn = () => this.client.signIn({ label: meta.label, allowCredentials: [credentialBytes(meta)] });
    if (meta.walletCheck) {
      const res = await this.provider.withPrompt(prompt, signIn);
      if (!sameHex(walletCheck(res.wallet.seed), meta.walletCheck)) {
        throw new UserError("Passkey unlock failed: the answer derived a different wallet than this one. Nothing was unlocked.");
      }
      return res.wallet.seed;
    }
    // Older wallets have no commitment yet. This once, the page that answered
    // the unlock must also produce the approval key (a second prompt, which
    // goes only to that page), proving it holds the enrolled passkey. Then
    // the commitment is recorded.
    const group = crypto.randomUUID();
    try {
      const res = await this.provider.withPrompt(prompt, signIn, group);
      const key = await this.deriveApprovalKey(
        credentialBytes(meta),
        { title: "Confirm it's your wallet", detail: ["A one-time check after a Bitdrum update. Use the same passkey."], action: "Continue with passkey" },
        group,
      );
      if (!crypto.timingSafeEqual(sha256(key), Buffer.from(meta.approvalKeyHash, "hex"))) {
        throw new UserError("Passkey unlock failed: the answer didn't come from this wallet's passkey. Nothing was unlocked.");
      }
      this.writeMeta({ ...meta, walletCheck: walletCheck(res.wallet.seed) });
      return res.wallet.seed;
    } finally {
      this.bridge.release(group);
    }
  }

  private writeMeta(meta: PasskeyMeta): void {
    const tmp = `${this.metaPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.metaPath);
  }

  /**
   * Asks the human to approve `prompt` with their passkey. Resolves only if
   * the registered authenticator produced the enrolled approval key and
   * signed a challenge that covers exactly this prompt.
   */
  async approve(prompt: Prompt): Promise<void> {
    const meta = this.readMeta();
    const challenge = approvalChallenge(crypto.randomBytes(16), { title: prompt.title, rows: prompt.rows ?? [], detail: prompt.detail ?? [] });
    let answer: Assertion;
    try {
      answer = await this.provider.withPrompt(prompt, () => this.provider.assert(challenge, [credentialBytes(meta)]));
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "PasskeyUserCancelledError") throw new UserError("The human declined the payment in the passkey prompt.");
      if (err instanceof UserError) throw err;
      throw new UserError(`Passkey approval didn't complete: ${errorMessage(err)}`);
    }
    const update = checkApproval(meta, answer, { challenge, origin: this.bridge.origin, rpId: this.bridge.rpId });
    if (update) this.writeMeta({ ...this.readMeta(), ...update });
  }

  private async deriveApprovalKey(credentialId: Uint8Array, prompt: Prompt, group?: string): Promise<Uint8Array> {
    const { seeds } = await this.provider.withPrompt(
      prompt,
      () => this.provider.deriveSeeds([APPROVAL_SALT], { allowCredentials: [credentialId] }),
      group,
    );
    const key = seeds[0];
    if (!key || key.length !== 32) throw new Error("The passkey didn't return a PRF output. Does this authenticator support PRF?");
    return key;
  }

  async close(): Promise<void> {
    await this.bridge.stop();
  }
}

function credentialBytes(meta: PasskeyMeta): Uint8Array {
  return new Uint8Array(Buffer.from(meta.credentialId, "base64url"));
}

function sha256(data: Uint8Array): Buffer {
  return crypto.createHash("sha256").update(data).digest();
}

/** Commitment to a derived wallet seed. The 12 words carry 128 bits of entropy, so the hash reveals nothing usable. */
function walletCheck(seed: Seed): string {
  const material =
    seed.type === "mnemonic" ? `mnemonic\n${seed.mnemonic}\n${seed.passphrase ?? ""}` : `entropy\n${Buffer.from(Array.from(seed as unknown as number[])).toString("hex")}`;
  return crypto.createHash("sha256").update(`bitdrum/wallet-check/v1\n${material}`).digest("hex");
}

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/**
 * Checks an approval answer against a passkey record: the enrolled approval
 * key (PRF), then the ceremony (our challenge, our origin, user verified),
 * then the signature against the recorded public key. Throws a UserError if
 * any fails. Returns public-key fields to save: a key recovered from an older
 * wallet's first signed approval (vouched for by the approval key in the
 * same answer), or the one candidate left once a signature tells two apart.
 */
export function checkApproval(record: ApprovalRecord, answer: Assertion, expected: Expected): Pick<PasskeyMeta, "publicKeys" | "publicKeyAlg"> | undefined {
  if (!crypto.timingSafeEqual(sha256(answer.prf), Buffer.from(record.approvalKeyHash, "hex"))) {
    throw new UserError("Passkey approval failed: the response didn't come from this wallet's passkey.");
  }
  let signed: Uint8Array;
  try {
    signed = checkCeremony(answer, expected);
  } catch (err) {
    throw new UserError(`Passkey approval failed: ${errorMessage(err)}. Nothing was approved.`);
  }
  const alg = record.publicKeyAlg ?? ES256;
  if (record.publicKeys?.length) {
    const matching = record.publicKeys.filter((k) => verifySignature(k, alg, signed, answer.signature));
    if (matching.length === 0) throw new UserError("Passkey approval failed: the signature isn't from this wallet's passkey. Nothing was approved.");
    return matching.length < record.publicKeys.length ? { publicKeys: matching, publicKeyAlg: alg } : undefined;
  }
  // An older wallet: learn its key now. RS256 and EdDSA keys can't be recovered from a signature, so those stay on the approval key alone.
  const keys = recoverP256Keys(answer.signature, signed);
  return keys.length > 0 ? { publicKeys: keys, publicKeyAlg: ES256 } : undefined;
}

/** What a passkey sign-in returns: which credential answered, and its signed answer to check. */
export interface PasskeyIdentity {
  credentialId: string;
  answer: Assertion;
  expected: Expected;
}

/**
 * Asks the browser behind `bridge` for any Bitdrum passkey on this domain,
 * without knowing the user in advance. The caller looks the credential up and
 * checks the answer with `checkApproval` against that user's record: the
 * approval key and, once recorded, the signature, which only the real
 * authenticator can produce.
 */
export async function identifyPasskey(bridge: PasskeyBridge, prompt: Prompt): Promise<PasskeyIdentity> {
  const challenge = approvalChallenge(crypto.randomBytes(16), { title: prompt.title, rows: prompt.rows ?? [], detail: prompt.detail ?? [] });
  const answer = decode(await bridge.call("approve", [encode(challenge), [], APPROVAL_SALT], prompt)) as Partial<Assertion>;
  const bytes = (v: unknown) => v instanceof Uint8Array && v.length > 0;
  if (!bytes(answer?.prf) || answer.prf!.length !== 32 || ![answer.credentialId, answer.authenticatorData, answer.clientDataJSON, answer.signature].every(bytes)) {
    throw new UserError("The passkey didn't return a usable answer. Try again.");
  }
  return {
    credentialId: Buffer.from(answer.credentialId!).toString("base64url"),
    answer: answer as Assertion,
    expected: { challenge, origin: bridge.origin, rpId: bridge.rpId },
  };
}

/** Reads the non-secret passkey record of a wallet directory, if any. */
export function readPasskeyRecord(dataDir: string): (ApprovalRecord & Pick<PasskeyMeta, "credentialId">) | undefined {
  const file = path.join(dataDir, META_FILE);
  if (!fs.existsSync(file)) return undefined;
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as PasskeyMeta;
  return { credentialId: meta.credentialId, approvalKeyHash: meta.approvalKeyHash, publicKeys: meta.publicKeys, publicKeyAlg: meta.publicKeyAlg };
}

/** Saves public-key fields returned by `checkApproval` into a wallet directory's record. */
export function updatePasskeyRecord(dataDir: string, update: Pick<PasskeyMeta, "publicKeys" | "publicKeyAlg">): void {
  const file = path.join(dataDir, META_FILE);
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as PasskeyMeta;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...meta, ...update }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
