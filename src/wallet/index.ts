import type { AppConfig } from "../config.js";
import type { PasskeyDerivation } from "../passkey/index.js";
import type { WalletProfile } from "../db/index.js";
import type { PageSigner } from "../signer/remote.js";
import type { EvmSigner } from "./evm.js";
import type { WalletProvider, WalletSeed } from "./types.js";

/**
 * Opens the wallet backend `config.walletBackend` names. The one place that
 * knows which backends exist: the runtime and `setup` both go through it.
 * Backends are imported lazily so one backend's SDK never loads for another.
 */
export async function createWallet(config: AppConfig, seed: WalletSeed | undefined, log?: (msg: string) => void): Promise<WalletProvider> {
  let wallet = await createBaseWallet(config, seed, log);
  if (!seed) return wallet;
  if (config.tronUsdt) wallet = await withTronUsdt(wallet, config, seed, log);
  if (config.evmUsdt) wallet = await withEvmUsdt(wallet, config, { seed }, log);
  if (config.solana) wallet = await withSolana(wallet, config, seed, log);
  if (config.stellar) wallet = await withStellar(wallet, config, seed, log);
  return wallet;
}

let sponsor: { secret: string; value: import("../stellar/account.js").StellarSponsor } | undefined;

/** Bitdrum's BNB account, one per process, for moves from Stellar to BNB Smart Chain and the totals page. Undefined when it isn't set. */
export async function bnbGasSponsor(config: AppConfig, log?: (msg: string) => void): Promise<import("./gas-sponsor.js").BnbGasSponsor | undefined> {
  const gas = config.stellar?.bscGas;
  if (!gas) return undefined;
  const [{ sharedBnbSponsor }, { coingeckoPrices }] = await Promise.all([import("./gas-sponsor.js"), import("./evm.js")]);
  const rpc = config.evmUsdt?.rpc?.bsc;
  return sharedBnbSponsor(gas.privateKey, coingeckoPrices(), { dailySends: gas.dailySends, ...(rpc ? { rpc } : {}), ...(log ? { log } : {}) });
}

/**
 * The wallet's Stellar address, from the same recovery phrase at SEP-0005's
 * path, for USDC moved to Celo or BNB Smart Chain through Layerswap. Cracked Studios' sponsor
 * account opens it and pays its fees; its key never signs for the wallet.
 */
async function withStellar(base: WalletProvider, config: AppConfig, seed: WalletSeed, log?: (msg: string) => void): Promise<WalletProvider> {
  const s = config.stellar;
  if (!s) return base;
  if (seed.type !== "mnemonic" || seed.passphrase) {
    log?.("Stellar isn't available for this wallet: it needs a plain BIP39 mnemonic seed.");
    return base;
  }
  try {
    const { stellarFor } = await import("../config.js");
    if (s.wallets !== "all" && !stellarFor(config, (await base.publicAddresses?.())?.evm)) return base;
    const [{ deriveStellarKey, wipeStellarKey }, { StellarAccount, StellarSponsor }, { StellarNet }, { WithStellar }] = await Promise.all([
      import("../stellar/keys.js"),
      import("../stellar/account.js"),
      import("../stellar/network.js"),
      import("../stellar/with-stellar.js"),
    ]);
    // One sponsor per process: its transactions take turns for its sequence number, whichever wallet asks.
    if (sponsor?.secret !== s.sponsorSecret) {
      const net = new StellarNet({ ...(s.horizon ? { horizon: s.horizon } : {}), ...(s.rpc ? { rpc: s.rpc } : {}) });
      sponsor = { secret: s.sponsorSecret, value: new StellarSponsor(s.sponsorSecret, net, s.dailyOpens, log) };
    }
    const gas = s.bscGas ? await bnbGasSponsor(config, log) : undefined;
    const key = deriveStellarKey(seed.mnemonic);
    return new WithStellar(base, new StellarAccount(key, sponsor.value), () => wipeStellarKey(key), gas);
  } catch (err) {
    // The rest of the wallet must still open without it.
    log?.(`Stellar unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return base;
  }
}

/**
 * The wallet's Solana address, from the same recovery phrase at Phantom's
 * path, with swaps through Jupiter checked against CoinGecko. Its key stays
 * in this process while the wallet is open, like the EVM and Tron keys, and
 * is wiped when the wallet closes.
 */
async function withSolana(base: WalletProvider, config: AppConfig, seed: WalletSeed, log?: (msg: string) => void): Promise<WalletProvider> {
  const s = config.solana;
  if (!s) return base;
  if (seed.type !== "mnemonic" || seed.passphrase) {
    log?.("Solana isn't available for this wallet: it needs a plain BIP39 mnemonic seed.");
    return base;
  }
  try {
    const { solanaFor } = await import("../config.js");
    if (s.wallets !== "all" && !solanaFor(config, (await base.publicAddresses?.())?.evm)) return base;
    const [{ deriveSolanaKey, wipeSolanaKey }, { signTransaction }, { SolanaSwaps }, { SolanaRpc }, { Jupiter }, { sharedCoinGecko }, { WithSolana }, { WalletOnSolana }] = await Promise.all([
      import("../solana/keys.js"),
      import("../solana/tx.js"),
      import("../solana/swap.js"),
      import("../solana/rpc.js"),
      import("../solana/jupiter.js"),
      import("../solana/coingecko.js"),
      import("../solana/with-solana.js"),
      import("../solana/arrival.js"),
    ]);
    const key = deriveSolanaKey(seed.mnemonic);
    const rpc = new SolanaRpc(s.rpc);
    const gecko = sharedCoinGecko(s.coingeckoKey, log);
    const swaps = new SolanaSwaps({
      signer: { address: key.address, sign: async (tx) => signTransaction(tx, key) },
      rpc,
      jupiter: new Jupiter({ ...(s.jupiterKey ? { apiKey: s.jupiterKey } : {}) }),
      gecko,
      log,
    });
    // Moves from Celo or BNB Smart Chain can arrive at this address too.
    return new WithSolana(base, swaps, () => wipeSolanaKey(key), new WalletOnSolana(key.address, rpc, gecko));
  } catch (err) {
    // The rest of the wallet must still open without it.
    log?.(`Solana unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return base;
  }
}

/**
 * A self-custodial wallet (BITDRUM_SELF_CUSTODY): opened from its public
 * profile, with no seed on this server. Its EVM layers (USDT, swaps, moves,
 * Naira payouts) sign through the owner's page; the server builds and sends.
 */
export async function createCustodialWallet(config: AppConfig, profile: WalletProfile, page: PageSigner, log?: (msg: string) => void): Promise<WalletProvider> {
  const { CustodialBase } = await import("./custodial.js");
  const { RemoteEvmSigner } = await import("../signer/remote.js");
  const { coingeckoPrices } = await import("./evm.js");
  const prices = coingeckoPrices();
  let wallet: WalletProvider = new CustodialBase(profile, async () => (await prices(["bitcoin"]))["bitcoin"] ?? 0);
  if (config.tronUsdt && profile.tronAddress) {
    try {
      const { TronUsdt } = await import("./tron.js");
      const { WithTronUsdt } = await import("./with-tron.js");
      const tron = await TronUsdt.connect({
        network: config.network,
        remote: { owner: profile.tronAddress, page },
        credentials: config.tronUsdt,
        tronGridKey: config.tronUsdt.tronGridKey,
        indexerKey: config.tronUsdt.indexerKey,
        dataDir: config.dataDir,
        log,
      });
      wallet = new WithTronUsdt(wallet, tron);
    } catch (err) {
      log?.(`Tron USDT balance unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (config.evmUsdt) wallet = await withEvmUsdt(wallet, config, { signer: new RemoteEvmSigner(profile.evmAddress, page) }, log);
  return wallet;
}

async function withTronUsdt(base: WalletProvider, config: AppConfig, seed: WalletSeed, log?: (msg: string) => void): Promise<WalletProvider> {
  if (!config.tronUsdt) return base;
  if (seed.type !== "mnemonic" || seed.passphrase) {
    log?.("Tron USDT balance not available for this wallet: it needs a plain BIP39 mnemonic seed.");
    return base;
  }
  try {
    const { TronUsdt } = await import("./tron.js");
    const { WithTronUsdt } = await import("./with-tron.js");
    const tron = await TronUsdt.connect({
      network: config.network,
      mnemonic: seed.mnemonic,
      credentials: config.tronUsdt,
      tronGridKey: config.tronUsdt.tronGridKey,
      indexerKey: config.tronUsdt.indexerKey,
      dataDir: config.dataDir,
      log,
    });
    return new WithTronUsdt(base, tron);
  } catch (err) {
    // The sats wallet must still open when GasFree or TronGrid is unreachable.
    log?.(`Tron USDT balance unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return base;
  }
}

async function withEvmUsdt(base: WalletProvider, config: AppConfig, keys: { seed: WalletSeed } | { signer: EvmSigner }, log?: (msg: string) => void): Promise<WalletProvider> {
  if (!config.evmUsdt) return base;
  if (config.network !== "mainnet") {
    log?.("The EVM USDT balance runs on mainnet only: BITDRUM_EVM_CHAINS is ignored on regtest.");
    return base;
  }
  try {
    const { EvmUsdt, coingeckoPrices } = await import("./evm.js");
    const { WithEvmUsdt } = await import("./with-evm.js");
    type Evm = InstanceType<typeof EvmUsdt>;
    const bridgesFor = async (evm: Evm) => {
      if (!config.bridge) return undefined;
      const { LayerswapBridge, sharedLayerswap } = await import("./layerswap.js");
      return new LayerswapBridge(evm, sharedLayerswap(config.bridge.apiKey), { wallets: config.bridge.wallets, stellarFeePct: config.stellar?.feePct ?? 0, log });
    };
    if (!config.textile) {
      const evm = await EvmUsdt.connect({ ...keys, chains: config.evmUsdt.chains, rpc: config.evmUsdt.rpc, dataDir: config.dataDir, log });
      return new WithEvmUsdt(base, evm, coingeckoPrices(), undefined, undefined, undefined, await bridgesFor(evm));
    }
    const [{ SWAP_VENUES }, { SwapEngine }, { TextileClient }, { marketPrices }] = await Promise.all([import("./swap-pairs.js"), import("./swap.js"), import("./textile.js"), import("./market.js")]);
    const tokens = Object.fromEntries(Object.values(SWAP_VENUES).map((v) => [v.chain, v.tokens]));
    const evm = await EvmUsdt.connect({ ...keys, chains: config.evmUsdt.chains, rpc: config.evmUsdt.rpc, dataDir: config.dataDir, log, tokens });
    const swaps = new SwapEngine(evm, new TextileClient(config.textile.apiKey), marketPrices, { log });
    const bridges = await bridgesFor(evm);
    if (!config.nairaPayouts) return new WithEvmUsdt(base, evm, coingeckoPrices(), swaps, undefined, undefined, bridges);
    const { NairaPayouts, sharedRamp } = await import("./ramp.js");
    const fee = config.nairaFee ? { fee: config.nairaFee } : {};
    const payouts = new NairaPayouts(evm, sharedRamp(config.textile.apiKey), marketPrices, { log, ...fee });
    if (!config.paycrest) return new WithEvmUsdt(base, evm, coingeckoPrices(), swaps, payouts, undefined, bridges);
    const { PaycrestPayouts, sharedPaycrest } = await import("./paycrest.js");
    const usdtPayouts = new PaycrestPayouts(evm, sharedPaycrest(config.paycrest.apiKey), { wallets: config.paycrest.wallets, log, ...fee, ...(config.hostedUser ? { owner: config.hostedUser } : {}) });
    return new WithEvmUsdt(base, evm, coingeckoPrices(), swaps, payouts, usdtPayouts, bridges);
  } catch (err) {
    // The sats wallet must still open without it.
    log?.(`EVM USDT balance unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return base;
  }
}

async function createBaseWallet(config: AppConfig, seed: WalletSeed | undefined, log?: (msg: string) => void): Promise<WalletProvider> {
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

/**
 * How a new passkey wallet derives its key. Breez wallets keep Breez's
 * derivation (changing it would change existing users' wallets); WDK wallets
 * use Bitdrum's own, so they need nothing from Breez.
 */
export function passkeyDerivation(config: AppConfig): PasskeyDerivation {
  return config.walletBackend === "wdk" ? "native" : "breez";
}

/** Backends that hold real keys: they need a passkey or a passphrase to open. */
export function needsKeys(config: AppConfig): boolean {
  return config.walletBackend !== "fake";
}
