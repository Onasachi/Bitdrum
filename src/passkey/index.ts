import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PasskeyClient } from "@breeztech/breez-sdk-spark";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import type { CreatePasskeyOutput, DeriveSeedOptions, DeriveSeedsResult, PrfProvider } from "breez-types";
import { UserError, errorMessage, replacedError } from "../errors.js";
import { SENDER_FORM_MS, checkNairaSender, senderChallenge, type NairaSender } from "../naira-sender.js";
import type { WalletSeed } from "../wallet/types.js";
import { PasskeyBridge, type PageReply, type Prompt } from "./bridge.js";
import { checkCustodyAnswer, type CustodyRequest } from "../signer/custody.js";
import type { WalletAddresses } from "../signer/keys.js";
import type { SignPlan } from "../signer/plan.js";
import type { PageSigner, SignJob } from "../signer/remote.js";
import type { RecoveryParams, StoredRecovery } from "./recovery.js";
import { ES256, acceptablePublicKey, approvalChallenge, checkCeremony, recoverP256Keys, verifySignature, type Assertion, type Expected } from "./webauthn.js";

const META_FILE = "passkey.json";
/** PRF salt for payment approvals. Distinct from the SDK's wallet-derivation salts. */
// Predates the Bitdrum rename. Never change it: enrolled approval keys are derived from it.
const APPROVAL_SALT = "lightpay/payment-approval/v1";
/** Shown while the page signs what was just approved; it has no button. */
const SIGN_PROMPT: Prompt = { title: "Signing what you approved", detail: ["Keep this page open until it says it's done."], action: "Sign" };
/** A signing job waits this long for the approving page, which may be slow on a phone. */
const SIGN_TIMEOUT_MS = 120_000;
/**
 * PRF salt Bitdrum-native wallets derive their key from. Never change it: it
 * is the wallet. The PRF output is used directly as BIP39 entropy, so the
 * wallet is also 24 ordinary words any BIP39 wallet can restore.
 */
export const WALLET_SALT = "bitdrum/passkey-wallet/v1";
export const DEFAULT_LABEL = "Bitdrum";
/** Labels the earliest wallets were created under. The same passkey under another label is another wallet. */
export const OLDER_LABELS = ["LightPay"];
/** WebAuthn's limit on a credential id. Anything longer is a made-up answer, and these get stored. */
const MAX_CREDENTIAL_ID = 1023;

/**
 * How a passkey becomes a wallet key. `breez`: Breez's PasskeyClient (every
 * wallet created before this option existed). `native`: Bitdrum's own, one
 * PRF evaluation of WALLET_SALT, independent of any wallet SDK.
 */
export type PasskeyDerivation = "breez" | "native";

/** The wallet a native passkey derives: the 32-byte PRF output as BIP39 entropy, 24 words. */
export function passkeyMnemonic(walletPrf: Uint8Array): string {
  if (walletPrf.length !== 32) throw new Error("A passkey wallet key must be 32 bytes.");
  return entropyToMnemonic(walletPrf, wordlist);
}

/**
 * How a wallet's words come from its passkey, for the recovery page. Breez:
 * the first 16 bytes of the PRF of the wallet's label, 12 words. Native: all
 * 32 bytes of the PRF of WALLET_SALT, 24 words. A test holds Breez to this.
 */
export function recoveryParams(derivation: PasskeyDerivation = "breez", label: string = DEFAULT_LABEL): RecoveryParams {
  return derivation === "native" ? { salt: WALLET_SALT, bytes: 32 } : { salt: label, bytes: 16 };
}

/** How the earliest wallets derived, for a passkey whose record is gone. */
export function olderRecoveryParams(derivation: PasskeyDerivation = "breez", label: string = DEFAULT_LABEL): RecoveryParams[] {
  return derivation === "native" ? [] : OLDER_LABELS.filter((l) => l !== label).map((l) => recoveryParams("breez", l));
}

/** The record of the wallet in `dataDir`, if `credentialId` is its passkey. The recovery page reads it only after a signature from that passkey. */
export function recoveryRecord(dataDir: string, credentialId: string): StoredRecovery | undefined {
  const file = path.join(dataDir, META_FILE);
  if (!fs.existsSync(file)) return undefined;
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as PasskeyMeta;
  if (meta.credentialId !== credentialId) return undefined;
  return {
    ...recoveryParams(meta.derivation, meta.label),
    walletCheck: meta.walletCheck ?? null,
    createdAt: meta.createdAt,
    ...(meta.rebuilt ? { rebuilt: true } : {}),
    publicKeys: meta.publicKeys,
    publicKeyAlg: meta.publicKeyAlg,
  };
}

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
   * enrolled after proving the committed wallet seed, which can leave two
   * candidates until the next approval tells them apart.
   */
  publicKeys?: string[];
  /** COSE algorithm of `publicKeys` (-7 ES256, -8 EdDSA, -257 RS256). */
  publicKeyAlg?: number;
  /** Missing on every wallet from before native derivation: those are `breez`. */
  derivation?: PasskeyDerivation;
  /**
   * Rebuilt from the passkey after the original record was lost. Its
   * commitment came from the same passkey, so unlike an original one it can't
   * confirm this is the wallet the passkey was first used for.
   */
  rebuilt?: boolean;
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
    // A prompt it replaces may be the one holding the turn: end it now, or this one would wait behind it.
    if (prompt.replaces) this.bridge.replace(prompt.replaces);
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
    if ((output.credential?.credentialId?.length ?? 0) > MAX_CREDENTIAL_ID) throw new UserError("The passkey page sent back a malformed answer. Nothing was created.");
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
  async assert(challenge: Uint8Array, allow: Uint8Array[], walletSalt?: string): Promise<Assertion & { walletPrf?: Uint8Array }> {
    const args = [encode(challenge), encode(allow), APPROVAL_SALT, ...(walletSalt ? [walletSalt] : [])];
    const res = decode(await this.bridge.call("approve", args, this.prompt, { group: this.group })) as Partial<Assertion> & { walletPrf?: unknown };
    const bytes = (v: unknown) => v instanceof Uint8Array && v.length > 0;
    if (!bytes(res?.prf) || res.prf!.length !== 32 || ![res.credentialId, res.authenticatorData, res.clientDataJSON, res.signature].every(bytes)) {
      throw new UserError("The passkey page sent back a malformed answer. Nothing was approved.");
    }
    if (walletSalt && !(res.walletPrf instanceof Uint8Array && res.walletPrf.length === 32)) {
      throw new UserError("The passkey page sent back a malformed answer. Nothing was unlocked.");
    }
    return res as Assertion & { walletPrf?: Uint8Array };
  }

  /**
   * A self-custodial approval: the same ceremony, but the page keeps the
   * wallet's PRF, derives the keys itself and answers with public addresses
   * and proofs (`checkCustodyAnswer`). An answer carrying the wallet's PRF is
   * refused outright: a self-custodial wallet's server must never receive it.
   */
  async assertCustody(challenge: Uint8Array, allow: Uint8Array[], walletSalt: string, custody: CustodyRequest & { plan?: SignPlan; network?: "mainnet" | "regtest" }): Promise<Assertion & { custody: unknown }> {
    const args = [encode(challenge), encode(allow), APPROVAL_SALT, walletSalt, { custody }];
    const res = decode(await this.bridge.call("approve", args, this.prompt, { group: this.group })) as Partial<Assertion> & { walletPrf?: unknown; custody?: unknown };
    const bytes = (v: unknown) => v instanceof Uint8Array && v.length > 0;
    if (res?.walletPrf !== undefined) throw new UserError("The passkey page sent the wallet's key, which a self-custodial wallet's page never does. It was discarded, and nothing was approved.");
    if (!bytes(res?.prf) || res.prf!.length !== 32 || ![res.credentialId, res.authenticatorData, res.clientDataJSON, res.signature].every(bytes)) {
      throw new UserError("The passkey page sent back a malformed answer. Nothing was approved.");
    }
    return res as Assertion & { custody: unknown };
  }

  /** A plain WebAuthn registration (native derivation): the credential id and, when the browser reports it, the public key. */
  async createNative(): Promise<{ credentialId: Uint8Array; spki?: string; alg?: number }> {
    const res = decode(await this.bridge.call("createNative", [[]], this.prompt, { group: this.group })) as {
      credentialId?: unknown;
      publicKey?: Uint8Array;
      publicKeyAlg?: number;
    };
    if (!(res?.credentialId instanceof Uint8Array) || res.credentialId.length === 0 || res.credentialId.length > MAX_CREDENTIAL_ID) {
      throw new UserError("The passkey page sent back a malformed answer. Nothing was created.");
    }
    const spki = acceptablePublicKey(res.publicKey, res.publicKeyAlg);
    return { credentialId: res.credentialId, ...(spki ? { spki, alg: res.publicKeyAlg! } : {}) };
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
  /** Existing authenticated sign-in page, for securely migrating a legacy key. */
  bridge?: PasskeyBridge;
  /** For new wallets (default `breez`). An existing wallet always unlocks the way it was created. */
  derivation?: PasskeyDerivation;
  /** Which network's pins the page checks a self-custodial approval against (default mainnet). */
  network?: "mainnet" | "regtest";
}

/**
 * Passkey-derived wallet keys (Breez passkey login). Nothing secret is
 * stored: the seed is re-derived from the passkey's PRF output on every unlock.
 */
export class PasskeyKeys {
  readonly bridge: PasskeyBridge;
  private readonly provider: BridgePrfProvider;
  private readonly client: PasskeyClient;
  /** Verified against the passkey used to derive this session's wallet. Never reload approval authority from writable files. */
  private authority?: PasskeyMeta;
  private backedUp?: boolean;

  constructor(private readonly opts: PasskeyKeysOptions) {
    this.bridge = opts.bridge ?? new PasskeyBridge({
      rpName: "Bitdrum",
      userName: opts.label ?? DEFAULT_LABEL,
      openBrowser: opts.openBrowser,
      origin: opts.origin,
      log: opts.log,
      // Local mode only: a hosted server answers /recovery itself, for all its users.
      ...(opts.origin
        ? {}
        : {
            recovery: {
              rpId: "localhost",
              fallback: recoveryParams(opts.derivation, opts.label),
              older: olderRecoveryParams(opts.derivation, opts.label),
              records: (id: string) => {
                const record = recoveryRecord(opts.dataDir, id);
                return record ? [record] : [];
              },
            },
          }),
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

  /** Whether the passkey just registered syncs to a cloud account. Unset until a registration has reported it. */
  get synced(): boolean | undefined {
    return this.backedUp;
  }

  /** base64url credential id of the registered passkey. */
  get credentialId(): string {
    return (this.authority ?? this.readMeta()).credentialId;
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
  async register(client?: string, pinnedGroup?: string): Promise<WalletSeed> {
    if (fs.existsSync(this.metaPath)) throw new Error(`A passkey wallet already exists at ${this.metaPath}; refusing to overwrite it.`);
    if (this.opts.derivation === "native") return this.registerNative(client, pinnedGroup);
    const group = pinnedGroup ?? crypto.randomUUID();
    try {
      const label = this.opts.label ?? DEFAULT_LABEL;
      const res = await this.provider.withPrompt(
        {
          title: "Create your Bitdrum wallet",
          detail: createDetail(client),
          action: "Create passkey",
        },
        () => this.client.register({ label }),
        group,
      );
      if (!res.credential) throw new Error("The passkey provider returned no credential id.");
      const credentialId = res.credential.credentialId;
      const created = this.provider.takeCreated();
      const proof = await this.assertFor(credentialId, {
        title: "Enable payment approvals",
        detail: ["One more passkey check so you can approve your agent's payments here."],
        action: "Continue with passkey",
      }, group);
      fs.mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
      const meta: PasskeyMeta = {
        version: 1,
        rpId: this.bridge.rpId,
        label,
        credentialId: Buffer.from(credentialId).toString("base64url"),
        approvalKeyHash: sha256(proof.answer.prf).toString("hex"),
        walletCheck: walletCheck(res.wallet.seed),
        // Browsers without getPublicKey() enroll recoverable ES256 keys in this grouped ceremony.
        ...(created ? { publicKeys: [created.spki], publicKeyAlg: created.alg } : {}),
        createdAt: new Date().toISOString(),
      };
      const update = meta.publicKeys?.length ? checkApproval(meta, proof.answer, proof.expected) : enrollPublicKeys(meta, proof.answer, proof.expected);
      Object.assign(meta, update);
      fs.writeFileSync(this.metaPath, JSON.stringify(meta, null, 2), { mode: 0o600, flag: "wx" });
      this.authority = meta;
      this.backedUp = isSynced(proof.answer.authenticatorData);
      return res.wallet.seed;
    } finally {
      if (!pinnedGroup) this.bridge.release(group);
    }
  }

  /**
   * Rebuilds this directory's record for a passkey the server lost track of,
   * e.g. after restoring a disk snapshot. The wallet is whatever this passkey
   * derives, so like a sign-up it can only ever open the presenter's own
   * wallet: it creates a new record and never touches an existing one.
   *
   * The earliest wallets used another label, so this passkey may have been
   * used for a different wallet than the one rebuilt here. Nothing on the
   * server can tell any more, so the record says it was rebuilt, and the
   * recovery page won't certify its words.
   */
  async adopt(who: PasskeyIdentity, group: string): Promise<void> {
    if (fs.existsSync(this.metaPath)) throw new Error(`A passkey wallet already exists at ${this.metaPath}; refusing to overwrite it.`);
    const credentialId = new Uint8Array(Buffer.from(who.credentialId, "base64url"));
    const label = this.opts.label ?? DEFAULT_LABEL;
    const native = this.opts.derivation === "native";
    const prompt: Prompt = {
      title: "Reconnect your wallet",
      detail: [
        "Bitdrum has no record of this passkey, which can happen after a server restore. Your wallet isn't stored on the server, so this passkey can rebuild it.",
        "Your balance comes back from the network. Saved payees, limits and payment history may not.",
        "If this passkey never had a wallet, this gives it a new, empty one.",
      ],
      action: "Reconnect with passkey",
    };
    let seed: WalletSeed;
    let proof: Awaited<ReturnType<PasskeyKeys["assertFor"]>>;
    if (native) {
      proof = await this.assertFor(credentialId, prompt, group, WALLET_SALT);
      seed = { type: "mnemonic", mnemonic: passkeyMnemonic(proof.answer.walletPrf!) };
    } else {
      const res = await this.provider.withPrompt(prompt, () => this.client.signIn({ label, allowCredentials: [credentialId] }), group);
      seed = res.wallet.seed;
      proof = await this.assertFor(credentialId, { title: "Confirm it's your wallet", detail: ["One more passkey check to enable payment approvals."], action: "Continue with passkey" }, group);
    }
    // Every ceremony of this reconnect must be the passkey that signed in.
    if (Buffer.from(proof.answer.credentialId).toString("base64url") !== who.credentialId || !sameHex(sha256(proof.answer.prf).toString("hex"), sha256(who.answer.prf).toString("hex"))) {
      throw new UserError("Those passkey answers came from different passkeys. Nothing was reconnected.");
    }
    const meta: PasskeyMeta = {
      version: 1,
      rpId: this.bridge.rpId,
      label,
      credentialId: who.credentialId,
      approvalKeyHash: sha256(proof.answer.prf).toString("hex"),
      walletCheck: walletCheck(seed),
      ...(native ? { derivation: "native" as const } : {}),
      rebuilt: true,
      createdAt: new Date().toISOString(),
    };
    // A signature can only reveal the public key of an ES256 passkey.
    if (!recoverP256Keys(proof.answer.signature, checkCeremony(proof.answer, proof.expected)).length) {
      throw new UserError("This type of passkey can't be reconnected, because the server no longer has its public key. Your recovery phrase still restores the wallet: open the recovery page and use this passkey.");
    }
    Object.assign(meta, enrollPublicKeys(meta, proof.answer, proof.expected));
    fs.mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.metaPath, JSON.stringify(meta, null, 2), { mode: 0o600, flag: "wx" });
    this.backedUp = isSynced(proof.answer.authenticatorData);
  }

  /**
   * Re-derives the wallet seed from the registered passkey. Anyone holding
   * the page link can answer the ceremony, so the derived wallet must match
   * the commitment made at registration.
   */
  async unlock(pinnedGroup?: string): Promise<WalletSeed> {
    const meta = this.authority ?? this.readMeta();
    if (meta.derivation === "native") return this.unlockNative(meta, pinnedGroup);
    const prompt = { title: "Unlock your Bitdrum wallet", detail: ["Your agent asked to use your payments wallet."], action: "Unlock with passkey" };
    const signIn = () => this.client.signIn({ label: meta.label, allowCredentials: [credentialBytes(meta)] });
    // Always prove the approval authority on the page that derived the seed.
    // A seed commitment alone does not authenticate editable approval metadata.
    const group = pinnedGroup ?? crypto.randomUUID();
    try {
      const res = await this.provider.withPrompt(prompt, signIn, group);
      if (meta.walletCheck && !sameHex(walletCheck(res.wallet.seed), meta.walletCheck)) {
        throw new UserError("Passkey unlock failed: the answer derived a different wallet than this one. Nothing was unlocked.");
      }
      if (!meta.publicKeys?.length && !meta.walletCheck) {
        throw new UserError("This older wallet has neither a verified public key nor a wallet commitment. Restore it through a trusted recovery process before approving payments.");
      }
      const proof = await this.assertFor(
        credentialBytes(meta),
        { title: "Confirm it's your wallet", detail: ["Use the same passkey to verify this wallet's payment approvals."], action: "Continue with passkey" },
        group,
      );
      // Legacy ES256 keys may be enrolled only after proving the committed
      // wallet seed, on that same page. Ordinary approval/sign-in never enrolls.
      const update = meta.publicKeys?.length ? checkApproval(meta, proof.answer, proof.expected) : enrollPublicKeys(meta, proof.answer, proof.expected);
      const trusted = { ...meta, ...update, walletCheck: walletCheck(res.wallet.seed) };
      this.writeMeta(trusted);
      this.authority = trusted;
      return res.wallet.seed;
    } finally {
      if (!pinnedGroup) this.bridge.release(group);
    }
  }

  /**
   * Native registration: a plain WebAuthn passkey, then one assertion that
   * evaluates both salts. The wallet key and the approval key come from the
   * same signed ceremony, and no wallet SDK or service is involved.
   */
  private async registerNative(client?: string, pinnedGroup?: string): Promise<WalletSeed> {
    const group = pinnedGroup ?? crypto.randomUUID();
    try {
      const label = this.opts.label ?? DEFAULT_LABEL;
      const created = await this.provider.withPrompt(
        {
          title: "Create your Bitdrum wallet",
          detail: createDetail(client),
          action: "Create passkey",
        },
        () => this.provider.createNative(),
        group,
      );
      const proof = await this.assertFor(created.credentialId, {
        title: "Set up your wallet key",
        detail: ["One more passkey check: it derives your wallet and enables payment approvals."],
        action: "Continue with passkey",
      }, group, WALLET_SALT);
      const seed: WalletSeed = { type: "mnemonic", mnemonic: passkeyMnemonic(proof.answer.walletPrf!) };
      const meta: PasskeyMeta = {
        version: 1,
        rpId: this.bridge.rpId,
        label,
        credentialId: Buffer.from(created.credentialId).toString("base64url"),
        approvalKeyHash: sha256(proof.answer.prf).toString("hex"),
        walletCheck: walletCheck(seed),
        ...(created.spki ? { publicKeys: [created.spki], publicKeyAlg: created.alg } : {}),
        derivation: "native",
        createdAt: new Date().toISOString(),
      };
      Object.assign(meta, meta.publicKeys?.length ? checkApproval(meta, proof.answer, proof.expected) : enrollPublicKeys(meta, proof.answer, proof.expected));
      fs.mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.metaPath, JSON.stringify(meta, null, 2), { mode: 0o600, flag: "wx" });
      this.authority = meta;
      this.backedUp = isSynced(proof.answer.authenticatorData);
      return seed;
    } finally {
      if (!pinnedGroup) this.bridge.release(group);
    }
  }

  /** Native unlock: one ceremony derives the wallet and proves the approval authority. */
  private async unlockNative(meta: PasskeyMeta, pinnedGroup?: string): Promise<WalletSeed> {
    if (!meta.walletCheck) throw new UserError("This wallet's record has no wallet commitment. Nothing was unlocked.");
    const group = pinnedGroup ?? crypto.randomUUID();
    try {
      const proof = await this.assertFor(
        credentialBytes(meta),
        { title: "Unlock your Bitdrum wallet", detail: ["Your agent asked to use your payments wallet."], action: "Unlock with passkey" },
        group,
        WALLET_SALT,
      );
      const seed: WalletSeed = { type: "mnemonic", mnemonic: passkeyMnemonic(proof.answer.walletPrf!) };
      if (!sameHex(walletCheck(seed), meta.walletCheck)) {
        throw new UserError("Passkey unlock failed: the answer derived a different wallet than this one. Nothing was unlocked.");
      }
      // The wallet commitment just checked out in this same signed ceremony, so a missing key may be enrolled.
      const update = meta.publicKeys?.length ? checkApproval(meta, proof.answer, proof.expected) : enrollPublicKeys(meta, proof.answer, proof.expected);
      const trusted = { ...meta, ...update };
      if (update) this.writeMeta(trusted);
      this.authority = trusted;
      return seed;
    } finally {
      if (!pinnedGroup) this.bridge.release(group);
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
    const meta = this.authority;
    if (!meta) throw new UserError("The wallet is locked. Unlock it before approving payments.");
    let proof: { answer: Assertion; expected: Expected };
    try {
      proof = await this.assertFor(credentialBytes(meta), prompt);
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "PasskeyUserCancelledError") throw new UserError("The human declined the payment in the passkey prompt.");
      const replaced = replacedError(err);
      if (replaced) throw replaced;
      if (err instanceof UserError) throw err;
      throw new UserError(`Passkey approval didn't complete: ${errorMessage(err)}`);
    }
    const update = checkApproval(meta, proof.answer, proof.expected);
    if (update) {
      this.authority = { ...meta, ...update };
      this.writeMeta(this.authority);
    }
  }

  /**
   * A self-custodial wallet's approval. The human approves `prompt` with their
   * passkey; in the same ceremony the page derives the wallet's keys and keeps
   * them, answering only with addresses proven by those keys. The server
   * checks the approval as any other (enrolled approval key, our challenge,
   * the stored public key's signature), then the commitment and the proofs.
   * The page that answered holds the keys for `group`, so the payment's
   * signing jobs go there (`pageSigner`). Unlike `approve`, nothing needs the
   * wallet unlocked on the server first: the server never holds its keys.
   */
  async approveCustody(prompt: Prompt, group: string, plan?: SignPlan): Promise<WalletAddresses> {
    const meta = this.authority ?? this.readMeta();
    if (!meta.walletCheck) throw new UserError("This wallet's record has no wallet commitment, so it can't sign in the browser yet. Nothing was approved.");
    const { salt, bytes } = recoveryParams(meta.derivation, meta.label);
    const nonce = crypto.randomBytes(32).toString("hex");
    const challenge = approvalChallenge(crypto.randomBytes(16), { title: prompt.title, rows: prompt.rows ?? [], detail: prompt.detail ?? [] });
    let answer: Assertion & { custody: unknown };
    try {
      answer = await this.provider.withPrompt(prompt, () => this.provider.assertCustody(challenge, [credentialBytes(meta)], salt, { nonce, bytes: bytes as 16 | 32, network: this.opts.network ?? "mainnet", ...(plan ? { plan } : {}) }), group);
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "PasskeyUserCancelledError") throw new UserError("The human declined the payment in the passkey prompt.");
      const replaced = replacedError(err);
      if (replaced) throw replaced;
      if (err instanceof UserError) throw err;
      throw new UserError(`Passkey approval didn't complete: ${errorMessage(err)}`);
    }
    const update = checkApproval(meta, answer, { challenge, origin: this.bridge.origin, rpId: this.bridge.rpId });
    let addresses: WalletAddresses;
    try {
      addresses = checkCustodyAnswer(answer.custody, nonce, meta.walletCheck);
    } catch (err) {
      throw new UserError(`Passkey approval failed: ${errorMessage(err)}. Nothing was approved.`);
    }
    if (update) this.writeMeta({ ...meta, ...update });
    this.authority = { ...meta, ...update };
    return addresses;
  }

  /**
   * Self-custodial wallets are never unlocked on this server: their stored
   * passkey record is the authority every approval and form is checked against.
   */
  useStoredRecord(): void {
    this.authority ??= this.readMeta();
  }

  /** Delivers signing jobs to the page holding a self-custodial approval's keys. */
  readonly pageSigner: PageSigner = {
    sign: async (group: string, job: SignJob): Promise<string> => {
      const res = decode(await this.bridge.call("sign", [job], SIGN_PROMPT, { group, timeoutMs: SIGN_TIMEOUT_MS }));
      if (typeof res !== "string" || !/^0x[0-9a-fA-F]+$/.test(res)) throw new UserError("The Bitdrum page sent back a malformed signature. Nothing was sent.");
      return res;
    },
  };

  /**
   * Shows the form for a Naira payout's sender. The job holds no personal
   * data, because anyone with the page link can read jobs. The answer must be
   * signed by this wallet's passkey over exactly the values entered, and only
   * then does `accept` see them. A message from `accept` goes to that page.
   */
  async collectSender(prompt: Prompt, accept: (details: NairaSender) => Promise<string | undefined>): Promise<void> {
    if (!this.authority) throw new UserError("The wallet is locked. Unlock it first.");
    const nonce = new Uint8Array(crypto.randomBytes(16));
    const review = async (raw: unknown) => {
      const { details, proof } = (decode(raw) ?? {}) as { details?: unknown; proof?: Partial<Assertion> };
      let clean: NairaSender;
      try {
        clean = checkNairaSender(details);
      } catch (err) {
        if (err instanceof UserError) return err.message;
        throw err;
      }
      this.checkFormProof(proof, senderChallenge(nonce, clean));
      return accept(clean);
    };
    try {
      await this.bridge.call("senderDetails", [encode(nonce), encode([credentialBytes(this.authority)]), APPROVAL_SALT], prompt, { timeoutMs: SENDER_FORM_MS, review });
    } catch (err) {
      if (err instanceof UserError) throw err;
      if (err instanceof Error && err.name === "PasskeyUserCancelledError") throw new UserError("The human closed the form. Nothing was saved.");
      throw new UserError(`The details form didn't complete: ${errorMessage(err)}`);
    }
  }

  /**
   * Leads the human to Busha's ID check. Its link can act for this person and
   * anyone with the page link can read jobs, so it's in none: the page gets it
   * only in reply to a signature from this wallet's passkey.
   */
  async openIdentityCheck(prompt: Prompt, page: () => Promise<PageReply | string>): Promise<void> {
    if (!this.authority) throw new UserError("The wallet is locked. Unlock it first.");
    const challenge = approvalChallenge(crypto.randomBytes(16), { title: prompt.title, rows: prompt.rows ?? [], detail: prompt.detail ?? [] });
    const review = async (raw: unknown) => {
      this.checkFormProof(((decode(raw) ?? {}) as { proof?: Partial<Assertion> }).proof, challenge);
      return page();
    };
    try {
      await this.bridge.call("identityCheck", [encode(challenge), encode([credentialBytes(this.authority)]), APPROVAL_SALT], prompt, { timeoutMs: SENDER_FORM_MS, review });
    } catch (err) {
      if (err instanceof UserError) throw err;
      if (err instanceof Error && err.name === "PasskeyUserCancelledError") throw new UserError("The human closed the ID check prompt. Nothing was sent.");
      throw new UserError(`The ID check prompt didn't complete: ${errorMessage(err)}`);
    }
  }

  /** Throws unless this wallet's passkey signed `challenge`. */
  private checkFormProof(proof: Partial<Assertion> | undefined, challenge: Uint8Array): void {
    const bytes = (v: unknown) => v instanceof Uint8Array && v.length > 0;
    if (!bytes(proof?.prf) || proof!.prf!.length !== 32 || ![proof!.credentialId, proof!.authenticatorData, proof!.clientDataJSON, proof!.signature].every(bytes)) {
      throw new UserError("The passkey page sent back a malformed answer. Nothing was saved.");
    }
    const meta = this.authority;
    if (!meta) throw new UserError("The wallet is locked. Nothing was saved.");
    const update = checkApproval(meta, proof as Assertion, { challenge, origin: this.bridge.origin, rpId: this.bridge.rpId });
    if (update) {
      this.authority = { ...meta, ...update };
      this.writeMeta(this.authority);
    }
  }

  private async assertFor(credentialId: Uint8Array, prompt: Prompt, group?: string, walletSalt?: string) {
    const challenge = approvalChallenge(crypto.randomBytes(16), { title: prompt.title, rows: prompt.rows ?? [], detail: prompt.detail ?? [] });
    const answer = await this.provider.withPrompt(prompt, () => this.provider.assert(challenge, [credentialId], walletSalt), group);
    return { answer, expected: { challenge, origin: this.bridge.origin, rpId: this.bridge.rpId } };
  }

  async close(): Promise<void> {
    this.authority = undefined;
    await this.bridge.stop();
  }
}

function credentialBytes(meta: PasskeyMeta): Uint8Array {
  return new Uint8Array(Buffer.from(meta.credentialId, "base64url"));
}

/** WebAuthn's backup-state flag: the credential is currently synced off this device. */
const isSynced = (authenticatorData: Uint8Array) => ((authenticatorData[32] ?? 0) & 0x10) !== 0;

function createDetail(client?: string): string[] {
  return [
    "Your passkey becomes your wallet key.",
    "Already have a Bitdrum wallet? Stop here and sign in instead: a new passkey makes a new, empty wallet.",
    ...(client ? [`When it's ready, you go back to ${client}, which can then use this wallet.`] : []),
  ];
}

function sha256(data: Uint8Array): Buffer {
  return crypto.createHash("sha256").update(data).digest();
}

/** Commitment to a derived wallet seed. The 12 words carry 128 bits of entropy, so the hash reveals nothing usable. */
function walletCheck(seed: WalletSeed): string {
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
 * any fails, including a missing public key. Returns the remaining key when
 * a signature distinguishes candidates enrolled in a trusted ceremony.
 */
export function checkApproval(record: ApprovalRecord, answer: Assertion, expected: Expected): Pick<PasskeyMeta, "publicKeys" | "publicKeyAlg"> | undefined {
  const signed = checkApprovalProof(record, answer, expected);
  const alg = record.publicKeyAlg ?? ES256;
  if (!record.publicKeys?.length) throw new UserError("This passkey has no verified public key. Unlock the wallet to securely enroll an ES256 key, or use trusted recovery for an unsupported legacy key. Nothing was approved.");
  const matching = record.publicKeys.filter((k) => verifySignature(k, alg, signed, answer.signature));
  if (matching.length === 0) throw new UserError("Passkey approval failed: the signature isn't from this wallet's passkey. Nothing was approved.");
  return matching.length < record.publicKeys.length ? { publicKeys: matching, publicKeyAlg: alg } : undefined;
}

function checkApprovalProof(record: ApprovalRecord, answer: Assertion, expected: Expected): Uint8Array {
  if (!sameHex(sha256(answer.prf).toString("hex"), record.approvalKeyHash)) {
    throw new UserError("Passkey approval failed: the response didn't come from this wallet's passkey.");
  }
  let signed: Uint8Array;
  try {
    signed = checkCeremony(answer, expected);
  } catch (err) {
    throw new UserError(`Passkey approval failed: ${errorMessage(err)}. Nothing was approved.`);
  }
  return signed;
}

/** Only called during grouped registration or after deriving the committed wallet seed. */
function enrollPublicKeys(record: ApprovalRecord, answer: Assertion, expected: Expected): Pick<PasskeyMeta, "publicKeys" | "publicKeyAlg"> {
  const signed = checkApprovalProof(record, answer, expected);
  const keys = recoverP256Keys(answer.signature, signed);
  if (!keys.length) throw new UserError("The passkey's public key could not be verified. Use a browser that reports the public key, or recover this legacy wallet through a trusted process. Nothing was approved.");
  return { publicKeys: keys, publicKeyAlg: ES256 };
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
export async function identifyPasskey(bridge: PasskeyBridge, prompt: Prompt, group?: string): Promise<PasskeyIdentity> {
  const challenge = approvalChallenge(crypto.randomBytes(16), { title: prompt.title, rows: prompt.rows ?? [], detail: prompt.detail ?? [] });
  const answer = decode(await bridge.call("approve", [encode(challenge), [], APPROVAL_SALT], prompt, { group })) as Partial<Assertion>;
  const bytes = (v: unknown) => v instanceof Uint8Array && v.length > 0;
  if (!bytes(answer?.prf) || answer.prf!.length !== 32 || ![answer.credentialId, answer.authenticatorData, answer.clientDataJSON, answer.signature].every(bytes) || answer.credentialId!.length > MAX_CREDENTIAL_ID) {
    throw new UserError("The passkey didn't return a usable answer. Try again.");
  }
  return {
    credentialId: Buffer.from(answer.credentialId!).toString("base64url"),
    answer: answer as Assertion,
    expected: { challenge, origin: bridge.origin, rpId: bridge.rpId },
  };
}

/** Reads the non-secret passkey record of a wallet directory, if any. */
export function readPasskeyRecord(dataDir: string): (ApprovalRecord & Pick<PasskeyMeta, "credentialId"> & Partial<Pick<PasskeyMeta, "label" | "createdAt">>) | undefined {
  const file = path.join(dataDir, META_FILE);
  if (!fs.existsSync(file)) return undefined;
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as PasskeyMeta;
  return { credentialId: meta.credentialId, approvalKeyHash: meta.approvalKeyHash, publicKeys: meta.publicKeys, publicKeyAlg: meta.publicKeyAlg, label: meta.label, createdAt: meta.createdAt };
}

/** True if this sign-in's answer carries the approval key `record` was enrolled with. Doesn't check its signature. */
export function sameApprovalKey(record: ApprovalRecord, answer: Assertion): boolean {
  return sameHex(sha256(answer.prf).toString("hex"), record.approvalKeyHash);
}

/** The approval key's hash, as a record would store it. */
export const approvalKeyHash = (answer: Assertion): string => sha256(answer.prf).toString("hex");

/** Saves public-key fields returned by `checkApproval` into a wallet directory's record. */
export function updatePasskeyRecord(dataDir: string, update: Pick<PasskeyMeta, "publicKeys" | "publicKeyAlg">): void {
  const file = path.join(dataDir, META_FILE);
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as PasskeyMeta;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...meta, ...update }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
