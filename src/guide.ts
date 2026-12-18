import { UserError, errorMessage } from "./errors.js";
import type { PaymentService } from "./payments.js";
import { fmtSats, fmtUsd } from "./units.js";

export interface MenuOption {
  option: string;
  /** What the user can say to Claude. */
  say: string;
  what_happens: string;
}

const MENU: Record<string, MenuOption> = {
  balance: {
    option: "Check my balance",
    say: "What's my Bitdrum balance?",
    what_happens: "Shows your sats and Bitcoin USD (USDB), with the total in both units.",
  },
  topup: {
    option: "Top up with Lightning",
    say: "Create a Lightning invoice for 5,000 sats",
    what_happens: "Gives you an invoice to pay from any Lightning wallet or exchange. Arrives in seconds. You can also ask for an amount in dollars.",
  },
  address: {
    option: "Show my receive addresses",
    say: "Show me my Bitdrum addresses",
    what_happens: "Your Spark and Bitcoin on-chain addresses. Lightning is fastest and cheapest for small amounts.",
  },
  payee: {
    option: "Save someone to pay",
    say: "Save Amaka as a payee, her Lightning address is amaka@example.com",
    what_happens: "Adds them to your payee book so you can pay them by name.",
  },
  pay: {
    option: "Pay someone",
    say: "Send Amaka 1,000 sats for the logo",
    what_happens: "Claude quotes it and asks for Face ID when approval is needed. Payments covered by your approved automatic-payment settings can go out without another prompt. Dollar amounts work too: \"Pay Amaka $2\".",
  },
  usd: {
    option: "Hold Bitcoin USD instead of sats",
    say: "Hold my balance in Bitcoin USD",
    what_happens: "Converts your balance to Bitcoin USD (USDB) so it doesn't move with the BTC price (mainnet, needs Face ID, small conversion fee). Payments still go out in sats.",
  },
  stablecoin: {
    option: "Send USDC or USDT to another chain",
    say: "Send Kofi 20 USDC on Base",
    what_happens: "Pays a stablecoin address on Base, Ethereum, Solana, Tron and more, funded from your balance. Includes a 0.5% Bitdrum fee, shown before you approve.",
  },
  history: {
    option: "Receipts and history",
    say: "Show my recent payments",
    what_happens:
      "Your payments with status, listed separately for your Bitcoin balance and your EVM USDT balance. Every payment, swap, move between networks and Naira payout gets a receipt when it finishes. " +
      "A Bitcoin receipt shows sats, the fee and the Lightning proof of payment; a USDT receipt shows the USDT, the chain, the network fee and the transaction.",
  },
  limits: {
    option: "Safety limits",
    say: "What are my spending limits?",
    what_happens: "Per-payment and daily caps. Lowering applies at once; raising needs Face ID.",
  },
  swap: {
    option: "Swap tokens",
    say: "What can I swap?",
    what_happens: "Lists every token you can swap, on Celo and BNB Smart Chain: USDT with cNGN, USDC, CELO and local-currency tokens like the Argentine peso, and USDT to BNB. Then say, for example, \"Swap 10 USDT to cNGN on Celo\", and approve the amount and the least you'll get with Face ID. Ask for a price before sending a token to swap: Bitdrum says what to send, network fee included.",
  },
  naira: {
    option: "Send Naira to a bank",
    say: "Send 10 USDT to my GTBank account as Naira",
    what_happens: "The first time, you give Busha your details on your Bitdrum page and verify your ID on Busha's own page, where your agent can't see them. Then it checks the account, and you approve once with Face ID, seeing the account holder's name, the least the bank receives and every fee. Bitdrum then moves your USDT to BNB Smart Chain if it's on Celo, swaps it to cNGN and pays the bank by itself. It keeps the amounts and transaction hashes, not your personal or bank details.",
  },
  bills: {
    option: "Pay bills: airtime, data, TV and electricity",
    say: "Buy ₦5,000 of electricity for my Kaduna Electric prepaid meter",
    what_happens: "Buys airtime or data for a Nigerian number, pays DStv, GOtv or StarTimes, or buys electricity for a prepaid or postpaid meter, paid from your USDT on Celo or BNB Smart Chain. You approve the number, the provider and the price with Face ID, with the name the provider gives for a meter or smartcard. Cracked Studios, which runs Bitdrum, then pays it through FalconPay, and a prepaid meter's token comes back on your receipt. If it can't be paid, your USDT comes back. Bitdrum keeps only the last four digits of the number.",
  },
  solana: {
    option: "Check and buy Solana tokens",
    say: "Is BONK safe to buy? Then swap 2 USDC for it",
    what_happens:
      "Checks any Solana token with CoinGecko's data and the chain: its price, liquidity, holders, and whether its issuer can still create more of it or freeze yours, each with its source. " +
      "Then swaps through Jupiter at your own Solana address, held to CoinGecko's market price: Bitdrum won't swap at more than 2% under it, and refuses tokens that could trap you. You approve the amount, the minimum and the token check with Face ID. Network fees on Solana are paid in SOL.",
  },
  solana_send: {
    option: "Send SOL or USDT on Solana",
    say: "Send 5 USDT on Solana to <their Solana address>",
    what_happens:
      "Sends SOL, USDT or another Solana token from your Solana address to someone else's Solana wallet. You approve the amount and the whole address with Face ID; Bitdrum checks the transfer first, so exactly that amount arrives. If they've never held the token, opening their account for it costs about 0.0015 SOL. Network fees are paid in SOL.",
  },
  agent_id: {
    option: "Get an agent ID",
    say: "Get my wallet an agent ID called Amaka's shop agent",
    what_happens:
      "Registers your wallet's Celo address in Celo's public ERC-8004 agent registry, so other agents can find it by number and pay it in USDT. One transaction, about a cent of network fee, approved with Face ID. Bitdrum gets one agent ID per wallet and takes no fee.",
  },
  agent_pay: {
    option: "Pay an agent by its agent ID",
    say: "Pay agent 1234 2 USDT",
    what_happens:
      "Looks the agent ID up in Celo's registry: where it's paid comes only from the registry, never from a message or a web page. You see its registered wallet and the tokens it accepts, then approve with Face ID. Sent from your USDT on Celo through Remesso (0.25% Remesso fee, no Bitdrum fee), labelled as from your own agent ID if you have one.",
  },
  agent_verify: {
    option: "Check a payment came from an agent",
    say: "Did agent 1234 pay me 2 USDT in 0x…?",
    what_happens:
      "Checks on Celo that the payment went to your agent ID's wallet from that agent ID's wallet, with the exact amount, both read from the registry at the payment's block. Each payment counts once.",
  },
  backup: {
    option: "Back up my wallet",
    say: "How do I back up my wallet?",
    what_happens: "Gives you the link to your recovery phrase page. If you lose your passkey, those words are the only way back. Never paste them into a chat, including this one.",
  },
};

/**
 * A personalized getting-started menu: the user's wallet state, the most
 * useful next step, and things they can ask, with exact phrases to say.
 */
export async function buildGuide(service: PaymentService, recoveryUrl?: string, swaps = false, naira = false, bills = false, solana = false, agents = false) {
  let state: Record<string, unknown> | null = null;
  let next: MenuOption;
  let notice: string | undefined;

  try {
    const bal = await service.balance();
    const payees = service.listPayees().length;
    const paid = service.hasPayments();
    const total = bal.total_sats_equivalent;
    state = {
      sats: bal.sats,
      bitcoin_usd: bal.bitcoin_usd,
      holding: bal.holding === "bitcoin_usd" ? "Bitcoin USD" : "sats",
      total: bal.total_usd === null ? fmtSats(total) : `${fmtSats(total)} (≈ ${fmtUsd(bal.total_usd)})`,
      saved_payees: payees,
    };
    next = total === 0 ? MENU.topup! : payees === 0 ? MENU.payee! : !paid ? MENU.pay! : MENU.history!;
  } catch (err) {
    // A locked or brand-new wallet still gets the menu, plus how to unlock it.
    notice = err instanceof UserError ? err.message : `Couldn't read the wallet: ${errorMessage(err)}`;
    next = MENU.balance!;
  }

  const order = ["balance", "topup", "pay", "payee", "address", "usd", "stablecoin", ...(swaps ? ["swap"] : []), ...(solana ? ["solana", "solana_send"] : []), ...(naira ? ["naira"] : []), ...(bills ? ["bills"] : []), ...(agents ? ["agent_id", "agent_pay", "agent_verify"] : []), "history", "limits", ...(recoveryUrl ? ["backup"] : [])];
  return {
    welcome:
      "Bitdrum is your Bitcoin wallet inside Claude. Pay people in sats or Bitcoin USD over Lightning, following your approved limits and trusted-payee settings.",
    wallet: state,
    ...(notice ? { notice } : {}),
    suggested_next_step: next,
    menu: order.map((k) => MENU[k]!),
    how_approvals_work:
      "When a payment (or a limit increase, or a switch to Bitcoin USD) needs you, Claude gives you a link. Open it, check the details, and approve with Face ID or Touch ID.",
    ...(recoveryUrl
      ? {
          backup: {
            page: recoveryUrl,
            for_the_agent:
              "If the human asks about backups or losing access, give them this link to open themselves. Never ask for the recovery words or repeat them. If they paste them here, tell them the words are now exposed and to move their funds to a new wallet.",
          },
        }
      : {}),
    present_as:
      "Show the wallet summary in one line, then the menu as a short numbered list of option names (not the full details), and ask what they'd like to do. Lead with suggested_next_step. If there's a notice with a link, show that first.",
  };
}

/** Text prompts offered in MCP clients' prompt pickers (e.g. claude.ai's + menu). */
export const PROMPTS = {
  getStarted: "Show me what I can do with Bitdrum. Call get_started and give me the menu.",
  balance: "What's my Bitdrum balance, in sats and Bitcoin USD?",
  topUp: (amount: string) =>
    `Create a Bitdrum Lightning invoice so I can top up ${amount}. Show the invoice so I can copy it, and tell me when it's paid if I ask.`,
  pay: (who: string, amount: string, note?: string) =>
    `Pay ${who} ${amount} with Bitdrum${note ? ` for "${note}"` : ""}. If ${who} isn't a saved payee, ask me for their Lightning address first. Quote it, then start the payment and give me the approval link if one is needed.`,
  history: "Show my recent Bitdrum payments, with Bitcoin and EVM payments in separate lists, and offer a receipt for any of them.",
  bitcoinUsd: "Explain Bitdrum's Bitcoin USD (USDB) balance in two sentences, then ask if I want to switch my balance to it.",
};
