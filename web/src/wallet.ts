// Injected wallet (MetaMask) on Hedera testnet. Owner: pause / unpause / risk profile. Anyone: the crash-test liquidate.
import { useCallback, useEffect, useState } from "react";
import { createWalletClient, custom, getAddress, maxUint256, numberToHex, type Address, type EIP1193Provider, type Hash } from "viem";
import { dep, erc20Abi, errorText, hederaTestnet, poolAbi, publicClient, revertOf, walletAbi } from "./chain.ts";
import { liquidateOutcome } from "./lib.ts";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export function useInjectedWallet() {
  const [account, setAccount] = useState<Address>();
  const [chainId, setChainId] = useState<number>();
  const [eth, setEth] = useState(() => window.ethereum);

  // Some wallets inject after page load: MetaMask fires `ethereum#initialized`; re-check once after 3s as a fallback.
  useEffect(() => {
    if (eth) return;
    const pick = () => window.ethereum && setEth(() => window.ethereum);
    window.addEventListener("ethereum#initialized", pick, { once: true });
    const id = setTimeout(pick, 3000);
    return () => {
      window.removeEventListener("ethereum#initialized", pick);
      clearTimeout(id);
    };
  }, [eth]);

  useEffect(() => {
    if (!eth) return;
    const onAccounts = (a: string[]) => setAccount(a[0] ? getAddress(a[0]) : undefined);
    const onChain = (id: string) => setChainId(Number(id));
    // Silent: only reports an account the user already connected to this site.
    eth.request({ method: "eth_accounts" }).then(onAccounts, () => {});
    eth.request({ method: "eth_chainId" }).then(onChain, () => {});
    eth.on("accountsChanged", onAccounts);
    eth.on("chainChanged", onChain);
    return () => {
      eth.removeListener("accountsChanged", onAccounts);
      eth.removeListener("chainChanged", onChain);
    };
  }, [eth]);

  const connect = useCallback(async () => {
    if (!eth) return;
    const a = await eth.request({ method: "eth_requestAccounts" });
    setAccount(a[0] ? getAddress(a[0]) : undefined);
  }, [eth]);

  return { available: !!eth, account, chainId, connect };
}

/** Switches the wallet to chain 296, adding it first if the wallet does not know it (EIP-3085 code 4902). */
async function ensureChain(eth: EIP1193Provider) {
  const want = numberToHex(hederaTestnet.id);
  if ((await eth.request({ method: "eth_chainId" })) === want) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] });
  } catch (e) {
    const code = (e as { code?: number; data?: { originalError?: { code?: number } } }).code ?? (e as { data?: { originalError?: { code?: number } } }).data?.originalError?.code;
    if (code !== 4902) throw e;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: want,
          chainName: hederaTestnet.name,
          nativeCurrency: hederaTestnet.nativeCurrency,
          rpcUrls: [...hederaTestnet.rpcUrls.default.http],
          blockExplorerUrls: [hederaTestnet.blockExplorers.default.url],
        },
      ],
    });
  }
}

export type TxState = { status: "idle" } | { status: "pending"; label: string } | { status: "sent" | "confirmed" | "reverted"; label: string; hash: Hash } | { status: "error"; label: string; error: string; hash?: Hash };

type OwnerCall = { functionName: "pause" | "unpause" } | { functionName: "setRiskProfile"; args: readonly [bigint, bigint] };

/** Simulates first (so a revert is shown decoded and nothing is sent), then sends and waits for the receipt. */
export async function sendOwnerTx(account: Address, call: OwnerCall, label: string, onState: (s: TxState) => void) {
  const eth = window.ethereum;
  if (!eth) return;
  let hash: Hash | undefined;
  onState({ status: "pending", label });
  try {
    await ensureChain(eth);
    const wc = createWalletClient({ account, chain: hederaTestnet, transport: custom(eth) });
    const { request } = await publicClient.simulateContract({ account, address: dep.wallet, abi: walletAbi, ...call });
    hash = await wc.writeContract(request);
    onState({ status: "sent", label, hash });
    const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 90_000 });
    onState({ status: r.status === "success" ? "confirmed" : "reverted", label, hash });
  } catch (e) {
    onState({ status: "error", label, error: errorText(e), hash });
  }
}

export type LiquidateState = TxState | { status: "refused"; label: string; text: string };

const CLOSE_FACTOR_BPS = 5000n; // MockLendingPool.CLOSE_FACTOR_BPS: one call covers at most 50% of the debt

/**
 * Permissionless pool.liquidate(mWETH, mUSDC, user, max) from any connected account, like `sim.sh liquidate`.
 * Always simulates first: a pool refusal (HF >= 1) is shown decoded and nothing is sent, and the wallet is not even
 * asked to switch chains. Only when the simulation fails on the mUSDC allowance does it approve exactly the most one
 * call can pull (50% of the user's mUSDC debt), then simulates again before sending.
 */
export async function sendLiquidate(account: Address, user: Address, label: string, onState: (s: LiquidateState) => void) {
  const eth = window.ethereum;
  if (!eth) return onState({ status: "error", label, error: "No browser wallet found." });
  let hash: Hash | undefined;
  let step = label; // what a failure is about: the approve or the liquidation
  let usdcDecimals = 6; // display only (error amounts); replaced by the token's own decimals() below
  const simulate = () =>
    publicClient.simulateContract({ account, address: dep.pool, abi: poolAbi, functionName: "liquidate", args: [dep.mWETH, dep.mUSDC, user, maxUint256] });
  const fail = (e: unknown) => {
    const rev = revertOf(e);
    const out = rev ? liquidateOutcome(rev.name, rev.args, usdcDecimals) : undefined;
    if (out?.kind === "refused") onState({ status: "refused", label: step, text: out.text });
    else onState({ status: "error", label: step, error: out?.text ?? errorText(e), hash });
  };
  onState({ status: "pending", label: `${label}: simulating` });
  try {
    usdcDecimals = await publicClient.readContract({ address: dep.mUSDC, abi: erc20Abi, functionName: "decimals" });
    let sim: Awaited<ReturnType<typeof simulate>>;
    try {
      sim = await simulate();
    } catch (e) {
      const rev = revertOf(e);
      if (rev?.name !== "ERC20InsufficientAllowance") return fail(e);
      const [debt, balance] = await Promise.all([
        publicClient.readContract({ address: dep.pool, abi: poolAbi, functionName: "debtOf", args: [user, dep.mUSDC] }),
        publicClient.readContract({ address: dep.mUSDC, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
      ]);
      // ponytail: the 50% close factor is an upper bound; a deeply underwater position is capped by its collateral and
      // could need less. Fine for the demo (HF ~0.96 after a 40% crash); exact amount would mirror the pool's math.
      const need = (debt * CLOSE_FACTOR_BPS) / 10_000n;
      // OZ v5 transferFrom checks the allowance before the balance: check the balance here so an empty account is not
      // asked to pay for an approve that cannot help.
      if (balance < need) return onState({ status: "error", label, error: liquidateOutcome("ERC20InsufficientBalance", [account, balance, need], usdcDecimals).text });
      step = "Approve mUSDC";
      onState({ status: "pending", label: "Approve mUSDC for the pool" });
      await ensureChain(eth);
      const wc = createWalletClient({ account, chain: hederaTestnet, transport: custom(eth) });
      const { request } = await publicClient.simulateContract({ account, address: dep.mUSDC, abi: erc20Abi, functionName: "approve", args: [dep.pool, need] });
      hash = await wc.writeContract(request);
      onState({ status: "sent", label: step, hash });
      const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 90_000 });
      if (r.status !== "success") return onState({ status: "reverted", label: step, hash });
      hash = undefined;
      step = label;
      sim = await simulate();
    }
    onState({ status: "pending", label });
    await ensureChain(eth);
    const wc = createWalletClient({ account, chain: hederaTestnet, transport: custom(eth) });
    hash = await wc.writeContract(sim.request);
    onState({ status: "sent", label, hash });
    const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 90_000 });
    onState({ status: r.status === "success" ? "confirmed" : "reverted", label, hash });
  } catch (e) {
    fail(e);
  }
}
