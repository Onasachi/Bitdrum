/**
 * A GasFree account for a self-custodial wallet: everything WDK's GasFree
 * account does except signing. Balances, the GasFree account and its fee
 * come from WDK's read-only account, and the signed API requests use the
 * server's GasFree credentials; the permit itself, the only thing that moves
 * money, is signed on the owner's page (signTronPermitRemotely). The permit
 * is built exactly as WDK builds it (wallet-account-tron-gasfree.js).
 */
import type { PageSigner } from "../signer/remote.js";
import { signTronPermitRemotely } from "../signer/remote.js";
import type { TronPermit } from "../signer/sign.js";
import type { GasFreeAccount } from "./tron.js";

/** WDK's: a permit stays valid this long. */
const TOKEN_TRANSFER_DEADLINE = 300;
const TOKEN_TRANSFER_SIGNATURE_VERSION = 1;

/** What Bitdrum uses of WDK's read-only GasFree account. */
export interface ReadOnlyGasFree {
  getAddress(): Promise<string>;
  getTokenBalance(token: string): Promise<bigint>;
  _getGasfreeAccount(): Promise<{ nonce: number; active?: boolean }>;
  _quoteTransferWithAccount(account: { nonce: number; active?: boolean }, o: { token: string }): Promise<{ fee: bigint }>;
  _sendRequestToGasfreeProvider(method: "GET" | "POST", path: string, body?: unknown): Promise<{ json(): Promise<unknown> }>;
}

export class RemoteGasFreeAccount implements GasFreeAccount {
  readonly _ownerAccount: { getAddress(): Promise<string> };

  constructor(
    private readonly ro: ReadOnlyGasFree,
    private readonly owner: string,
    private readonly config: { chainId: number; serviceProvider: string; verifyingContract: string },
    private readonly page: PageSigner,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this._ownerAccount = { getAddress: async () => this.owner };
  }

  getAddress(): Promise<string> {
    return this.ro.getAddress();
  }

  getTokenBalance(token: string): Promise<bigint> {
    return this.ro.getTokenBalance(token);
  }

  async transfer(o: { token: string; recipient: string; amount: bigint }, c: { transferMaxFee: bigint }): Promise<{ hash: string; fee: bigint }> {
    const account = await this.ro._getGasfreeAccount();
    const { fee } = await this.ro._quoteTransferWithAccount(account, { token: o.token });
    // As WDK does: nothing is signed if the provider's fee is now above the approved one.
    if (fee > c.transferMaxFee) throw new Error("The transfer operation exceeds the transfer max fee.");
    const permit: TronPermit = {
      domain: { name: "GasFreeController", version: "V1.0.0", chainId: `${this.config.chainId}`, verifyingContract: this.config.verifyingContract },
      message: {
        token: o.token,
        serviceProvider: this.config.serviceProvider,
        user: this.owner,
        receiver: o.recipient,
        value: o.amount.toString(),
        maxFee: fee.toString(),
        deadline: this.now() + TOKEN_TRANSFER_DEADLINE,
        version: TOKEN_TRANSFER_SIGNATURE_VERSION,
        nonce: account.nonce,
      },
    };
    // The payment's Tron payout is the plan's first (only) Tron spend.
    const signature = await signTronPermitRemotely(this.page, this.owner, permit, 0);
    const response = await this.ro._sendRequestToGasfreeProvider("POST", "/api/v1/gasfree/submit", { ...permit.message, sig: signature.slice(2) });
    const resp = (await response.json()) as { code?: number; reason?: string; data?: { id: string; estimatedTransferFee: string | number; estimatedActivateFee?: string | number } };
    if (resp.code !== 200 || !resp.data) throw new Error(resp.reason ?? "GasFree refused the transfer");
    return { hash: resp.data.id, fee: BigInt(resp.data.estimatedTransferFee) + BigInt(resp.data.estimatedActivateFee || 0) };
  }

  dispose(): void {}
}
