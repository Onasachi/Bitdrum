import fs from "node:fs";
import path from "node:path";
import type { Seed } from "breez-types";
import { ApprovalCodes, MacNotificationChannel, NtfyChannel, StderrChannel, type CodeChannel } from "./approvals.js";
import type { AppConfig } from "./config.js";
import { Store } from "./db/index.js";
import { UserError, errorMessage } from "./errors.js";
import { PasskeyKeys } from "./passkey/index.js";
import { PaymentService } from "./payments.js";
import { BreezWallet } from "./wallet/breez.js";
import { FakeWallet } from "./wallet/fake.js";
import { hasSeed, loadSeed } from "./wallet/seed.js";
import type { WalletProvider } from "./wallet/types.js";

/** How long a tool call waits for the wallet to unlock before telling the agent to retry. */
const UNLOCK_WAIT_MS = 45_000;

export const log = (msg: string): void => {
  process.stderr.write(`[lightpay] ${msg}\n`);
};

/**
 * Opens the wallet on first use. With passkeys that needs the human, so
 * the unlock keeps running in the background if a tool call gives up waiting.
 */
export class WalletSession {
  private wallet?: WalletProvider;
  private opening?: Promise<WalletProvider>;
  private lastError?: string;

  constructor(
    private readonly open: () => Promise<WalletProvider>,
    private readonly lockedHint: () => string,
  ) {}

  get unlocked(): boolean {
    return this.wallet !== undefined;
  }

  async get(waitMs = UNLOCK_WAIT_MS): Promise<WalletProvider> {
    if (this.wallet) return this.wallet;
    if (!this.opening) {
      this.opening = this.open().then(
        (w) => {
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
    await this.wallet?.close();
  }
}

export interface Runtime {
  config: AppConfig;
  store: Store;
  session: WalletSession;
  service: PaymentService;
  passkeys?: PasskeyKeys;
  close(): Promise<void>;
}

export async function createRuntime(config: AppConfig): Promise<Runtime> {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(path.join(config.dataDir, "lightpay.db"));

  const usePasskey = config.walletBackend === "breez" && config.keyMode === "passkey";
  const passkeys = usePasskey ? new PasskeyKeys({ dataDir: config.dataDir, apiKey: config.breezApiKey, log }) : undefined;
  if (passkeys) {
    if (!PasskeyKeys.exists(config.dataDir)) throw new Error(`No passkey wallet in ${config.dataDir}. Run \`lightpay-mcp setup\` first.`);
    await passkeys.bridge.start();
  }

  let service: PaymentService;
  const session = new WalletSession(
    async () => {
      let wallet: WalletProvider;
      if (config.walletBackend === "fake") {
        wallet = new FakeWallet();
      } else {
        let seed: Seed;
        if (passkeys) {
          seed = await passkeys.unlock();
        } else {
          if (!hasSeed(config.dataDir)) throw new Error(`No wallet in ${config.dataDir}. Run \`lightpay-mcp setup\` first.`);
          seed = { type: "mnemonic", mnemonic: loadSeed(config.dataDir, config.passphrase) };
        }
        wallet = await BreezWallet.connect({ network: config.network, seed, dataDir: config.dataDir, apiKey: config.breezApiKey, log });
      }
      service.attachWallet(wallet);
      log(`wallet unlocked (${wallet.name}, ${config.network})`);
      return wallet;
    },
    () =>
      passkeys
        ? `The human needs to unlock it with their passkey at ${passkeys.bridge.url} (a browser tab should have opened).`
        : "Check the server log.",
  );

  const channels: CodeChannel[] = [new StderrChannel()];
  if (config.desktopNotify) channels.push(new MacNotificationChannel());
  if (config.ntfyTopic) channels.push(new NtfyChannel(config.ntfyTopic));

  service = new PaymentService({
    store,
    wallet: () => session.get(),
    approvalMode: config.approvalMode,
    quoteTtlSecs: config.quoteTtlSecs,
    partnerFeePct: config.partnerFeePct,
    codes: new ApprovalCodes(config.approvalTtlSecs),
    channels,
    passkey: passkeys
      ? {
          approve: (prompt) => passkeys.approve(prompt),
          get url() {
            return passkeys.bridge.url;
          },
        }
      : undefined,
    log,
  });

  return {
    config,
    store,
    session,
    service,
    passkeys,
    async close() {
      await session.close();
      await passkeys?.close();
      store.close();
    },
  };
}
