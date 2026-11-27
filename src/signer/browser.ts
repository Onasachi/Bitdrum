/**
 * The passkey page's signer, bundled into /signer.js (scripts/build-signer.mjs).
 * It turns the wallet PRF from the human's passkey into keys that never leave
 * this page, keeps the plans the human approved, and signs only what fits
 * them. Nothing here talks to the network; the page carries jobs and answers.
 */
import { formatUnits, getAddress } from "ethers";
import { EVM_CHAINS } from "../wallet/evm-chains.js";
import { SWAP_VENUES } from "../wallet/swap-pairs.js";
import { custodyAnswer, type CustodyAnswer, type CustodyRequest } from "./custody.js";
import { breezMnemonic, deriveWalletKeys, nativeMnemonic, wipe, type WalletKeys } from "./keys.js";
import type { SignPlan } from "./plan.js";
import type { SignJob } from "./remote.js";
import { evmTxFromJson, signEvmTransaction, signEvmTypedData, signTronPermit } from "./sign.js";
import { PlanLedger, Refused, type SignerNetwork } from "./verify.js";

export { Refused } from "./verify.js";

export type PageCustodyRequest = CustodyRequest & { plan?: SignPlan; network?: SignerNetwork };

/** The keys and approvals one open page holds. None of it is ever sent to the server. */
export class PageSession {
  private keys?: WalletKeys;
  private readonly ledgers = new Map<string, PlanLedger>();

  /** Right after the passkey ceremony: the wallet PRF becomes keys here and goes no further. */
  async open(walletPrf: Uint8Array, req: PageCustodyRequest): Promise<CustodyAnswer> {
    const mnemonic = req.bytes === 32 ? nativeMnemonic(walletPrf) : breezMnemonic(walletPrf);
    walletPrf.fill(0);
    const keys = deriveWalletKeys(mnemonic);
    const answer = await custodyAnswer(keys, mnemonic, req);
    // Another approval on this page replaces the keys only once the new ones are proven.
    if (this.keys && this.keys.evm.address !== keys.evm.address) this.ledgers.clear();
    wipe(this.keys);
    this.keys = keys;
    if (req.plan) this.ledgers.set(req.plan.id, new PlanLedger(req.plan, answer.addresses, req.network ?? "mainnet"));
    return answer;
  }

  /** Signs one step of an approved payment, or refuses with the reason. */
  async sign(job: SignJob): Promise<string> {
    const keys = this.keys;
    if (!keys) throw new Refused("this page holds no approval; approve the payment here first");
    const ledger = this.ledgers.get(job.planId);
    if (!ledger) throw new Refused("this page didn't approve that payment");
    if (job.kind === "evm") {
      const tx = evmTxFromJson(job.tx);
      ledger.checkEvmTx({ opId: `${tx.chainId}:${tx.nonce}`, tx });
      return signEvmTransaction(tx, keys.evm.privateKey);
    }
    if (job.kind === "typed") {
      ledger.checkTypedData(job.data);
      return signEvmTypedData(job.data, keys.evm.privateKey);
    }
    if (job.kind === "tron") {
      ledger.checkTronPermit({ opId: `tron:${job.permit.message.nonce}`, permit: job.permit, use: job.use });
      return signTronPermit(job.permit, keys.tron.privateKey);
    }
    throw new Refused("that isn't something this page signs");
  }

  /** Forgets the keys and approvals: on leaving the page, or when the work is done. */
  close(): void {
    wipe(this.keys);
    this.keys = undefined;
    this.ledgers.clear();
  }
}

interface TokenInfo {
  symbol: string;
  decimals: number;
}

const CHAINS = Object.values(EVM_CHAINS);
const chainOf = (chainId: number) => CHAINS.find((c) => c.chainId === chainId && !c.id.endsWith("-bridged"));

function tokenInfo(chainId: number, address: string): TokenInfo | undefined {
  const a = getAddress(address);
  for (const c of CHAINS) if (c.chainId === chainId && getAddress(c.usdt) === a) return { symbol: c.id.endsWith("-bridged") ? "USDT (bridged)" : "USDT", decimals: c.decimals };
  const venue = SWAP_VENUES[chainOf(chainId)?.id ?? ""];
  const t = venue?.tokens.find((x) => getAddress(x.address) === a);
  return t ? { symbol: t.symbol, decimals: t.decimals } : undefined;
}

const amount = (units: string, t: TokenInfo | undefined) => (t ? `${Number(formatUnits(BigInt(units), t.decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${t.symbol}` : `${units} units of an unknown token`);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const PARTNERS: Record<string, string> = { layerswap: "Layerswap's deposit address", busha: "Busha's deposit address", paycrest: "Paycrest's order address", "bitdrum-fee": "Bitdrum's fee address" };

/**
 * What an approval lets this page sign, in words, worked out here from the
 * plan itself rather than from the server's text: the human approves what
 * the page will actually enforce.
 */
export function describePlan(plan: SignPlan): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  for (const s of plan.spends) {
    const chain = chainOf(s.chainId)?.name ?? `chain ${s.chainId}`;
    const to = "address" in s.to ? short(getAddress(s.to.address)) : PARTNERS[s.to.partner] ?? s.to.partner;
    rows.push({ label: "Pays at most", value: `${amount(s.maxUnits, tokenInfo(s.chainId, s.token))} on ${chain}, to ${to}` });
  }
  for (const s of plan.swaps) {
    const chain = chainOf(s.chainId)?.name ?? `chain ${s.chainId}`;
    rows.push({ label: "Swaps at most", value: `${amount(s.maxSell, tokenInfo(s.chainId, s.sell))} for at least ${amount(s.minBuy, tokenInfo(s.chainId, s.buy))} on ${chain}` });
  }
  for (const t of plan.tron) rows.push({ label: "Pays at most", value: `${amount(t.maxUnits, { symbol: "USDT", decimals: 6 })} on Tron, to ${short(t.to)}, fee at most ${amount(t.maxFeeUnits, { symbol: "USDT", decimals: 6 })}` });
  for (const g of plan.gas) {
    const chain = chainOf(g.chainId);
    rows.push({ label: "Network fees", value: `at most ${amount(g.maxUnits, { symbol: g.asset === "usdt" ? "USDT" : chain?.gas ?? "gas", decimals: 18 })} on ${chain?.name ?? `chain ${g.chainId}`}` });
  }
  return rows;
}
