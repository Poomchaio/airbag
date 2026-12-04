import {
  BaseError,
  ContractFunctionRevertedError,
  UserRejectedRequestError,
  createPublicClient,
  defineChain,
  formatUnits,
  http,
  parseAbi,
  type Address,
} from "viem";
import deployment from "../../contracts/deployments/296.json";
import { isTopicId, liquidationPrice } from "./lib.ts";

const env = import.meta.env;
export const RPC_URL: string = env.VITE_RPC_URL || "https://testnet.hashio.io/api";
export const MIRROR_URL: string = env.VITE_MIRROR_URL || "https://testnet.mirrornode.hedera.com";
export const AGENT_TOPIC = isTopicId(env.VITE_HCS_TOPIC_ID) ? env.VITE_HCS_TOPIC_ID : undefined;
export const WATCHDOG_TOPIC = isTopicId(env.VITE_WATCHDOG_TOPIC_ID) ? env.VITE_WATCHDOG_TOPIC_ID : undefined;
export const HASHSCAN = "https://hashscan.io/testnet";
// F7: the agent's ENS profile on Sepolia. Default name only; the Identity card works from any typed name.
export const ENS_NAME: string = env.VITE_ENS_NAME || "";
export const ENS_RPC_URL: string = env.VITE_ENS_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
export const ENS_APP = "https://sepolia.app.ens.domains";

export const DEPLOY_BLOCK = BigInt(deployment.deployBlock);
export const dep = deployment as Record<"wallet" | "pool" | "oracle" | "mWETH" | "mUSDC" | "owner" | "agent" | "watchdog" | "unguarded", Address>;

export const hederaTestnet = defineChain({
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "HashScan", url: HASHSCAN } },
  // Multicall3 is deployed at the canonical address on Hedera testnet (checked with eth_getCode).
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
  testnet: true,
});

export const publicClient = createPublicClient({ chain: hederaTestnet, transport: http(RPC_URL, { retryCount: 2, timeout: 15_000 }) });

export const walletAbi = parseAbi([
  "function owner() view returns (address)",
  "function agent() view returns (address)",
  "function watchdog() view returns (address)",
  "function paused() view returns (bool)",
  "function policy(address) view returns (uint256 maxPerTx, uint256 dailyCap)",
  "function spentToday(address) view returns (uint256)",
  "function maxSlippageBps() view returns (uint256)",
  "function triggerHf() view returns (uint256)",
  "function targetHf() view returns (uint256)",
  "function pause()",
  "function unpause()",
  "function setRiskProfile(uint256 triggerHf_, uint256 targetHf_)",
  "error NotOwnerOrWatchdog()",
  "error InvalidRiskProfile(uint256 triggerHf, uint256 targetHf)",
  "error OwnableUnauthorizedAccount(address account)",
  "error EnforcedPause()",
  "error ExpectedPause()",
]);
export const poolAbi = parseAbi([
  "function getUserAccountData(address) view returns (uint256 totalCollateralETH, uint256 totalDebtETH, uint256 availableBorrowsETH, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "function collateralOf(address user, address asset) view returns (uint256)",
  "function debtOf(address user, address asset) view returns (uint256)",
  "function liquidate(address collateralAsset, address debtAsset, address user, uint256 debtToCover) returns (uint256 debtCovered, uint256 collateralSeized)",
  "error UnknownReserve(address asset)",
  "error ZeroAmount()",
  "error HealthFactorNotBelowOne(uint256 healthFactor)",
  // The pool pulls mUSDC with transferFrom: OpenZeppelin v5 token errors bubble up through liquidate.
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
]);
const oracleAbi = parseAbi(["function getPrice(address) view returns (uint256)"]);
export const erc20Abi = parseAbi([
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function balanceOf(address account) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InvalidSpender(address spender)",
]);

export type Cap = { symbol: string; maxPerTx: number; dailyCap: number; spent: number };
export type Snapshot = {
  owner: Address;
  paused: boolean;
  trigger: number;
  target: number;
  slippageBps: number;
  hf: number; // Infinity = no debt
  collateralUsd: number;
  debtUsd: number;
  ltBps: number;
  collateral: { weth: number; usdc: number };
  debt: { weth: number; usdc: number };
  wethPrice: number;
  liqPrice: number | null;
  caps: Cap[];
  /** Unguarded twin (same seed, no Airbag): same crash, nobody defends it. */
  twin: PositionNumbers;
  decimals: { weth: number; usdc: number };
};
export type PositionNumbers = {
  hf: number; // Infinity = no debt
  collateralUsd: number;
  debtUsd: number;
  collateral: { weth: number; usdc: number };
  debt: { weth: number; usdc: number };
};

/** One multicall (one HTTP request). Throws if any read fails, so the caller keeps the last good snapshot. */
export async function readSnapshot(): Promise<Snapshot> {
  const W = { address: dep.wallet, abi: walletAbi } as const;
  const P = { address: dep.pool, abi: poolAbi } as const;
  const O = { address: dep.oracle, abi: oracleAbi } as const;
  const r = await publicClient.multicall({
    allowFailure: false,
    contracts: [
      { ...W, functionName: "owner" },
      { ...W, functionName: "paused" },
      { ...W, functionName: "triggerHf" },
      { ...W, functionName: "targetHf" },
      { ...W, functionName: "maxSlippageBps" },
      { ...W, functionName: "policy", args: [dep.mWETH] },
      { ...W, functionName: "policy", args: [dep.mUSDC] },
      { ...W, functionName: "spentToday", args: [dep.mWETH] },
      { ...W, functionName: "spentToday", args: [dep.mUSDC] },
      { ...P, functionName: "getUserAccountData", args: [dep.wallet] },
      { ...P, functionName: "collateralOf", args: [dep.wallet, dep.mWETH] },
      { ...P, functionName: "collateralOf", args: [dep.wallet, dep.mUSDC] },
      { ...P, functionName: "debtOf", args: [dep.wallet, dep.mWETH] },
      { ...P, functionName: "debtOf", args: [dep.wallet, dep.mUSDC] },
      { ...O, functionName: "getPrice", args: [dep.mWETH] },
      { ...O, functionName: "getPrice", args: [dep.mUSDC] },
      { address: dep.mWETH, abi: erc20Abi, functionName: "decimals" },
      { address: dep.mUSDC, abi: erc20Abi, functionName: "decimals" },
      { ...P, functionName: "getUserAccountData", args: [dep.unguarded] },
      { ...P, functionName: "collateralOf", args: [dep.unguarded, dep.mWETH] },
      { ...P, functionName: "collateralOf", args: [dep.unguarded, dep.mUSDC] },
      { ...P, functionName: "debtOf", args: [dep.unguarded, dep.mWETH] },
      { ...P, functionName: "debtOf", args: [dep.unguarded, dep.mUSDC] },
    ],
  });
  const [owner, paused, trig, targ, slip, polW, polU, spentW, spentU, acct, cW, cU, dW, dU, pW, pU, decW, decU, tAcct, tcW, tcU, tdW, tdU] = r;
  const n = (v: bigint, d: number) => Number(formatUnits(v, d));
  const position = (a: typeof acct, colW: bigint, colU: bigint, debW: bigint, debU: bigint): PositionNumbers => ({
    hf: a[1] === 0n ? Infinity : n(a[5], 18),
    collateralUsd: n(a[0], 8),
    debtUsd: n(a[1], 8),
    collateral: { weth: n(colW, decW), usdc: n(colU, decU) },
    debt: { weth: n(debW, decW), usdc: n(debU, decU) },
  });
  const own = position(acct, cW, cU, dW, dU);
  const { collateral, debt } = own;
  const ltBps = acct[3];
  const usdcPrice = n(pU, 8);
  return {
    owner,
    paused,
    trigger: n(trig, 18),
    target: n(targ, 18),
    slippageBps: Number(slip),
    ...own,
    ltBps: Number(ltBps),
    wethPrice: n(pW, 8),
    liqPrice: liquidationPrice({ cV: collateral.weth, cS: collateral.usdc, dV: debt.weth, dS: debt.usdc, pS: usdcPrice, lt: Number(ltBps) / 10_000 }),
    caps: [
      { symbol: "mUSDC", maxPerTx: n(polU[0], decU), dailyCap: n(polU[1], decU), spent: n(spentU, decU) },
      { symbol: "mWETH", maxPerTx: n(polW[0], decW), dailyCap: n(polW[1], decW), spent: n(spentW, decW) },
    ],
    twin: position(tAcct, tcW, tcU, tdW, tdU),
    decimals: { weth: decW, usdc: decU },
  };
}

export const tokenSymbol = (addr: string | undefined) => {
  if (!addr) return "";
  const a = addr.toLowerCase();
  if (a === dep.mWETH.toLowerCase()) return "mWETH";
  if (a === dep.mUSDC.toLowerCase()) return "mUSDC";
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
};

/** Decoded custom error of a revert (name + args), if the error carries one. */
export function revertOf(e: unknown): { name: string; args: readonly unknown[] } | undefined {
  if (!(e instanceof BaseError)) return undefined;
  const rev = e.walk((x) => x instanceof ContractFunctionRevertedError);
  const name = rev instanceof ContractFunctionRevertedError ? rev.data?.errorName : undefined;
  return name ? { name, args: (rev as ContractFunctionRevertedError).data?.args ?? [] } : undefined;
}

/** Short, user-facing error text; decodes custom errors from the ABI. Never contains the RPC URL. */
export function errorText(e: unknown): string {
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError)) return "Rejected in wallet.";
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (rev instanceof ContractFunctionRevertedError) {
      const name = rev.data?.errorName;
      // uint args above 1e15 are 1e18-scaled HF / token amounts here: show them as decimals (InvalidRiskProfile(1.1, 1.7)).
      const arg = (a: unknown) => (typeof a === "bigint" && a > 10n ** 15n ? formatUnits(a, 18) : String(a));
      if (name) return `${name}(${(rev.data?.args ?? []).map(arg).join(", ")})`;
      return rev.reason ?? rev.shortMessage;
    }
    return e.shortMessage.split("\n")[0].replace(/https?:\/\/\S+/g, "<rpc>");
  }
  return e instanceof Error ? e.message.slice(0, 200) : "Unknown error";
}
