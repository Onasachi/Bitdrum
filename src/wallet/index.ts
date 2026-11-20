import type { AppConfig } from "../config.js";
import type { WalletProvider, WalletSeed } from "./types.js";

/**
 * Opens the wallet backend `config.walletBackend` names. The one place that
 * knows which backends exist: the runtime and `setup` both go through it.
 * Backends are imported lazily so one backend's SDK never loads for another.
 */
export async function createWallet(config: AppConfig, seed: WalletSeed | undefined, log?: (msg: string) => void): Promise<WalletProvider> {
  switch (config.walletBackend) {
    case "fake": {
      const { FakeWallet } = await import("./fake.js");
      return new FakeWallet();
    }
    case "breez": {
      if (!seed) throw new Error("The Breez wallet needs a seed.");
      const { BreezWallet } = await import("./breez.js");
      return BreezWallet.connect({ network: config.network, seed, dataDir: config.dataDir, apiKey: config.breezApiKey, log });
    }
    case "wdk": {
      if (!seed) throw new Error("The WDK wallet needs a seed.");
      const { WdkWallet } = await import("./wdk.js");
      return WdkWallet.connect({ network: config.network, seed, log });
    }
  }
}

/** Backends that hold real keys: they need a passkey or a passphrase to open. */
export function needsKeys(config: AppConfig): boolean {
  return config.walletBackend !== "fake";
}
