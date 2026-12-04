// F7: the agent keeps its ENS profile live. After each executed action and on a pause / unpause it writes the
// `status` and `lastAction` text records of its name on Sepolia (ENSv2 PermissionedResolver). The owner granted the
// agent key ROLE_SET_TEXT for exactly these two keys (scripts/ens-setup.ts); every other record is owner-only.
// Best effort: a serial queue off the watcher loop, never awaited by a rescue; a failed write is logged as one alert.
import { createPublicClient, createWalletClient, decodeFunctionResult, encodeFunctionData, http, parseAbi, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { namehash, normalize, packetToBytes } from "viem/ens";

/** ENSv2 PermissionedResolver (Sepolia, verified ABI on Sourcify): records are set by DNS-encoded name. */
export const resolverAbi = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
  "function setText(bytes name, string key, string value)",
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function resolve(bytes name, bytes data) view returns (bytes)",
  "function text(bytes32 node, string key) view returns (string)",
  "error EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap, address account)",
]);
export const ROLE_SET_TEXT = 1n << 4n;
/** Keys the agent key may write; everything else is the owner's. */
export const AGENT_KEYS = ["status", "lastAction"] as const;
export type AgentRecords = Partial<Record<(typeof AGENT_KEYS)[number], string>>;

export const dnsName = (name: string): Hex => toHex(packetToBytes(normalize(name)));

const SYMBOL: Record<string, string> = { repay: "mUSDC", supply_collateral: "mWETH", swap_to_stable: "mWETH" }; // asset each action spends
/** `repay 120 mUSDC @ 0x<tx hash>`: the F5 Identity card checks this tx on Hedera against the wallet. */
export const lastActionText = (action: string, amount: string, tx: string) => `${action} ${amount} ${SYMBOL[action] ?? "?"} @ ${tx}`;

/** Records whose wanted value differs from the last known onchain value (undefined = unknown: write it). */
export function changed(want: AgentRecords, known: AgentRecords): AgentRecords {
  const out: AgentRecords = {};
  for (const k of AGENT_KEYS) if (want[k] !== undefined && want[k] !== known[k]) out[k] = want[k];
  return out;
}

/** flush(ms): waits for queued writes, at most `ms` when given; resolves false if a write was still pending. */
export type EnsUpdater = { update: (r: AgentRecords) => void; flush: (ms?: number) => Promise<boolean> };

/**
 * Serial, coalescing writer: at most one sync runs and at most one more waits; newer wants merge into that waiting
 * one, so a burst (or an outage backlog) costs one tx. Reads the current values once at first use so a restart does
 * not rewrite an unchanged status. Never throws: a bad name or a throwing onError disables or skips, never crashes.
 */
export function makeEnsUpdater(opts: { name: string; rpcUrl: string; key: Hex; onError: (e: unknown) => void; onOk?: (r: AgentRecords, tx: Hex) => void }): EnsUpdater {
  const report = (e: unknown) => {
    try {
      opts.onError(e);
    } catch (err) {
      console.error("[ens] onError threw:", err);
    }
  };
  let name: string;
  let account: ReturnType<typeof privateKeyToAccount>;
  try {
    name = normalize(opts.name);
    account = privateKeyToAccount(opts.key);
  } catch (e) {
    report(new Error(`ENS updates disabled: ${(e as Error).message.split("\n")[0]}`));
    return { update: () => {}, flush: async () => true };
  }
  const pub = createPublicClient({ chain: sepolia, transport: http(opts.rpcUrl, { timeout: 20_000 }) });
  const wallet = createWalletClient({ account, chain: sepolia, transport: http(opts.rpcUrl, { timeout: 20_000 }) });
  const dns = dnsName(name);
  let resolver: Address | undefined;
  let known: AgentRecords | undefined;
  let want: AgentRecords = {};
  let failing = false; // alert once per failure streak, not every action
  let waiting = false; // a sync is queued and has not started yet
  let queue = Promise.resolve();

  async function sync() {
    resolver ??= (await pub.getEnsResolver({ name })) ?? undefined;
    if (!resolver) throw new Error(`no resolver for ${name}`);
    if (!known) {
      const r = await pub.multicall({
        allowFailure: false,
        contracts: AGENT_KEYS.map((key) => ({ address: resolver!, abi: resolverAbi, functionName: "resolve" as const, args: [dns, encodeFunctionData({ abi: resolverAbi, functionName: "text", args: [namehash(name), key] })] as const })),
      });
      known = Object.fromEntries(AGENT_KEYS.map((k, i) => [k, decodeText(r[i])]));
    }
    const diff = changed(want, known);
    if (!Object.keys(diff).length) return;
    const calls = Object.entries(diff).map(([key, value]) => encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dns, key, value!] }));
    const { request } = await pub.simulateContract({ account, address: resolver, abi: resolverAbi, functionName: "multicall", args: [calls] });
    const hash = await wallet.writeContract(request);
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`setText reverted (${hash})`);
    known = { ...known, ...diff };
    opts.onOk?.(diff, hash);
  }

  return {
    update(r) {
      want = { ...want, ...r };
      if (waiting) return; // the queued sync will read the merged `want`
      waiting = true;
      queue = queue
        .then(() => {
          waiting = false;
          return sync();
        })
        .then(
          () => void (failing = false),
          (e: unknown) => {
            known = undefined; // re-read the values and the resolver (the owner may re-point the name) before the next attempt
            resolver = undefined;
            if (!failing) report(e);
            failing = true;
          },
        );
    },
    flush: (ms) => {
      const done = queue.then(() => true);
      if (ms === undefined) return done;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms)));
      return Promise.race([done, late]).finally(() => clearTimeout(timer));
    },
  };
}

/** Decodes the `string` returned by resolve(name, text(...)); "" when unset. */
const decodeText = (data: Hex) => (data === "0x" ? "" : decodeFunctionResult({ abi: resolverAbi, functionName: "text", data }));
