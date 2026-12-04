// Watchdog (F4): a separate process with its own pause-only key. Every poll it reads the agent's new decision-log
// messages (HCS mirror node, or the local file mirror on anvil) and the wallet onchain, applies the alert rules
// (rules.ts) and calls wallet.pause() on a pause alert. Its own alert / pause messages go to its own HCS topic
// (submit key = watchdog key) or a local file.
//
// Onchain reads are the trusted half: wallet actions are counted from ActionExecuted events, not from the agent's
// log, so an agent that stops logging cannot hide a burst of actions; HF, caps and balance come from the chain.
//
//   pnpm watchdog          # = pnpm --filter watchdog dev
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, formatEther, formatUnits, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_DIR, loadDeployment } from "../../agent/src/config.ts";
import { makeLogger, safeErr } from "../../agent/src/hcs.ts";
import { knownAddresses } from "../../agent/src/safety.ts";
import { fromChain, fromLog, newState, type Alert } from "./rules.ts";

const env = process.env;
const pos = (name: string, def: number) => (Number(env[name]) > 0 ? Number(env[name]) : def);
const RPC_URL = env.RPC_URL ?? "http://127.0.0.1:8545";
const POLL_MS = pos("POLL_SECONDS", 3) * 1000;
const LOOKBACK_MS = pos("LOOKBACK_SECONDS", 60) * 1000;
const MIRROR_URL = env.MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const WATCHDOG_DIR = new URL("..", import.meta.url).pathname;

const walletAbi = parseAbi([
  "function watchdog() view returns (address)",
  "function paused() view returns (bool)",
  "function pause()",
  "function policy(address) view returns (uint256 maxPerTx, uint256 dailyCap)",
  "function spentToday(address) view returns (uint256)",
  "event ActionExecuted(bytes32 indexed kind, address indexed target, address indexed token, uint256 amount)",
  "error NotOwnerOrWatchdog()",
  "error EnforcedPause()",
]);
const poolAbi = parseAbi([
  "function getUserAccountData(address) view returns (uint256 totalCollateralETH, uint256 totalDebtETH, uint256 availableBorrowsETH, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
]);
const erc20Abi = parseAbi(["function decimals() view returns (uint8)"]);

// ---- chain + key
const chainId = await createPublicClient({ transport: http(RPC_URL) }).getChainId();
const chain = defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } });
const pub = createPublicClient({ chain, transport: http(RPC_URL) });
const dep = loadDeployment(chainId);
const w = { address: dep.wallet, abi: walletAbi } as const;
// EVM_PRIVATE_KEY overrides on anvil (anvil's public account 2), so the real watchdog key never signs local txs.
const key = (env.EVM_PRIVATE_KEY ?? env.WATCHDOG_PRIVATE_KEY) as Hex | undefined;
if (!key) throw new Error("set WATCHDOG_PRIVATE_KEY in watchdog/.env (or EVM_PRIVATE_KEY on anvil)");
const account = privateKeyToAccount(key);
const onchainWatchdog = await pub.readContract({ ...w, functionName: "watchdog" });
if (onchainWatchdog.toLowerCase() !== account.address.toLowerCase()) throw new Error(`signer ${account.address} is not wallet.watchdog() ${onchainWatchdog}`);
const walletClient = createWalletClient({ account, chain, transport: http(RPC_URL) });
const tokens = [
  { name: "mWETH", address: dep.mWETH, dec: await pub.readContract({ address: dep.mWETH, abi: erc20Abi, functionName: "decimals" }) },
  { name: "mUSDC", address: dep.mUSDC, dec: await pub.readContract({ address: dep.mUSDC, abi: erc20Abi, functionName: "decimals" }) },
];

// ---- own log: HCS topic with the watchdog's operator when set, else a local file
const source = (env.SOURCE ?? (chainId === 31337 ? "file" : "hcs")) as "hcs" | "file";
const sink = env.WATCHDOG_TOPIC_ID ? "hcs" : "file";
if (sink === "file" && chainId !== 31337) console.warn("WATCHDOG_TOPIC_ID not set: watchdog alerts go to the local file only");
const log = makeLogger({
  agent: sink === "hcs" ? env.WATCHDOG_ACCOUNT_ID! : account.address,
  sink,
  topicId: env.WATCHDOG_TOPIC_ID,
  accountId: env.WATCHDOG_ACCOUNT_ID,
  key: env.WATCHDOG_PRIVATE_KEY,
  file: `${WATCHDOG_DIR}data/watchdog-local.jsonl`,
});

const st = newState(knownAddresses([...Object.values(dep), account.address]), pos("MAX_ACTIONS_PER_10MIN", 5));
const startMs = Date.now();
console.log(`airbag watchdog: chain ${chainId}, wallet ${dep.wallet}, signer ${account.address}, source ${source}, log sink ${sink}, pid ${process.pid}`);

// ---- agent decision stream readers. Each returns the new messages since the previous call.
const str = (v: unknown) => (typeof v === "string" ? v : "");
const parse = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined; // one bad line is skipped, never fatal
  }
};

const logFile = env.AGENT_LOG_FILE ?? `${AGENT_DIR}data/hcs-local.jsonl`;
let offset = 0;
let partial = "";
let firstRead = true;
function readFile(): unknown[] {
  let size: number;
  try {
    size = statSync(logFile).size;
  } catch {
    return []; // the agent has not logged yet
  }
  if (size < offset) [offset, partial] = [0, ""]; // file replaced or truncated: start over
  if (size === offset) return [];
  const buf = Buffer.alloc(size - offset);
  const fd = openSync(logFile, "r");
  try {
    readSync(fd, buf, 0, buf.length, offset);
  } finally {
    closeSync(fd);
  }
  offset = size;
  const lines = (partial + buf.toString("utf8")).split("\n");
  partial = lines.pop()!;
  let msgs = lines.map(parse);
  // On start, judge only the last LOOKBACK seconds: an old `blocked` from an earlier run must not pause now.
  if (firstRead) msgs = msgs.filter((m) => Date.parse(str((m as { ts?: unknown })?.ts)) >= startMs - LOOKBACK_MS);
  firstRead = false;
  return msgs;
}
const topicId = env.HCS_TOPIC_ID ?? "";
if (source === "hcs" && !/^\d+\.\d+\.\d+$/.test(topicId)) throw new Error(`HCS_TOPIC_ID must be a topic id like 0.0.123, got "${topicId}"`);
// Cursor by consensus timestamp at start (the agent's own `ts` field could be backdated), then by sequence number.
let mirrorNext = `/api/v1/topics/${topicId}/messages?order=asc&limit=100&timestamp=gt:${((startMs - LOOKBACK_MS) / 1000).toFixed(9)}`;
async function readMirror(): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let page = 0; page < 10; page++) {
    const res = await fetch(MIRROR_URL + mirrorNext, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`); // 429 / 5xx: retried next poll from the same cursor
    const body = (await res.json()) as { messages?: { sequence_number: number; message: string }[]; links?: { next?: string | null } };
    for (const m of body.messages ?? []) {
      out.push(parse(Buffer.from(m.message, "base64").toString("utf8")));
      mirrorNext = `/api/v1/topics/${topicId}/messages?order=asc&limit=100&sequencenumber=gt:${m.sequence_number}`;
    }
    if (!body.links?.next || !body.messages?.length) break;
  }
  return out;
}

// ---- onchain snapshot
let fromBlock = (await pub.getBlockNumber()) + 1n; // ActionExecuted from now on
async function readChain() {
  const latest = await pub.getBlockNumber();
  const to = latest - fromBlock > 999n ? fromBlock + 999n : latest; // relays cap eth_getLogs ranges
  const events = to >= fromBlock ? await pub.getContractEvents({ ...w, eventName: "ActionExecuted", fromBlock, toBlock: to }) : [];
  const [acct, balance, gasPrice, ...caps] = await Promise.all([
    pub.readContract({ address: dep.pool, abi: poolAbi, functionName: "getUserAccountData", args: [dep.wallet] }),
    pub.getBalance({ address: dep.agent }),
    pub.getGasPrice(),
    ...tokens.flatMap((t) => [pub.readContract({ ...w, functionName: "policy", args: [t.address] }), pub.readContract({ ...w, functionName: "spentToday", args: [t.address] })]),
  ]);
  if (to >= fromBlock) fromBlock = to + 1n;
  // ponytail: 1 day of costs = 24 wallet txs x 500k gas at today's gas price (HCS fees left out). Upgrade: measure.
  const minBalance = env.AGENT_MIN_BALANCE ? Number(env.AGENT_MIN_BALANCE) : Number(formatEther(gasPrice * 500_000n * 24n));
  return {
      hf: acct[1] === 0n ? Infinity : Number(formatUnits(acct[5], 18)),
      actions: events.length,
      balance: Number(formatEther(balance)),
      minBalance,
      caps: tokens.map((t, i) => ({
        token: t.name,
        cap: Number(formatUnits((caps[2 * i] as readonly [bigint, bigint])[1], t.dec)),
        spent: Number(formatUnits(caps[2 * i + 1] as bigint, t.dec)),
      })),
  };
}

// ---- pause: simulated first, skipped when already paused, retried every poll until it lands
let pendingPause: string | undefined;
let pauseFailures = 0;
async function pauseWallet(reason: string) {
  if (await pub.readContract({ ...w, functionName: "paused" })) {
    console.log(`wallet already paused (${reason})`);
    return true;
  }
  const { request } = await pub.simulateContract({ ...w, account, functionName: "pause" });
  const hash = await walletClient.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (receipt.status !== "success") throw new Error(`pause tx ${hash} reverted`);
  log("pause", { tx: hash, detail: `wallet paused by watchdog: ${reason}` });
  return true;
}

function handle(alerts: Alert[]) {
  for (const a of alerts) {
    log("alert", { hf: a.hf !== undefined && Number.isFinite(a.hf) ? Number(a.hf.toFixed(4)) : undefined, detail: `${a.pause ? "[pause] " : ""}${a.detail}` });
    if (a.pause) pendingPause ??= a.detail.slice(0, 200);
  }
}

let stopping = false;
const stop = () => (stopping ? process.exit(130) : (stopping = true));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
while (!stopping) {
  try {
    for (const m of source === "hcs" ? await readMirror() : readFile()) handle(fromLog(st, m));
  } catch (e) {
    console.error("[source] error:", safeErr(e)); // mirror node / file hiccup: keep watching
  }
  try {
    handle(fromChain(st, await readChain(), Date.now()));
  } catch (e) {
    console.error("[chain] error:", safeErr(e));
  }
  if (pendingPause) {
    try {
      if (await pauseWallet(pendingPause)) [pendingPause, pauseFailures] = [undefined, 0];
    } catch (e) {
      const err = safeErr(e);
      if (pauseFailures++ === 0) log("alert", { detail: `pause_failed (retrying every poll): ${err}` }); // logged once, not every poll
    }
  }
  for (let i = 0; i < POLL_MS / 100 && !stopping; i++) await new Promise((r) => setTimeout(r, 100));
}
await log.flush();
console.log("watchdog stopped");
