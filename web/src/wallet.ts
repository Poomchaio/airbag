// Injected wallet (MetaMask) on Hedera testnet. Only used for the owner's pause / unpause / risk profile.
import { useCallback, useEffect, useState } from "react";
import { createWalletClient, custom, getAddress, numberToHex, type Address, type EIP1193Provider, type Hash } from "viem";
import { dep, errorText, hederaTestnet, publicClient, walletAbi } from "./chain.ts";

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
