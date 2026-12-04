// EVM side: read the position and wallet limits, and send the three typed wallet actions (F1/F3).
// There is no generic call / transfer here on purpose.
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, formatUnits, http, parseAbi, parseUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { config, loadDeployment, type Deployment } from "./config.ts";
import type { State } from "./safety.ts";

const walletAbi = parseAbi([
  "function agent() view returns (address)",
  "function paused() view returns (bool)",
  "function policy(address) view returns (uint256 maxPerTx, uint256 dailyCap)",
  "function spentToday(address) view returns (uint256)",
  "function maxSlippageBps() view returns (uint256)",
  "function triggerHf() view returns (uint256)",
  "function targetHf() view returns (uint256)",
  "function repay(address pool, address asset, uint256 amount)",
  "function supplyCollateral(address pool, address asset, uint256 amount)",
  "function deleverage(address pool, address swapper, address collateralAsset, address debtAsset, uint256 collateralAmount, uint256 minOut)",
  "function minOutFloor(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256)",
  // Errors, so a blocked action is logged by name (wallet, plus pool / swap errors that bubble up).
  "error NotAgent()",
  "error EnforcedPause()",
  "error ZeroAmount()",
  "error PoolNotAllowed(address pool)",
  "error SwapperNotAllowed(address swapper)",
  "error TokenNotAllowed(address token)",
  "error ExceedsMaxPerTx(address token, uint256 amount, uint256 maxPerTx)",
  "error ExceedsDailyCap(address token, uint256 spentAfter, uint256 dailyCap)",
  "error SlippageExceeded(uint256 received, uint256 minOut)",
  "error MinOutTooLow(uint256 minOut, uint256 floor)",
  "error OracleNotSet()",
  "error PriceUnavailable(address asset)",
  "error HealthFactorNotImproved(uint256 before, uint256 after_)",
  "error HealthFactorTooLow(uint256 healthFactor)",
  "error InsufficientCollateral()",
  "error NoDebt()",
  "error InsufficientOutput(uint256 amountOut, uint256 minOut)",
  "error UnknownReserve(address asset)",
  "error HealthFactorNotBelowOne(uint256 healthFactor)",
  "error PriceNotSet(address asset)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error SafeERC20FailedOperation(address token)",
]);
const poolAbi = parseAbi([
  "function getUserAccountData(address) view returns (uint256 totalCollateralETH, uint256 totalDebtETH, uint256 availableBorrowsETH, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
]);
const oracleAbi = parseAbi(["function getPrice(address) view returns (uint256)"]);
const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"]);

export type Chain = Awaited<ReturnType<typeof connect>>;

export type Profile = { triggerHf: number; targetHf: number; profileOnchain: boolean; profileIssue?: string };
export const DEFAULT_PROFILE: Profile = { triggerHf: config.defaultTriggerHf, targetHf: config.defaultTargetHf, profileOnchain: false };

/**
 * Owner risk profile from the two wallet reads. Undefined reads = the wallet has no getters (old deployment) ->
 * defaults. Values outside the wallet's own rule (1.2 <= trigger < target <= 3) -> keep `last` (last good or
 * default), flagged with profileIssue so the watcher alerts.
 */
export function riskProfile(trigger: bigint | undefined, target: bigint | undefined, last: Profile = DEFAULT_PROFILE): Profile {
  if (trigger === undefined || target === undefined) return { ...DEFAULT_PROFILE, profileIssue: "wallet has no triggerHf/targetHf getters" };
  const t = Number(formatUnits(trigger, 18));
  const g = Number(formatUnits(target, 18));
  if (!(Number.isFinite(t) && Number.isFinite(g) && t >= 1.2 && t < g && g <= 3)) {
    return { triggerHf: last.triggerHf, targetHf: last.targetHf, profileOnchain: false, profileIssue: `invalid onchain profile ${t}/${g}` };
  }
  return { triggerHf: t, targetHf: g, profileOnchain: true };
}

export async function connect() {
  const probe = createPublicClient({ transport: http(config.rpcUrl) });
  const chainId = await probe.getChainId();
  const chain = defineChain({
    id: chainId,
    name: chainId === 296 ? "hedera-testnet" : `chain-${chainId}`,
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
  const pub = createPublicClient({ chain, transport: http(config.rpcUrl) });
  const dep: Deployment = loadDeployment(chainId);
  const [collDec, debtDec] = await Promise.all(
    [dep.mWETH, dep.mUSDC].map((t) => pub.readContract({ address: t, abi: erc20Abi, functionName: "decimals" })),
  );

  if (!config.evmKey) throw new Error("set AGENT_PRIVATE_KEY (or EVM_PRIVATE_KEY on anvil)");
  const account = privateKeyToAccount(config.evmKey);
  const onchainAgent = await pub.readContract({ address: dep.wallet, abi: walletAbi, functionName: "agent" });
  if (onchainAgent.toLowerCase() !== account.address.toLowerCase()) {
    throw new Error(`signer ${account.address} is not wallet.agent() ${onchainAgent}`);
  }
  const walletClient = createWalletClient({ account, chain, transport: http(config.rpcUrl) });
  const w = { address: dep.wallet, abi: walletAbi } as const;
  // Detect the risk profile getters: a revert means an old wallet (defaults). viem also reports a JSON-RPC
  // -32603 internal error as a revert, so while no getters are seen the probe repeats every tick (old wallets
  // only, one extra call): a transient error at startup cannot hide the owner's profile for the whole run.
  // Any other startup error fails startup.
  const probeProfile = () =>
    pub.readContract({ ...w, functionName: "triggerHf" }).then(
      () => true,
      (e: unknown) => {
        if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) return false;
        throw e;
      },
    );
  let hasProfile = await probeProfile();
  let lastProfile = DEFAULT_PROFILE;

  async function readState(): Promise<State> {
    if (!hasProfile) hasProfile = await probeProfile().catch(() => false);
    // Once seen, read like every other value: a transient error fails the tick, it never becomes "no profile".
    const profile = (fn: "triggerHf" | "targetHf") => (hasProfile ? pub.readContract({ ...w, functionName: fn }) : undefined);
    const [acct, priceColl, priceDebt, idleColl, idleDebt, polColl, polDebt, spentColl, spentDebt, slippageBps, paused, trig, targ] = await Promise.all([
      pub.readContract({ address: dep.pool, abi: poolAbi, functionName: "getUserAccountData", args: [dep.wallet] }),
      pub.readContract({ address: dep.oracle, abi: oracleAbi, functionName: "getPrice", args: [dep.mWETH] }),
      pub.readContract({ address: dep.oracle, abi: oracleAbi, functionName: "getPrice", args: [dep.mUSDC] }),
      pub.readContract({ address: dep.mWETH, abi: erc20Abi, functionName: "balanceOf", args: [dep.wallet] }),
      pub.readContract({ address: dep.mUSDC, abi: erc20Abi, functionName: "balanceOf", args: [dep.wallet] }),
      pub.readContract({ ...w, functionName: "policy", args: [dep.mWETH] }),
      pub.readContract({ ...w, functionName: "policy", args: [dep.mUSDC] }),
      pub.readContract({ ...w, functionName: "spentToday", args: [dep.mWETH] }),
      pub.readContract({ ...w, functionName: "spentToday", args: [dep.mUSDC] }),
      pub.readContract({ ...w, functionName: "maxSlippageBps" }),
      pub.readContract({ ...w, functionName: "paused" }),
      profile("triggerHf"),
      profile("targetHf"),
    ]);
    const [collUsd8, debtUsd8, , lt] = acct;
    const hfRaw = acct[5];
    const n = (v: bigint, d: number) => Number(formatUnits(v, d));
    const prof = riskProfile(trig, targ, lastProfile);
    if (prof.profileOnchain) lastProfile = prof;
    const cap = (pol: readonly [bigint, bigint], spent: bigint, d: number) => ({
      maxPerTx: n(pol[0], d),
      remaining: n(pol[1] > spent ? pol[1] - spent : 0n, d),
    });
    return {
      hf: debtUsd8 === 0n ? Infinity : n(hfRaw, 18),
      collateralUsd: n(collUsd8, 8),
      debtUsd: n(debtUsd8, 8),
      liqThreshold: Number(lt) / 10_000,
      priceColl: n(priceColl, 8),
      priceDebt: n(priceDebt, 8),
      idleColl: n(idleColl, collDec),
      idleDebt: n(idleDebt, debtDec),
      capColl: cap(polColl, spentColl, collDec),
      capDebt: cap(polDebt, spentDebt, debtDec),
      slippageBps: Number(slippageBps),
      paused,
      collAsset: dep.mWETH,
      debtAsset: dep.mUSDC,
      ...prof,
    };
  }

  /**
   * Simulates (eth_call) then sends the wallet action. Throws only when the simulation reverts (nothing sent).
   * A failed send returns status "send_failed": the RPC may or may not have accepted it.
   */
  async function execute(action: "repay" | "supply_collateral" | "swap_to_stable", amount: string) {
    let send: () => Promise<Hex>;
    if (action === "repay") {
      const { request } = await pub.simulateContract({ ...w, account, functionName: "repay", args: [dep.pool, dep.mUSDC, parseUnits(amount, debtDec)] });
      send = () => walletClient.writeContract(request);
    } else if (action === "supply_collateral") {
      const { request } = await pub.simulateContract({ ...w, account, functionName: "supplyCollateral", args: [dep.pool, dep.mWETH, parseUnits(amount, collDec)] });
      send = () => walletClient.writeContract(request);
    } else {
      const collAmount = parseUnits(amount, collDec);
      // minOut = the wallet's own oracle floor, so the call clears MinOutTooLow by construction.
      const minOut = await pub.readContract({ ...w, functionName: "minOutFloor", args: [dep.mWETH, dep.mUSDC, collAmount] });
      const { request } = await pub.simulateContract({
        ...w,
        account,
        functionName: "deleverage",
        args: [dep.pool, dep.swap, dep.mWETH, dep.mUSDC, collAmount, minOut],
      });
      send = () => walletClient.writeContract(request);
    }
    let hash: Hex;
    try {
      hash = await send();
    } catch (error) {
      return { hash: undefined, status: "send_failed" as const, error };
    }
    // A receipt timeout after the send is "unknown", never "reverted": the tx may still land.
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
    return { hash, status: receipt ? receipt.status : ("unknown" as const) };
  }

  return { chainId, dep, agentAddress: account.address, readState, execute };
}
