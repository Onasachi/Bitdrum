/**
 * Jupiter's swap API: the best route across Solana's exchanges for a swap,
 * and the transaction that runs it. Its free host by default; JUPITER_API_KEY
 * moves to the keyed host with higher limits. Nothing it returns is trusted:
 * verify.ts checks the transaction before it's signed.
 */
import { base64 } from "@scure/base";

export const JUPITER_FREE_API = "https://lite-api.jup.ag/swap/v1";
export const JUPITER_KEYED_API = "https://api.jup.ag/swap/v1";

export interface JupiterQuote {
  inputMint: string;
  outputMint: string;
  inAmount: bigint;
  outAmount: bigint;
  /** The least the route pays with its slippage, as Jupiter computed it. */
  otherAmountThreshold: bigint;
  slippageBps: number;
  priceImpactPct: number;
  /** The exchanges the route goes through, e.g. ["Meteora", "Orca"]. */
  venues: string[];
  /** Jupiter's own response, sent back unchanged to build the transaction. */
  raw: Record<string, unknown>;
}

export class JupiterError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "JupiterError";
  }
}

export class Jupiter {
  private readonly base: string;
  private readonly headers: Record<string, string>;

  constructor(
    opts: { apiKey?: string; base?: string } = {},
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.base = opts.base ?? (opts.apiKey ? JUPITER_KEYED_API : JUPITER_FREE_API);
    this.headers = { accept: "application/json", ...(opts.apiKey ? { "x-api-key": opts.apiKey } : {}) };
  }

  /** The best exact-in route for selling `amount` base units. */
  async quote(input: { inputMint: string; outputMint: string; amount: bigint; slippageBps: number }): Promise<JupiterQuote> {
    const q = new URLSearchParams({
      inputMint: input.inputMint,
      outputMint: input.outputMint,
      amount: input.amount.toString(),
      slippageBps: String(input.slippageBps),
      swapMode: "ExactIn",
      // Routes only through liquid in-between tokens, so a route can't hop through a thin one.
      restrictIntermediateTokens: "true",
    });
    const raw = await this.json(`${this.base}/quote?${q}`, { headers: this.headers });
    const num = (v: unknown, what: string): bigint => {
      if (typeof v !== "string" || !/^\d+$/.test(v)) throw new JupiterError(`Jupiter's quote has no ${what}.`);
      return BigInt(v);
    };
    if (raw.inputMint !== input.inputMint || raw.outputMint !== input.outputMint) throw new JupiterError("Jupiter quoted a different pair than was asked.");
    const inAmount = num(raw.inAmount, "amount in");
    if (inAmount !== input.amount) throw new JupiterError("Jupiter quoted a different amount than was asked.");
    const plan = Array.isArray(raw.routePlan) ? (raw.routePlan as Array<{ swapInfo?: { label?: unknown } }>) : [];
    return {
      inputMint: input.inputMint,
      outputMint: input.outputMint,
      inAmount,
      outAmount: num(raw.outAmount, "amount out"),
      otherAmountThreshold: num(raw.otherAmountThreshold, "minimum"),
      slippageBps: Number(raw.slippageBps),
      priceImpactPct: Number(raw.priceImpactPct ?? 0),
      venues: [...new Set(plan.map((s) => (typeof s.swapInfo?.label === "string" ? s.swapInfo.label : "")).filter(Boolean))],
      raw,
    };
  }

  /**
   * The transaction for a quote, paid for and signed by `owner`, with its
   * priority fee capped at `maxPriorityLamports`. SOL is wrapped and
   * unwrapped inside it, so SOL arrives as SOL.
   */
  async swapTransaction(quote: JupiterQuote, owner: string, maxPriorityLamports: number): Promise<{ transaction: Uint8Array; lastValidBlockHeight: number }> {
    const body = {
      quoteResponse: quote.raw,
      userPublicKey: owner,
      wrapAndUnwrapSol: true,
      // Jupiter simulates for a tighter compute limit, which lowers the priority fee.
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: maxPriorityLamports, priorityLevel: "medium" } },
    };
    const raw = await this.json(`${this.base}/swap`, { method: "POST", headers: { ...this.headers, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (typeof raw.swapTransaction !== "string") throw new JupiterError("Jupiter didn't return a transaction.");
    const height = Number(raw.lastValidBlockHeight);
    if (!Number.isSafeInteger(height) || height <= 0) throw new JupiterError("Jupiter's transaction has no expiry.");
    return { transaction: base64.decode(raw.swapTransaction), lastValidBlockHeight: height };
  }

  private async json(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(15_000) });
      // Read inside the timeout's reach: a body that stalls is no answer either.
      text = await res.text();
    } catch (err) {
      throw new JupiterError(`Jupiter didn't answer: ${err instanceof Error ? err.message : String(err)}`);
    }
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Not JSON: reported below with the status.
    }
    if (!res.ok) {
      const code = typeof body.errorCode === "string" ? body.errorCode : undefined;
      const message = typeof body.error === "string" ? body.error : `Jupiter answered ${res.status}.`;
      throw new JupiterError(message, code);
    }
    return body;
  }
}
