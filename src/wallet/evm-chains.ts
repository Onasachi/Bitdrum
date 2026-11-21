/**
 * EVM chains the USDT balance holds and pays on. One key (m/44'/60'/0'/0/0)
 * has the same address on every chain; each chain keeps its own balance and
 * pays its network fees in its own gas coin (Stable's is USDT0; Celo also takes USDT).
 *
 * Token addresses are Tether's. USDT0 tokens were read on-chain from the OFT
 * contracts listed in @tetherto/wdk-protocol-bridge-usdt0-evm 1.0.0-beta.13,
 * and Avalanche and Celo carry Tether's own USDT; each was checked on-chain
 * (chain id, symbol, decimals) on 2026-11-21. BSC's USDT is Binance's own
 * (Binance-Peg), with 18 decimals. Corn and Morph are left out: their RPCs
 * didn't answer, or their L1 fee can't be bounded the way the others' are.
 *
 * Nine of these networks also carry an older bridged USDT, a separate token
 * that exchanges may still send. Each is listed as `<chain>-bridged`, so the
 * wallet can see it and pay it out. They were read on-chain the same way on
 * 2026-11-21. Deposits are never directed to them.
 *
 * Kept free of heavy imports: the payment service and config read it.
 */

/** Payout route provider name: paid from the wallet's EVM USDT balance. */
export const EVM_USDT_PROVIDER = "evm-usdt";

/** OP Stack's GasPriceOracle predeploy: `getL1Fee(bytes)` prices the L1 data fee charged on top of gas. */
export const OP_GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F";

export interface EvmChain {
  /** Bitdrum's name, used as `chain` and in BITDRUM_EVM_CHAINS. */
  id: string;
  name: string;
  chainId: number;
  /** Default public JSON-RPC endpoint; EVM_RPC_<ID> (e.g. EVM_RPC_ARBITRUM) replaces it. */
  rpc: string;
  usdt: string;
  decimals: number;
  /** The coin network fees are paid in. */
  gas: string;
  /** CoinGecko id of the gas coin, to show fees in dollars; "usd" when it is a dollar. */
  gasPriceId: string;
  /** No EIP-1559 fee market: legacy gasPrice transactions. */
  legacy?: boolean;
  /** Fees come out of the USDT balance itself: Stable's gas coin is USDT0 (18-decimal native view of the same balance). */
  gasIsUsdt?: boolean;
  /** Celo: fees can be paid in the gas coin or, through this registered adapter, in USDT (CIP-64 transactions, in 18-decimal units). */
  feeCurrency?: string;
  /** Charges an L1 data fee on top of gas, priced by OP_GAS_PRICE_ORACLE. */
  l1Fee?: boolean;
  /** Said to the human when the token isn't Tether's own. */
  note?: string;
  /** Set on a second USDT contract: the chain id it shares a network with. */
  variantOf?: string;
}

const chains: EvmChain[] = [
  { id: "ethereum", name: "Ethereum", chainId: 1, rpc: "https://ethereum-rpc.publicnode.com", usdt: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6, gas: "ETH", gasPriceId: "ethereum" },
  { id: "arbitrum", name: "Arbitrum", chainId: 42161, rpc: "https://arb1.arbitrum.io/rpc", usdt: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6, gas: "ETH", gasPriceId: "ethereum" },
  { id: "optimism", name: "Optimism", chainId: 10, rpc: "https://mainnet.optimism.io", usdt: "0x01bFF41798a0BcF287b996046Ca68b395DbC1071", decimals: 6, gas: "ETH", gasPriceId: "ethereum", l1Fee: true },
  { id: "polygon", name: "Polygon", chainId: 137, rpc: "https://polygon-bor-rpc.publicnode.com", usdt: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6, gas: "POL", gasPriceId: "polygon-ecosystem-token" },
  { id: "avalanche", name: "Avalanche", chainId: 43114, rpc: "https://api.avax.network/ext/bc/C/rpc", usdt: "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", decimals: 6, gas: "AVAX", gasPriceId: "avalanche-2" },
  {
    id: "bsc", name: "BNB Smart Chain", chainId: 56, rpc: "https://bsc-dataseed.bnbchain.org", usdt: "0x55d398326f99059fF775485246999027B3197955", decimals: 18, gas: "BNB", gasPriceId: "binancecoin",
    note: "BNB Smart Chain's USDT is Binance-Peg USDT, issued by Binance, not Tether.",
  },
  {
    id: "celo", name: "Celo", chainId: 42220, rpc: "https://forno.celo.org", usdt: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e", decimals: 6, gas: "CELO", gasPriceId: "celo",
    feeCurrency: "0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72", l1Fee: true,
  },
  { id: "plasma", name: "Plasma", chainId: 9745, rpc: "https://rpc.plasma.to", usdt: "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", decimals: 6, gas: "XPL", gasPriceId: "plasma" },
  { id: "stable", name: "Stable", chainId: 988, rpc: "https://rpc.stable.xyz", usdt: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", decimals: 6, gas: "USDT0", gasPriceId: "usd", gasIsUsdt: true },
  { id: "berachain", name: "Berachain", chainId: 80094, rpc: "https://rpc.berachain.com", usdt: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", decimals: 6, gas: "BERA", gasPriceId: "berachain-bera" },
  { id: "conflux", name: "Conflux eSpace", chainId: 1030, rpc: "https://evm.confluxrpc.com", usdt: "0xaf37E8B6C9ED7f6318979f56Fc287d76c30847ff", decimals: 6, gas: "CFX", gasPriceId: "conflux-token" },
  { id: "flare", name: "Flare", chainId: 14, rpc: "https://flare-api.flare.network/ext/C/rpc", usdt: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", decimals: 6, gas: "FLR", gasPriceId: "flare-networks" },
  { id: "hyperevm", name: "HyperEVM", chainId: 999, rpc: "https://rpc.hyperliquid.xyz/evm", usdt: "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", decimals: 6, gas: "HYPE", gasPriceId: "hyperliquid" },
  { id: "ink", name: "Ink", chainId: 57073, rpc: "https://rpc-gel.inkonchain.com", usdt: "0x0200C29006150606B650577BBE7B6248F58470c1", decimals: 6, gas: "ETH", gasPriceId: "ethereum", l1Fee: true },
  { id: "mantle", name: "Mantle", chainId: 5000, rpc: "https://rpc.mantle.xyz", usdt: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", decimals: 6, gas: "MNT", gasPriceId: "mantle", l1Fee: true },
  { id: "megaeth", name: "MegaETH", chainId: 4326, rpc: "https://mainnet.megaeth.com/rpc", usdt: "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", decimals: 6, gas: "ETH", gasPriceId: "ethereum", l1Fee: true },
  { id: "monad", name: "Monad", chainId: 143, rpc: "https://rpc.monad.xyz", usdt: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", decimals: 6, gas: "MON", gasPriceId: "monad" },
  { id: "rootstock", name: "Rootstock", chainId: 30, rpc: "https://public-node.rsk.co", usdt: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", decimals: 6, gas: "RBTC", gasPriceId: "rootstock", legacy: true },
  { id: "sei", name: "Sei", chainId: 1329, rpc: "https://evm-rpc.sei-apis.com", usdt: "0x9151434b16b9763660705744891fA906F660EcC5", decimals: 6, gas: "SEI", gasPriceId: "sei-network" },
  { id: "unichain", name: "Unichain", chainId: 130, rpc: "https://mainnet.unichain.org", usdt: "0x9151434b16b9763660705744891fA906F660EcC5", decimals: 6, gas: "ETH", gasPriceId: "ethereum", l1Fee: true },
  { id: "xlayer", name: "X Layer", chainId: 196, rpc: "https://rpc.xlayer.tech", usdt: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736", decimals: 6, gas: "OKB", gasPriceId: "okb", l1Fee: true },
];

/** The older bridged USDT on a network. Some have 18 decimals: never assume 6. */
const bridged: Array<{ of: string; usdt: string; decimals: number }> = [
  { of: "optimism", usdt: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", decimals: 6 },
  { of: "avalanche", usdt: "0xc7198437980c041c805A1EDcbA50c1Ce5db95118", decimals: 6 },
  { of: "mantle", usdt: "0x201EBa5CC46D216Ce6DC03F6a759e8E766e956aE", decimals: 6 },
  { of: "xlayer", usdt: "0x1E4a5963aBFD975d8c9021ce480b42188849D41d", decimals: 6 },
  { of: "conflux", usdt: "0xfe97E85d13ABD9c1c33384E796F10B73905637cE", decimals: 18 },
  { of: "flare", usdt: "0x0B38e83B86d491735fEaa0a791F65c2B99535396", decimals: 6 },
  { of: "rootstock", usdt: "0xef213441A85dF4d7ACbDaE0Cf78004e1E486bB96", decimals: 18 },
  { of: "sei", usdt: "0xB75D0B03c06A926e488e2659DF1A861F860bD3d1", decimals: 6 },
  { of: "celo", usdt: "0x617f3112bf5397D0467D315cC709EF968D9ba546", decimals: 6 },
];

const variants: EvmChain[] = bridged.map(({ of, usdt, decimals }) => {
  // A fee adapter is tied to the main USDT, so a variant pays its fee in the gas coin.
  const { feeCurrency: _, ...base } = chains.find((c) => c.id === of)!;
  return {
    ...base,
    id: `${of}-bridged`,
    name: `${base.name} (bridged USDT)`,
    usdt,
    decimals,
    variantOf: of,
    note: `This is bridged USDT on ${base.name}, a separate token from its main USDT.`,
  };
});

export const EVM_CHAINS: Readonly<Record<string, EvmChain>> = Object.freeze(Object.fromEntries([...chains, ...variants].map((c) => [c.id, Object.freeze(c)])));
/** The networks, by Bitdrum name. Their `-bridged` contracts come along with them. */
export const EVM_CHAIN_IDS: readonly string[] = chains.map((c) => c.id);

/** These chains plus the second USDT contract of each that has one. */
export const withVariants = (ids: readonly string[]): string[] => ids.flatMap((id) => [id, ...variants.filter((v) => v.variantOf === id).map((v) => v.id)]);
