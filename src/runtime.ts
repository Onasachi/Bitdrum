import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { ApprovalCodes, MacNotificationChannel, NtfyChannel, StderrChannel, type CodeChannel } from "./approvals.js";
import type { BillDesk } from "./bills.js";
import type { CashbackProgram } from "./cashback.js";
import type { SelfChecks } from "./identity/checks.js";
import type { AppConfig } from "./config.js";
import { Store } from "./db/index.js";
import { UserError, errorMessage } from "./errors.js";
import { PasskeyKeys } from "./passkey/index.js";
import type { Prompt } from "./passkey/bridge.js";
import { remessoFor, selfCustodyFor } from "./config.js";
import type { WalletProfile } from "./db/index.js";
import type { SignPlan } from "./signer/plan.js";
import { PaymentService, type PasskeyApprover } from "./payments.js";
import { createCustodialWallet, createWallet, needsKeys, passkeyDerivation } from "./wallet/index.js";
import { PassphraseKeys } from "./wallet/passphrase.js";
import { hasSeed } from "./wallet/seed.js";
import type { WalletProvider, WalletSeed } from "./wallet/types.js";

/** How long a tool call waits for the wallet to unlock before telling the agent to retry. */
const UNLOCK_WAIT_MS = 45_000;

/** Every prompt the Bitdrum page offers. They're optional for test doubles, but a real wallet missing one would fail only in production. */
type PagePrompts = Required<Omit<PasskeyApprover, "kind" | "url">> & Pick<PasskeyApprover, "kind" | "url">;

export const log = (msg: string): void => {
  process.stderr.write(`[bitdrum] ${msg}\n`);
};

/** Keeps a runtime open until every operation, including detached work, has settled. */
export class RuntimeActivity {
  private readonly context = new AsyncLocalStorage<{ active: boolean }>();
  private operations = 0;
  private stopping = false;
  private resolveDrained?: () => void;
  private draining?: Promise<void>;

  get busy(): boolean {
    return this.operations > 0 || this.stopping;
  }

  run<T>(work: () => Promise<T> | T): Promise<T> {
    // Existing operations may still need to start nested work while shutdown
    // drains them. A completed parent cannot admit later callbacks as new work.
    if (this.stopping && !this.context.getStore()?.active) {
      return Promise.reject(new UserError("This wallet session was closed. Call the tool again."));
    }
    this.operations++;
    const lease = { active: true };
    return this.context.run(lease, async () => {
      try {
        return await work();
      } finally {
        lease.active = false;
        this.operations--;
        if (this.operations === 0) this.resolveDrained?.();
      }
    });
  }

  /** Refuses new operations and resolves once all previously admitted work settles. */
  drain(): Promise<void> {
    this.stopping = true;
    return (this.draining ??= this.operations === 0 ? Promise.resolve() : new Promise<void>((resolve) => { this.resolveDrained = resolve; }));
  }
}

/**
 * Opens the wallet on first use. With passkeys that needs the human, so
 * the unlock keeps running in the background if a tool call gives up waiting.
 */
export class WalletSession {
  private wallet?: WalletProvider;
  private opening?: Promise<WalletProvider>;
  private lastError?: string;
  private closed = false;

  constructor(
    private readonly open: () => Promise<WalletProvider>,
    private readonly lockedHint: () => string,
    private readonly defaultWaitMs = UNLOCK_WAIT_MS,
  ) {}

  get unlocked(): boolean {
    return this.wallet !== undefined;
  }

  async get(waitMs = this.defaultWaitMs): Promise<WalletProvider> {
    if (this.closed) throw new UserError("This wallet session was closed. Call the tool again.");
    if (this.wallet) return this.wallet;
    if (!this.opening) {
      this.opening = this.open().then(
        async (w) => {
          // Closed while unlocking (idle eviction, shutdown): don't leave a connection behind (audit L1).
          if (this.closed) {
            await w.close().catch(() => {});
            throw new Error("the wallet session closed while unlocking");
          }
          this.wallet = w;
          this.lastError = undefined;
          return w;
        },
        (err) => {
          this.opening = undefined;
          this.lastError = errorMessage(err);
          throw err;
        },
      );
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new UserError(`Wallet is locked. ${this.lockedHint()} Then call this tool again.`)), waitMs);
    });
    try {
      return await Promise.race([this.opening, timeout]);
    } catch (err) {
      if (err instanceof UserError) throw err;
      throw new UserError(`Couldn't open the wallet: ${errorMessage(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  status() {
    return { unlocked: this.unlocked, unlocking: !this.unlocked && !!this.opening, last_error: this.lastError ?? null };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.wallet?.close();
  }
}

export interface Runtime {
  config: AppConfig;
  /** Mnemonic wallets: the human types the passphrase on the local page. */
  passphrases?: PassphraseKeys;
  /** Served over HTTP: the human reaches the passkey page through a link the agent relays. */
  remote: boolean;
  store: Store;
  session: WalletSession;
  service: PaymentService;
  activity: RuntimeActivity;
  passkeys?: PasskeyKeys;
  close(): Promise<void>;
}

export interface RuntimeOptions {
  /**
   * Public origin (e.g. https://bitdrum.onrender.com) when serving MCP over
   * HTTP. The passkey page is then served there instead of localhost, and the
   * wallet is created on first use from the user's phone.
   */
  origin?: string;
  /**
   * Remote mode: this runtime may create the wallet (hosted sign-up), for
   * `client` (the app it's being connected to, shown in the prompt). Without
   * it an unregistered wallet stays closed, so nobody can create a wallet
   * through a link the agent passes on and own it from the start.
   */
  signup?: { client?: string; group?: string };
  /** Open the local page in the browser when the human is needed. Default: locally, yes. */
  openBrowser?: boolean;
  /** Hosted: the server's cashback on deposits, for this user's wallet. */
  cashback?: CashbackProgram;
  /** Hosted: the server's bills desk, for this user's wallet. */
  bills?: BillDesk;
  /** Hosted: Self's ID check for the Paycrest route, kept outside this wallet's folder. */
  selfChecks?: SelfChecks;
}

export async function createRuntime(config: AppConfig, opts: RuntimeOptions = {}): Promise<Runtime> {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  // File name predates the Bitdrum rename; kept so existing data stays.
  const store = new Store(path.join(config.dataDir, "lightpay.db"));
  const remote = opts.origin !== undefined;
  const activity = new RuntimeActivity();

  const usePasskey = needsKeys(config) && config.keyMode === "passkey";
  const passkeys = usePasskey
    ? new PasskeyKeys({ dataDir: config.dataDir, apiKey: config.breezApiKey, derivation: passkeyDerivation(config), network: config.network, origin: opts.origin, openBrowser: opts.openBrowser ?? !remote, log })
    : undefined;
  if (passkeys && !remote) {
    if (!passkeys.registered) throw new Error(`No passkey wallet in ${config.dataDir}. Run \`bitdrum-mcp setup\` first.`);
    await passkeys.bridge.start();
  }
  // Mnemonic wallets get their passphrase from the human, never from the environment (audit C2).
  const passphrases = needsKeys(config) && config.keyMode === "mnemonic" ? new PassphraseKeys({ dataDir: config.dataDir, openBrowser: opts.openBrowser ?? !remote, log }) : undefined;
  if (passphrases) {
    if (config.passphrase) {
      throw new Error(
        "BITDRUM_PASSPHRASE is set where an agent on this machine can read it (the MCP client config or a .env file). " +
          "Remove it: Bitdrum asks for the passphrase in your browser when the wallet unlocks.",
      );
    }
    if (!hasSeed(config.dataDir)) throw new Error(`No wallet in ${config.dataDir}. Run \`bitdrum-mcp setup --mnemonic\` first.`);
    await passphrases.bridge.start();
  }

  // Bitdrum's BNB account, shared by every wallet on this server.
  const bscGas = await (await import("./wallet/index.js")).bnbGasSponsor(config, log);
  let service: PaymentService;
  /**
   * A hosted wallet BITDRUM_SELF_CUSTODY covers, by the public addresses it
   * recorded: it signs only in its owner's browser and is never unlocked here.
   */
  const custodial = (): WalletProfile | undefined => {
    if (!remote || !passkeys?.registered) return undefined;
    const profile = store.walletProfile();
    return profile && selfCustodyFor(config, profile.evmAddress) ? profile : undefined;
  };
  /** A custody approval whose page proved exactly this wallet's recorded addresses. */
  const approveAs = async (profile: WalletProfile, prompt: Prompt, group: string, plan?: SignPlan): Promise<void> => {
    const proven = await passkeys!.approveCustody(prompt, group, plan);
    if (proven.evm !== profile.evmAddress || (profile.tronAddress !== undefined && proven.tron !== profile.tronAddress)) {
      throw new UserError("That passkey proved a different wallet than this one. Nothing was approved.");
    }
  };
  const session = new WalletSession(
    () => activity.run(async () => {
      const profile = custodial();
      if (profile) {
        passkeys!.useStoredRecord();
        const wallet = await createCustodialWallet(config, profile, passkeys!.pageSigner, log);
        service.attachWallet(wallet);
        log(`wallet opened without its keys (${wallet.name}, ${config.network}): it signs in its owner's browser`);
        return wallet;
      }
      let seed: WalletSeed | undefined;
      if (passkeys) {
        // Hosted sign-up: the first wallet use creates the wallet from the user's phone.
        if (passkeys.registered) seed = await passkeys.unlock();
        else if (opts.signup) seed = await passkeys.register(opts.signup.client, opts.signup.group);
        else throw new UserError(`There's no Bitdrum wallet here yet. Create one at ${opts.origin ?? "the Bitdrum home page"}.`);
      } else if (passphrases) {
        seed = { type: "mnemonic", mnemonic: await passphrases.unlock() };
      }
      const wallet = await createWallet(config, seed, log);
      // Public addresses only: they let a wallet later sign in its owner's browser
      // (BITDRUM_SELF_CUSTODY) without the server ever needing its keys again.
      try {
        const addrs = await wallet.publicAddresses?.();
        if (addrs?.evm) store.saveWalletProfile({ evmAddress: addrs.evm, ...(addrs.tron ? { tronAddress: addrs.tron } : {}), source: "server" });
      } catch (err) {
        log(`couldn't record the wallet's public addresses: ${errorMessage(err)}`);
      }
      service.attachWallet(wallet);
      log(`wallet unlocked (${wallet.name}, ${config.network})`);
      return wallet;
    }),
    () => {
      if (passphrases) return "The human needs to unlock it by typing their wallet passphrase in the Bitdrum tab that opened in their browser (the link is also in the Bitdrum server log).";
      if (!passkeys) return "Check the server log.";
      // Locally the server opens the page itself, so the agent never needs the link.
      if (!remote) return "The human needs to unlock it with their passkey in the Bitdrum tab that opened in their browser (the link is also in the Bitdrum server log).";
      return passkeys.registered
        ? `Give the human this link to unlock it with their passkey (Face ID / Touch ID): ${passkeys.bridge.url}`
        : `There's no wallet here yet. The human creates one at ${opts.origin}.`;
    },
    // Remote: the human can't act until they see the link, so answer quickly.
    remote ? 3_000 : undefined,
  );

  // A link can be opened long after the prompt it was sent for timed out. Ask again rather than show an empty page.
  const page = passkeys?.bridge ?? passphrases?.bridge;
  if (page) {
    page.onPageOpen = () => {
      if (session.unlocked || (passkeys && !passkeys.registered)) return;
      void session.get(0).catch(() => {});
    };
  }

  const channels: CodeChannel[] = [new StderrChannel()];
  if (config.desktopNotify) channels.push(new MacNotificationChannel());
  if (config.ntfyTopic) channels.push(new NtfyChannel(config.ntfyTopic));
  if (!passkeys && !passphrases && config.approvalMode !== "elicit" && channels.length === 1) {
    log("Approval codes will go to this server log: set BITDRUM_NTFY_TOPIC (or use macOS) so they reach you, not just a log file an agent might read.");
  }

  service = new PaymentService({
    store,
    wallet: () => session.get(),
    approvalMode: config.approvalMode,
    quoteTtlSecs: config.quoteTtlSecs,
    partnerFeePct: config.partnerFeePct,
    passkeyInlineWaitMs: remote ? 2_000 : undefined,
    // A local (stdio) server shares the agent's user, which can write the database.
    autoApprove: remote,
    codes: new ApprovalCodes(config.approvalTtlSecs),
    channels,
    passkey: passkeys
      ? ({
          approve: async (prompt) => {
            const profile = custodial();
            if (profile) {
              const group = crypto.randomUUID();
              try {
                await approveAs(profile, prompt, group);
              } finally {
                passkeys.bridge.release(group);
              }
              return;
            }
            await session.get();
            await passkeys.approve(prompt);
          },
          approveWithPlan: async (prompt, plan) => {
            const profile = custodial();
            if (!profile) return undefined;
            const group = crypto.randomUUID();
            await approveAs(profile, prompt, group, plan);
            // The page that approved keeps this plan's signing jobs until the plan expires.
            setTimeout(() => passkeys.bridge.release(group), Math.max(0, plan.expiresAt - Date.now())).unref();
            return { planId: plan.id, group };
          },
          get selfCustodial() {
            return custodial() !== undefined;
          },
          collectSender: async (prompt, accept) => {
            await session.get();
            await passkeys.collectSender(prompt, accept);
          },
          openIdentityCheck: async (prompt, page) => {
            await session.get();
            await passkeys.openIdentityCheck(prompt, page);
          },
          get url() {
            return remote ? passkeys.bridge.url : undefined;
          },
        } satisfies PagePrompts)
      : passphrases
        ? ({
            kind: "passphrase",
            approve: (prompt) => passphrases.approve(prompt),
            approveWithPlan: async () => undefined,
            selfCustodial: false,
            collectSender: (prompt, accept) => passphrases.collectSender(prompt, accept),
            openIdentityCheck: (prompt, page) => passphrases.openIdentityCheck(prompt, page),
          } satisfies PagePrompts)
        : undefined,
    log,
    ...(bscGas ? { bscGas } : {}),
    runOperation: (work) => activity.run(work),
    ...(opts.cashback && config.hostedUser ? { cashback: opts.cashback.forUser(config.hostedUser) } : {}),
    ...(opts.bills && config.hostedUser ? { bills: opts.bills.forUser(config.hostedUser) } : {}),
    ...(config.remesso ? { remesso: (address: string) => remessoFor(config, address) } : {}),
    ...(opts.selfChecks && config.hostedUser ? { paycrestIdentity: opts.selfChecks.forUser(config.hostedUser) } : {}),
  });

  let closing: Promise<void> | undefined;
  return {
    config,
    remote,
    store,
    session,
    service,
    activity,
    passkeys,
    passphrases,
    close() {
      return (closing ??= (async () => {
        const drained = activity.drain();
        // Cancel human prompts so shutdown needn't wait for absent users.
        // A send already handed to the SDK retains its lease and database.
        await passkeys?.close();
        await passphrases?.close();
        await drained;
        try {
          await session.close();
        } finally {
          store.close();
        }
      })());
    },
  };
}
