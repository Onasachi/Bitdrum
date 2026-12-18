/**
 * Agent IDs: ERC-8004 IDs in Celo's public identity registry, read and
 * checked with remesso-sdk.
 *
 * Bitdrum signs and sends its own transactions (journaled, with the wallet's
 * fee choice and limits), so the SDK is built here with an account that can
 * name the wallet but refuses to sign. Everything the SDK checks about an ID
 * (where it is paid, which tokens it accepts, whether a sender's ID is this
 * wallet, what a payment proves) still runs in the SDK. Where an ID is paid
 * comes only from the registry's getAgentWallet, through the SDK: never from a
 * registration file, a page or a message.
 */
import { Interface, getAddress } from "ethers";
import { REGISTRY, createRemesso, findToken, registrationFile, type AgentPaymentProof, type AgentVerifyInput, type FoundAgent, type RegisterAgentInput } from "remesso-sdk";
import { managedSigner } from "remesso-sdk/signers";
import { UserError } from "../errors.js";
import { SCHEDULE_TOKEN } from "./schedules.js";

export const AGENT_REGISTRY = getAddress(REGISTRY);
const REGISTRY_IFACE = new Interface([
  "function register(string agentURI) returns (uint256 agentId)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);
const REGISTERED = REGISTRY_IFACE.getEvent("Registered")!;

/** What Bitdrum asks of the registry. In production it is remesso-sdk's `agents`; in tests, a fake. */
export interface AgentDirectory {
  find(agentId: bigint | string): Promise<FoundAgent>;
  /** Refuses unless `from`'s registered wallet is the signing wallet. */
  assertSender(input: { from: bigint | string; funding: "wallet" }): Promise<{ agentId: bigint; wallet: string }>;
  verifyPayment(input: AgentVerifyInput): Promise<AgentPaymentProof>;
}

/** The SDK's agents for this wallet: it reads the chain at `rpcUrl` and can name `address`, but never signs. */
export function sdkAgents(rpcUrl: string, address: string): AgentDirectory {
  const refuse = async (): Promise<never> => {
    throw new Error("Bitdrum sends its own transactions; the SDK here only reads and checks.");
  };
  const account = managedSigner({ address, signTransaction: refuse, signTypedData: refuse });
  const remesso = createRemesso({ account, rpcUrl });
  return {
    find: (id) => remesso.agents.find(id),
    assertSender: (input) => remesso.agents.assertSender(input),
    verifyPayment: (input) => remesso.agents.verifyPayment(input),
  };
}

/** An agent ID as given by a human or an agent: a whole number. */
export function agentIdText(value: unknown, name = "agent ID"): string {
  const s = String(value ?? "").trim().replace(/^#/, "");
  if (!/^\d{1,30}$/.test(s) || /^0+$/.test(s)) throw new UserError(`The ${name} must be a whole number, like 42.`);
  return BigInt(s).toString();
}

/** The registration file and the calldata that mints it. Validates through the SDK. */
export function registration(input: RegisterAgentInput): { uri: string; data: string; accepts: string[] } {
  let file: { doc: Record<string, unknown>; uri: string };
  try {
    file = registrationFile(input);
  } catch (err) {
    throw new UserError(`That agent ID can't be registered: ${(err as Error).message}.`);
  }
  const services = (file.doc.services as Array<{ assets: Array<{ asset: string }> }>) ?? [];
  const accepts = services.flatMap((s) => s.assets.map((a) => tokenName(a.asset)));
  return { uri: file.uri, data: registerData(file.uri), accepts };
}

/** The calldata that mints an ID with exactly this registration file. */
export function registerData(uri: string): string {
  return REGISTRY_IFACE.encodeFunctionData("register", [uri]);
}

/** The ID the registry minted to `owner` in this receipt, read only from the registry's own log. */
export function agentIdFromLogs(logs: ReadonlyArray<{ address: string; topics: readonly string[]; data: string }> | undefined, owner: string): bigint | undefined {
  for (const log of logs ?? []) {
    if (getAddress(log.address) !== AGENT_REGISTRY || log.topics[0] !== REGISTERED.topicHash) continue;
    try {
      const ev = REGISTRY_IFACE.decodeEventLog(REGISTERED, log.data, log.topics);
      if (getAddress(String(ev.owner)) === getAddress(owner)) return BigInt(ev.agentId);
    } catch {
      continue;
    }
  }
  return undefined;
}

/** A token's symbol where the SDK knows it, else its address. */
export function tokenName(address: string): string {
  return findToken(address)?.symbol ?? address;
}

/** Whether an agent's payee profile accepts USDT on Celo, matched by the token's address. */
export function acceptsUsdt(found: FoundAgent): boolean {
  const usdt = SCHEDULE_TOKEN.address.toLowerCase();
  return !!found.profile?.assets.some((a) => a.network === "eip155:42220" && a.asset.toLowerCase() === usdt);
}

/** The SDK's refusals, in plain words, so the human sees why nothing was sent. */
export function agentError(err: unknown): never {
  if (err instanceof UserError) throw err;
  const e = err as { code?: string; message?: string };
  const said = String(e?.message ?? err).slice(0, 300);
  if (e?.code && ["refused", "conflict", "invalid", "not_found"].includes(e.code)) throw new UserError(`The agent ID check refused this: ${said}. Nothing was sent.`);
  throw err;
}
