import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PasskeyClient } from "@breeztech/breez-sdk-spark";
import type { CreatePasskeyOutput, DeriveSeedOptions, DeriveSeedsResult, PrfProvider, Seed } from "breez-types";
import { UserError } from "../errors.js";
import { PasskeyBridge, type Prompt } from "./bridge.js";

const META_FILE = "passkey.json";
/** PRF salt for payment approvals. Distinct from the SDK's wallet-derivation salts. */
// Predates the Bitdrum rename. Never change it: enrolled approval keys are derived from it.
const APPROVAL_SALT = "lightpay/payment-approval/v1";
export const DEFAULT_LABEL = "Bitdrum";

interface PasskeyMeta {
  version: 1;
  /** Domain the passkey is bound to. The same passkey on another domain derives a different wallet. */
  rpId: string;
  label: string;
  credentialId: string;
  /** sha256 of the approval PRF output. Lets us check approvals without storing anything secret. */
  approvalKeyHash: string;
  createdAt: string;
}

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
  private prompt: Prompt = { title: "Unlock your Bitdrum wallet", action: "Continue with passkey" };

  constructor(private readonly bridge: PasskeyBridge) {}

  async withPrompt<T>(prompt: Prompt, fn: () => Promise<T>): Promise<T> {
    const previous = this.prompt;
    this.prompt = prompt;
    try {
      return await fn();
    } finally {
      this.prompt = previous;
    }
  }

  // Arrow properties: the WASM side invokes these detached from the instance.
  deriveSeeds = async (salts: string[], options?: DeriveSeedOptions): Promise<DeriveSeedsResult> =>
    decode(await this.bridge.call("deriveSeeds", [salts, encode(options ?? {})], this.prompt)) as DeriveSeedsResult;

  createPasskey = async (excludeCredentials: Uint8Array[], salts: string[]): Promise<CreatePasskeyOutput> =>
    decode(await this.bridge.call("createPasskey", [encode(excludeCredentials), salts], this.prompt)) as CreatePasskeyOutput;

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

  /** Creates a new passkey, derives the wallet from it and enrolls the approval key. */
  async register(): Promise<Seed> {
    if (fs.existsSync(this.metaPath)) throw new Error(`A passkey wallet already exists at ${this.metaPath}; refusing to overwrite it.`);
    const label = this.opts.label ?? DEFAULT_LABEL;
    const res = await this.provider.withPrompt(
      { title: "Create your Bitdrum wallet", detail: ["Your passkey becomes your wallet key. There is no seed phrase to write down."], action: "Create passkey" },
      () => this.client.register({ label }),
    );
    if (!res.credential) throw new Error("The passkey provider returned no credential id.");
    const credentialId = res.credential.credentialId;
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
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(this.metaPath, JSON.stringify(meta, null, 2), { mode: 0o600, flag: "wx" });
    return res.wallet.seed;
  }

  /** Re-derives the wallet seed from the registered passkey. */
  async unlock(): Promise<Seed> {
    const meta = this.readMeta();
    const res = await this.provider.withPrompt(
      { title: "Unlock your Bitdrum wallet", detail: ["Your agent asked to use your payments wallet."], action: "Unlock with passkey" },
      () => this.client.signIn({ label: meta.label, allowCredentials: [credentialBytes(meta)] }),
    );
    return res.wallet.seed;
  }

  /**
   * Asks the human to approve with their passkey. Resolves only if the
   * registered authenticator produced the enrolled approval key.
   */
  async approve(prompt: Prompt): Promise<void> {
    const meta = this.readMeta();
    let key: Uint8Array;
    try {
      key = await this.deriveApprovalKey(credentialBytes(meta), prompt);
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "PasskeyUserCancelledError") throw new UserError("The human declined the payment in the passkey prompt.");
      throw new UserError(`Passkey approval didn't complete: ${err instanceof Error ? err.message : String(err)}`);
    }
    const expected = Buffer.from(meta.approvalKeyHash, "hex");
    if (!crypto.timingSafeEqual(sha256(key), expected)) {
      throw new UserError("Passkey approval failed: the response didn't come from this wallet's passkey.");
    }
  }

  private async deriveApprovalKey(credentialId: Uint8Array, prompt: Prompt): Promise<Uint8Array> {
    const { seeds } = await this.provider.withPrompt(prompt, () =>
      this.provider.deriveSeeds([APPROVAL_SALT], { allowCredentials: [credentialId] }),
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

/** What a passkey sign-in proves: which credential answered, and the hash of its approval key. */
export interface PasskeyIdentity {
  credentialId: string;
  approvalKeyHash: string;
}

/**
 * Asks the browser behind `bridge` for any Bitdrum passkey on this domain,
 * without knowing the user in advance. The caller looks the credential up and
 * compares `approvalKeyHash` with the one stored at registration, which only
 * the real authenticator can reproduce.
 */
export async function identifyPasskey(bridge: PasskeyBridge, prompt: Prompt): Promise<PasskeyIdentity> {
  const res = decode(await bridge.call("deriveSeeds", [[APPROVAL_SALT], {}], prompt)) as DeriveSeedsResult;
  const key = res.seeds[0];
  if (!key || key.length !== 32 || !res.credentialId) throw new UserError("The passkey didn't return a usable answer. Try again.");
  return { credentialId: Buffer.from(res.credentialId).toString("base64url"), approvalKeyHash: sha256(key).toString("hex") };
}

/** Reads the non-secret passkey record of a wallet directory, if any. */
export function readPasskeyRecord(dataDir: string): Pick<PasskeyMeta, "credentialId" | "approvalKeyHash"> | undefined {
  const file = path.join(dataDir, META_FILE);
  if (!fs.existsSync(file)) return undefined;
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as PasskeyMeta;
  return { credentialId: meta.credentialId, approvalKeyHash: meta.approvalKeyHash };
}
