#!/usr/bin/env node
import "./stdio-guard.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { adminKeySetting } from "./admin.js";
import { checkEnvNames, loadConfig, loadEnvFiles, positiveInt, type AppConfig } from "./config.js";
import { PasskeyKeys } from "./passkey/index.js";
import { serveHttp, trustedProxyIps } from "./http.js";
import { installEgressGuard } from "./net.js";
import { createRuntime, log } from "./runtime.js";
import { createServer } from "./server.js";
import { EVM_CHAIN_IDS } from "./wallet/evm-chains.js";
import { createWallet, needsKeys, passkeyDerivation } from "./wallet/index.js";
import { createSeed, hasSeed, importSeed } from "./wallet/seed.js";

const HELP = `bitdrum-mcp: self-custodial Lightning payments for AI agents

Usage:
  bitdrum-mcp                 Run the MCP server on stdio (what MCP clients launch)
  bitdrum-mcp serve --http    Run as a remote MCP server (claude.ai connectors, Claude mobile)
  bitdrum-mcp setup           Create the wallet with a passkey (opens your browser)
  bitdrum-mcp setup --mnemonic   Create an encrypted seed-phrase wallet instead (headless)
  bitdrum-mcp setup --import     Import an existing seed phrase (mnemonic mode; paste it when asked)
  bitdrum-mcp status          Show configuration and wallet location

Environment:
  BITDRUM_NETWORK     regtest (default) | mainnet
  BREEZ_API_KEY        Breez API key (required on mainnet; also read from Breez_SDK)
  BITDRUM_KEYS        passkey (default) | mnemonic (only where no AI agent can read this
                      machine's files or this server's environment)
  BITDRUM_PASSPHRASE  setup --mnemonic only (scripted setups); the server asks for it in your browser
  BITDRUM_APPROVAL    auto (default: passkey, else code) | passkey | code | elicit (the client's own dialog)
  BITDRUM_WALLET      breez (default) | wdk (experimental, Tether WDK Spark, regtest only)
                      | fake (offline demo, no real money)
  BITDRUM_NTFY_TOPIC  ntfy.sh topic for confirmation codes (code mode)
  BITDRUM_HOME        Data directory (default ~/.bitdrum)
  GASFREE_API_KEY     With GASFREE_API_SECRET (developer.gasfree.io): a Tron USDT balance
  GASFREE_API_SECRET  that pays USDT on Tron with no TRX (mainnet: Tron; regtest: Nile)
  TESTNET_GASFREE_API_KEY, TESTNET_GASFREE_API_SECRET   The same, for regtest (Nile)
  WDK_API_KEY         Optional Tether WDK Indexer key: mainnet Tron USDT lookups (TronGrid fallback)
  TRONGRID_API_KEY    Optional TronGrid key for the Tron USDT balance's lookups
  BITDRUM_EVM_CHAINS  "all", or e.g. "arbitrum,polygon,plasma": a USDT balance on EVM chains
                      (Tether WDK), one 0x address on all of them. Mainnet only. Fees are paid
                      in each chain's gas coin (USDT0 on Stable, CELO or USDT on Celo). Chains: ${EVM_CHAIN_IDS.join(", ")}
  EVM_RPC_<CHAIN>     Optional RPC URL for one chain, e.g. EVM_RPC_ARBITRUM (default: a public one)
  TEXTILE_LIVE_API    Textile API key: swaps between USDT and cNGN on bsc and celo (needs BITDRUM_EVM_CHAINS)
  BITDRUM_NAIRA_PAYOUTS  on: payouts from cNGN to Nigerian banks through Busha (needs TEXTILE_LIVE_API and bsc)

Hosted mode (serve --http): anyone can create a wallet at the public URL.
  BITDRUM_SECRET      Optional. Connector secret for the single pre-existing owner wallet
  BITDRUM_PUBLIC_URL  Public https origin (defaults to RENDER_EXTERNAL_URL on Render)
  PORT                 Port to listen on (default 8787)
  BITDRUM_MAX_ACTIVE_WALLETS  Wallets open at once (default 20)
  BITDRUM_IDLE_MINUTES        Close a wallet after this long unused (default 20)
  BITDRUM_TRUSTED_PROXY_IPS   Exact proxy peer IPs allowed to set CF-Connecting-IP (default none)

Variables can also go in a .env file in the package root or src/.
`;

async function serveRemote(config: AppConfig): Promise<void> {
  // Approval codes would land in the platform's logs, and an MCP client's own dialog is no check on that client.
  if (needsKeys(config) && (config.keyMode !== "passkey" || (config.approvalMode !== "auto" && config.approvalMode !== "passkey"))) {
    throw new Error("Hosted mode (serve --http) only runs passkey wallets with passkey approvals: unset BITDRUM_KEYS and BITDRUM_APPROVAL.");
  }
  const secret = process.env.BITDRUM_SECRET || undefined;
  if (secret !== undefined && (secret.length < 24 || !/^[A-Za-z0-9_-]+$/.test(secret))) {
    throw new Error("BITDRUM_SECRET must be at least 24 characters of letters, digits, - or _. It guards the owner's connector URL.");
  }
  const port = positiveInt("PORT", process.env.PORT, 8787);
  const origin = (process.env.BITDRUM_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/+$/, "");
  if (!origin.startsWith("https://") && !origin.startsWith("http://localhost")) {
    throw new Error(`The public URL must be https (got ${origin}). Passkeys only work on secure origins.`);
  }
  // Just scheme, host and port: it is written into pages and compared with Origin headers (audit L5).
  if (URL.canParse(origin) === false || new URL(origin).origin !== origin) {
    throw new Error(`The public URL must be an origin like https://bitdrum.xyz, with no path (got ${origin}).`);
  }
  // Cashback is read here, in hosted mode only: a bad cashback setting is logged and leaves it off.
  const cashback = (await import("./cashback.js")).cashbackSetting(process.env, config.network, config.evmUsdt?.chains ?? [], log);
  // Airtime too, the same way.
  const airtime = (await import("./airtime.js")).airtimeSetting(process.env, config.network, config.evmUsdt?.chains ?? [], log);
  const { server, hub } = await serveHttp({ ...config, ...(cashback ? { cashback } : {}), ...(airtime ? { airtime } : {}) }, {
    port,
    origin,
    // Served at http://localhost (Bitdrum as its own user on this machine): reachable from this machine only.
    host: new URL(origin).hostname === "localhost" ? "127.0.0.1" : "0.0.0.0",
    ownerSecret: secret,
    maxActive: positiveInt("BITDRUM_MAX_ACTIVE_WALLETS", process.env.BITDRUM_MAX_ACTIVE_WALLETS, 20),
    idleMs: positiveInt("BITDRUM_IDLE_MINUTES", process.env.BITDRUM_IDLE_MINUTES, 20) * 60_000,
    // An explicit public URL (a custom domain) is canonical; send the platform address there.
    canonicalRedirect: Boolean(process.env.BITDRUM_PUBLIC_URL),
    trustedProxyIps: trustedProxyIps(process.env.BITDRUM_TRUSTED_PROXY_IPS),
    adminKey: adminKeySetting(process.env.BITDRUM_ADMIN_KEY, log),
  });
  log(`hosted mode ready (${config.network}, passkey domain: ${new URL(origin).hostname}, ${hub.stats.users} users)`);
  const shutdown = async () => {
    server.close();
    await hub.shutdown().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * The encrypted seed file sits where an agent on this machine can read it,
 * so the passphrase is all that protects it: it's typed by the human, never
 * stored, and must resist offline guessing.
 */
const MNEMONIC_WARNING =
  "Mnemonic mode: the encrypted seed file is readable by anything that can read this machine's files, so your passphrase is what protects it. " +
  "Bitdrum asks for it in your browser and never stores it. Passkey mode, or running Bitdrum as its own user, is stronger next to an AI agent.";
const MIN_NEW_PASSPHRASE = 12;

async function serve(config: AppConfig): Promise<void> {
  if (needsKeys(config) && config.keyMode === "mnemonic") log(MNEMONIC_WARNING);
  if (config.approvalMode === "elicit") {
    log("Elicit approvals: your MCP client shows the approval dialog, so a compromised or buggy client could approve payments by itself. Prefer passkey approvals for real money.");
  }
  const rt = await createRuntime(config);
  const server = createServer(rt);
  await server.connect(new StdioServerTransport());
  log(`MCP server ready (${config.network}, keys: ${config.walletBackend === "fake" ? "fake" : config.keyMode}, approval: ${config.approvalMode})`);
  const shutdown = async () => {
    await rt.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
}

async function setup(config: AppConfig, args: string[]): Promise<void> {
  const out = (msg = "") => process.stdout.write(`${msg}\n`);
  if (config.walletBackend === "fake") {
    out("BITDRUM_WALLET=fake needs no setup.");
    return printClientConfig(config, out);
  }
  if (config.network === "mainnet" && !config.breezApiKey) throw new Error("Set BREEZ_API_KEY before creating a mainnet wallet.");
  const importIdx = args.indexOf("--import");
  const mnemonicMode = args.includes("--mnemonic") || importIdx >= 0 || config.keyMode === "mnemonic";

  out(`Network: ${config.network}`);
  out(`Data:    ${config.dataDir}`);
  out();

  let seed;
  if (mnemonicMode) {
    out(MNEMONIC_WARNING);
    out();
    // Kept out of the environment the server runs in: asked for here, and in the browser at each unlock.
    let passphrase = config.passphrase;
    if (passphrase) {
      out("Using BITDRUM_PASSPHRASE for this setup only. Don't put it in your MCP client config: the server refuses it there.");
    } else {
      passphrase = await readHidden(`Choose a wallet passphrase (at least ${MIN_NEW_PASSPHRASE} characters, hidden): `);
      if ((await readHidden("Type it again: ")) !== passphrase) throw new Error("The passphrases didn't match. Nothing was created.");
    }
    if (passphrase.length < MIN_NEW_PASSPHRASE) {
      throw new Error(`Use a passphrase of at least ${MIN_NEW_PASSPHRASE} characters: it is all that protects the seed file from offline guessing.`);
    }
    if (importIdx >= 0) {
      let words = args[importIdx + 1];
      if (words && !words.startsWith("--")) {
        out("Note: a seed phrase typed on the command line can end up in your shell history. Next time, run --import and paste it when asked.");
      } else {
        words = await readHidden("Seed phrase (hidden): ");
      }
      if (!words) throw new Error("No seed phrase given.");
      importSeed(config.dataDir, passphrase, words);
      out("Imported your seed phrase (encrypted with BITDRUM_PASSPHRASE).");
      seed = { type: "mnemonic" as const, mnemonic: words.trim().toLowerCase().split(/\s+/).join(" ") };
    } else {
      // The words are shown once; keep them out of logs and out of an agent's tool output.
      if (!process.stdout.isTTY) throw new Error("Run `setup --mnemonic` in a terminal: it shows your 12 words once, and they shouldn't land in a log or an agent's output.");
      const mnemonic = createSeed(config.dataDir, passphrase);
      out("Wallet created. Write down these 12 words: they are the only backup of your funds.");
      out();
      out(`   ${mnemonic}`);
      out();
      seed = { type: "mnemonic" as const, mnemonic };
    }
    out("Set BITDRUM_KEYS=mnemonic in your MCP client config, without the passphrase: Bitdrum asks for it in your browser when the wallet unlocks.");
  } else {
    if (PasskeyKeys.exists(config.dataDir) || hasSeed(config.dataDir)) {
      out(`A wallet already exists in ${config.dataDir}. Nothing to do.`);
      return printClientConfig(config, out);
    }
    const keys = new PasskeyKeys({ dataDir: config.dataDir, apiKey: config.breezApiKey, derivation: passkeyDerivation(config), log });
    await keys.bridge.start();
    out("Opening your browser to create a passkey for this wallet.");
    out(`If it doesn't open, visit: ${keys.bridge.url}`);
    out("You'll be asked twice: once to create the passkey, once to enable payment approvals.");
    try {
      seed = await keys.register();
    } finally {
      await keys.close();
    }
    out();
    out("Passkey created. Your passkey is your wallet key: no seed phrase is stored on disk.");
    out("Save a recovery phrase too, in case you lose it: while Bitdrum runs, the wallet_status tool gives the link to its page.");
  }

  out();
  out(`Connecting to ${config.walletBackend} to check the wallet…`);
  const wallet = await createWallet(config, seed);
  try {
    const bal = await wallet.getBalance({ ownBalances: false });
    const spark = await wallet.receive("spark");
    out(`Balance:       ${bal.sats} sats`);
    out(`Spark address: ${spark.paymentRequest}`);
    if (config.network === "regtest") out("Get test funds: https://app.lightspark.com/regtest-faucet (use fund_wallet with method onchain)");
  } finally {
    await wallet.close();
  }
  out();
  printClientConfig(config, out);
}

/** Reads a line without echoing it (or all of stdin, when it's piped). */
async function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let data = "";
    for await (const chunk of stdin) data += String(chunk);
    return data.trim();
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (err?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (err) reject(err);
      else resolve(value.trim());
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") return finish();
        if (c === "\u0003") return finish(new Error("Cancelled."));
        value = c === "\u007f" ? value.slice(0, -1) : value + c;
      }
    };
    stdin.on("data", onData);
  });
}

function printClientConfig(config: AppConfig, out: (m?: string) => void): void {
  const self = fileURLToPath(import.meta.url);
  const isTs = self.endsWith(".ts");
  const command = isTs ? "npx" : "node";
  const cmdArgs = isTs ? ["tsx", self] : [self];
  const env: Record<string, string> = { BITDRUM_NETWORK: config.network };
  if (config.walletBackend !== "breez") env.BITDRUM_WALLET = config.walletBackend;
  if (config.keyMode === "mnemonic") env.BITDRUM_KEYS = "mnemonic";
  out("Add Bitdrum to Claude Code:");
  out(`  claude mcp add bitdrum ${Object.entries(env).map(([k, v]) => `-e ${k}=${v}`).join(" ")} -- ${command} ${cmdArgs.join(" ")}`);
  out();
  out("Or to Claude Desktop (claude_desktop_config.json):");
  out(JSON.stringify({ mcpServers: { bitdrum: { command, args: cmdArgs, env } } }, null, 2));
  out();
  out(`The Breez API key is read from ${path.join(path.dirname(self), "..", ".env")} or src/.env, so it doesn't need to be in the client config.`);
}

function status(config: AppConfig): void {
  const exists = config.keyMode === "passkey" ? PasskeyKeys.exists(config.dataDir) : hasSeed(config.dataDir);
  process.stdout.write(
    JSON.stringify(
      {
        network: config.network,
        wallet_backend: config.walletBackend,
        keys: config.keyMode,
        approval: config.approvalMode,
        data_dir: config.dataDir,
        wallet_exists: config.walletBackend === "fake" || exists,
        breez_api_key: config.breezApiKey ? "set" : "missing",
      },
      null,
      2,
    ) + "\n",
  );
}

async function main(): Promise<void> {
  // Before anything can make a request: the SDK fetches agent-chosen URLs.
  installEgressGuard();
  loadEnvFiles();
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return void process.stdout.write(HELP);
  checkEnvNames();
  const config = loadConfig();
  switch (cmd) {
    case undefined:
    case "serve":
      return rest.includes("--http") ? serveRemote(config) : serve(config);
    case "setup":
      await setup(config, rest);
      process.exit(0);
    case "status":
      return status(config);
    default:
      process.stderr.write(`Unknown command "${cmd}".\n\n${HELP}`);
      process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`bitdrum: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
