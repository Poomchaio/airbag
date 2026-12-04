// F7 Identity check I/O: ENS records (Sepolia) and the Hedera facts they point to. Loaded lazily with the Identity
// card, so ENS name normalization is not in the main bundle. Nothing here uses the deployment file.
import { useEffect, useRef, useState } from "react";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  formatUnits,
  getChainContractAddress,
  hexToString,
  http,
  parseAbi,
  parseEventLogs,
  toHex,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from "viem";
import { sepolia } from "viem/chains";
import { namehash, normalize, packetToBytes } from "viem/ens";
import { ENS_RPC_URL, MIRROR_URL, dep, erc20Abi, errorText, publicClient, walletAbi } from "./chain.ts";
import { usePoll } from "./hooks.ts";
import { ENS_KEYS, readPlan, sameWalletCode, type Facts, type Records, type TokenFact } from "./identity.ts";

const IDENTITY_POLL_MS = 30_000; // ENS records change only on agent actions / pauses
const ensClient = createPublicClient({ chain: sepolia, transport: http(ENS_RPC_URL, { retryCount: 1, timeout: 15_000 }) });
const urAbi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
  "function multicall(bytes[] data) returns (bytes[])",
  "function text(bytes32 node, string key) view returns (string)",
  "error ResolverNotFound(bytes name)",
  "error ResolverNotContract(bytes name, address resolver)",
  "error ResolverError(bytes errorData)",
  "error UnsupportedResolverProfile(bytes4 selector)",
]);
const actionEvent = parseAbi(["event ActionExecuted(bytes32 indexed kind, address indexed target, address indexed token, uint256 amount)"]);

/** Every record in ENS_KEYS with one Universal Resolver call (resolve(name, multicall(text...))). Throws on a bad name. */
export async function readEnsRecords(name: string): Promise<{ name: string; resolver: Address; records: Records }> {
  const n = normalize(name.trim());
  const node = namehash(n);
  const calls = ENS_KEYS.map((key) => encodeFunctionData({ abi: urAbi, functionName: "text", args: [node, key] }));
  const [res, resolver] = await ensClient.readContract({
    address: getChainContractAddress({ chain: sepolia, contract: "ensUniversalResolver" }),
    abi: urAbi,
    functionName: "resolve",
    args: [toHex(packetToBytes(n)), encodeFunctionData({ abi: urAbi, functionName: "multicall", args: [calls] })],
  });
  const parts = decodeFunctionResult({ abi: urAbi, functionName: "multicall", data: res });
  const text = (d: Hex) => {
    try {
      return d === "0x" ? "" : decodeFunctionResult({ abi: urAbi, functionName: "text", data: d });
    } catch {
      return ""; // a resolver error for one key leaves that record unset
    }
  };
  return { name: n, resolver, records: Object.fromEntries(ENS_KEYS.map((k, i) => [k, text(parts[i])])) };
}

/** User-facing text for a failed ENS read: "not found" is the expected case for an unregistered name. */
export function ensErrorText(e: unknown): string {
  const rev = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  const name = rev instanceof ContractFunctionRevertedError ? rev.data?.errorName : undefined;
  if (name === "ResolverNotFound") return "Name not found on Sepolia ENS (no resolver).";
  if (name) return `ENS lookup failed: ${name}.`;
  if (e instanceof Error && /normaliz|label|disallowed|invalid/i.test(e.message)) return "Not a valid ENS name.";
  return `ENS lookup failed: ${errorText(e)}`;
}

const mirrorJson = async (path: string) => {
  const res = await fetch(`${MIRROR_URL}/api/v1/${path}`, { signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) throw new Error("not found on the mirror node");
  if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`);
  return res.json();
};
const fail = (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message.split("\n")[0].slice(0, 120) : "read failed" });

type WalletCode = { code: string; agent: string; watchdog: string };
/** Runtime code + immutables (agent, watchdog) of a wallet. */
async function walletCode(address: Address): Promise<WalletCode> {
  const [code, [agent, watchdog]] = await Promise.all([
    publicClient.getCode({ address }),
    publicClient.multicall({ allowFailure: false, contracts: [{ address, abi: walletAbi, functionName: "agent" }, { address, abi: walletAbi, functionName: "watchdog" }] }),
  ]);
  return { code: code ?? "0x", agent, watchdog };
}
// Reference: this panel's own GuardrailWallet deployment. Read once; a failed read is retried on the next poll.
let reference: Promise<WalletCode> | undefined;
const referenceCode = () => (reference ??= walletCode(dep.wallet).catch((e: unknown) => ((reference = undefined), Promise.reject(e))));

/** Hedera side of the check, driven only by the record values (plus this panel's wallet as the code reference). */
export async function readIdentityFacts(plan: { wallet?: string; account?: string; topic?: string; tokens: string[]; tx?: string }): Promise<Facts> {
  const W = plan.wallet as Address | undefined;
  // Code check (reference + candidate), then getters: agent / paused, and one policy / symbol / decimals triple per token.
  const walletP = W
    ? Promise.all([
        referenceCode(),
        publicClient.getCode({ address: W }),
        publicClient.multicall({
          allowFailure: true,
          contracts: [
            { address: W, abi: walletAbi, functionName: "agent" },
            { address: W, abi: walletAbi, functionName: "watchdog" },
            { address: W, abi: walletAbi, functionName: "paused" },
          ],
        }),
        publicClient.multicall({
          allowFailure: true,
          contracts: plan.tokens.flatMap((t) => [
            { address: W, abi: walletAbi, functionName: "policy", args: [t as Address] } as const,
            { address: t as Address, abi: erc20Abi, functionName: "symbol" } as const,
            { address: t as Address, abi: erc20Abi, functionName: "decimals" } as const,
          ]),
        }),
      ]).catch(() => null)
    : Promise.resolve(null);
  const [r, account, topic, tx] = await Promise.all([
    walletP,
    plan.account
      ? mirrorJson(`accounts/${plan.account}`).then(
          (a: { evm_address?: unknown }) => (typeof a.evm_address === "string" ? { ok: true as const, evm: a.evm_address } : fail(new Error("account has no EVM address"))),
          fail,
        )
      : undefined,
    plan.topic
      ? mirrorJson(`topics/${plan.topic}/messages?order=desc&limit=5`).then((p: { messages?: { payer_account_id?: unknown; consensus_timestamp?: unknown }[] }) => {
          const msgs = p.messages ?? [];
          const ts = msgs[0]?.consensus_timestamp;
          return { ok: true as const, payers: msgs.map((m) => String(m.payer_account_id)), newestMs: typeof ts === "string" ? Number(ts.split(".")[0]) * 1000 : undefined };
        }, fail)
      : undefined,
    plan.tx
      ? publicClient.getTransactionReceipt({ hash: plan.tx as Hex }).then(
          (rc) => ({
            ok: true as const,
            success: rc.status === "success",
            from: rc.from,
            to: rc.to,
            events: parseEventLogs({ abi: actionEvent, logs: rc.logs.filter((l) => !!W && l.address.toLowerCase() === W.toLowerCase()) }).map((l) => ({
              kind: hexToString(l.args.kind, { size: 32 }).replace(/\0+$/, ""),
              token: l.args.token,
            })),
          }),
          (e: unknown) =>
            fail(
              new Error(
                e instanceof BaseError && e.walk((x) => x instanceof TransactionReceiptNotFoundError)
                  ? "tx not found on Hedera testnet"
                  : `could not read the tx (RPC error: ${errorText(e)})`,
              ),
            ),
        )
      : undefined,
  ]);
  let wallet: Facts["wallet"];
  const tokens: Record<string, TokenFact> = {};
  if (!W) wallet = { ok: false, error: "hedera.wallet is missing or not an address" };
  else if (!r) wallet = { ok: false, error: "RPC unreachable" };
  else {
    const [ref, code, [agent, watchdog, paused], toks] = r;
    if (agent.status !== "success" || watchdog.status !== "success" || paused.status !== "success") wallet = { ok: false, error: "agent() / watchdog() / paused() not readable" };
    else {
      const match = sameWalletCode(ref, { code: code ?? "0x", agent: agent.result, watchdog: watchdog.result });
      wallet = { ok: true, agent: agent.result, paused: paused.result, code: match ? "match" : "mismatch" };
    }
    plan.tokens.forEach((t, i) => {
      const [pol, sym, dec] = toks.slice(i * 3, i * 3 + 3);
      if (pol?.status !== "success" || sym?.status !== "success" || dec?.status !== "success") return void (tokens[t] = { ok: false, error: "token or policy not readable" });
      const [maxPerTx, dailyCap] = pol.result as readonly [bigint, bigint];
      const d = Number(dec.result);
      if (!Number.isInteger(d) || d < 0 || d > 36) return void (tokens[t] = { ok: false, error: "token decimals out of range" }); // hostile decimals must not stall formatting
      tokens[t] = { ok: true, symbol: String(sym.result), maxPerTx: formatUnits(maxPerTx, d), dailyCap: formatUnits(dailyCap, d) };
    });
  }
  return { wallet, account, topic, tokens, tx, panelWallet: dep.wallet };
}

export type IdentityState = { name: string; records?: Records; resolver?: string; facts?: Facts; error?: string; at?: number };

/**
 * F7: ENS records of `name` (Sepolia), then the Hedera facts they point to, every 30s. Records show first (rows
 * "checking"), facts fill in after. A failed refresh keeps the last result and sets `error`. Results for a name
 * the user has since changed are dropped.
 */
export function useIdentity(name: string) {
  const [state, setState] = useState<IdentityState>({ name });
  const current = useRef(name);
  const kick = usePoll(async () => {
    const n = current.current;
    if (!n) return;
    try {
      const ens = await readEnsRecords(n);
      if (current.current !== n) return;
      setState((s) => ({ ...(s.name === n ? s : {}), name: n, records: ens.records, resolver: ens.resolver, error: undefined }));
      const facts = await readIdentityFacts(readPlan(ens.records));
      if (current.current !== n) return;
      setState((s) => ({ ...s, facts, at: Date.now() }));
    } catch (e) {
      if (current.current !== n) return;
      setState((s) => (s.name === n ? { ...s, error: ensErrorText(e) } : { name: n, error: ensErrorText(e) }));
    }
  }, IDENTITY_POLL_MS);
  useEffect(() => {
    if (current.current === name) return;
    current.current = name;
    setState({ name });
    kick();
  }, [name, kick]);
  return state;
}
