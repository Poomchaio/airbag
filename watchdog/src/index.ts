// Watchdog (F4): a separate process with its own pause-only key. Every poll it reads the wallet onchain, then the
// agent's new decision-log messages (HCS mirror node, or the local file mirror on anvil), applies the alert rules
// (rules.ts) and calls wallet.pause() on a pause alert. Its own alert / pause / heartbeat messages go to its own
// HCS topic (submit key = watchdog key) or a local file.
//
// Onchain reads are the trusted half: wallet actions are counted from ActionExecuted events (block time, HF just
// before each), not from the agent's log, so an agent that stops logging cannot hide a burst of actions.
//
//   pnpm watchdog          # = pnpm --filter watchdog dev
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, formatEther, formatUnits, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_DIR, loadDeployment } from "../../agent/src/config.ts";
import { makeLogger, safeErr } from "../../agent/src/hcs.ts";
import { knownAddresses } from "../../agent/src/safety.ts";
import { fromChain, fromLog, newState, pauseDecision, POLICIES, restore, save, type ActionEvent, type Alert, type PendingPause, type Policy } from "./rules.ts";
import { fileTail, readMirror, type Cursor } from "./sources.ts";

const env = process.env;
const pos = (name: string, def: number) => (Number(env[name]) > 0 ? Number(env[name]) : def);
const RPC_URL = env.RPC_URL ?? "http://127.0.0.1:8545";
const POLL_MS = pos("POLL_SECONDS", 3) * 1000;
const LOOKBACK_MS = pos("LOOKBACK_SECONDS", 60) * 1000;
const HEARTBEAT_MS = pos("HEARTBEAT_SECONDS", 300) * 1000;
const MIRROR_URL = env.MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const POLICY = (env.INJECTION_POLICY ?? "pause_if_healthy") as Policy;
if (!POLICIES.includes(POLICY)) throw new Error(`INJECTION_POLICY must be one of ${POLICIES.join(" | ")}, got "${POLICY}"`);
const DEFAULT_TRIGGER_HF = 1.5; // wallets without triggerHf() (pre risk profile): the agent's Balanced default
// Cursor + own local log. WATCHDOG_DATA_DIR lets local demos keep their own, so they never touch the testnet cursor.
const DATA = env.WATCHDOG_DATA_DIR ? `${env.WATCHDOG_DATA_DIR.replace(/\/+$/, "")}/` : `${new URL("..", import.meta.url).pathname}data/`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const walletAbi = parseAbi([
  "function watchdog() view returns (address)",
  "function paused() view returns (bool)",
  "function pause()",
  "function triggerHf() view returns (uint256)",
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
const oracleAbi = parseAbi(["function getPrice(address) view returns (uint256)"]);

/** Startup reads retry with backoff (1s .. 30s): the watchdog must come up once the RPC is back, not exit. */
async function retry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const ms = Math.min(30_000, 1000 * 2 ** i);
      console.error(`[startup] ${what} failed: ${safeErr(e)}; retry in ${ms / 1000}s`);
      await sleep(ms);
    }
  }
}

// ---- chain + key
const chainId = await retry("chain id", () => createPublicClient({ transport: http(RPC_URL) }).getChainId());
const chain = defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } });
const pub = createPublicClient({ chain, transport: http(RPC_URL) });
const HEAD_LAG = chainId === 31337 ? 0n : 1n; // see readChain
const dep = loadDeployment(chainId);
const w = { address: dep.wallet, abi: walletAbi } as const;
// EVM_PRIVATE_KEY overrides on anvil (anvil's public account 2), so the real watchdog key never signs local txs.
const key = (env.EVM_PRIVATE_KEY ?? env.WATCHDOG_PRIVATE_KEY) as Hex | undefined;
if (!key) throw new Error("set WATCHDOG_PRIVATE_KEY in watchdog/.env (or EVM_PRIVATE_KEY on anvil)");
const account = privateKeyToAccount(key);
const boot = await retry("wallet reads", async () => ({
  watchdog: await pub.readContract({ ...w, functionName: "watchdog" }),
  latest: await pub.getBlockNumber(),
  decimals: await Promise.all([dep.mWETH, dep.mUSDC].map((t) => pub.readContract({ address: t, abi: erc20Abi, functionName: "decimals" }))),
}));
if (boot.watchdog.toLowerCase() !== account.address.toLowerCase()) throw new Error(`signer ${account.address} is not wallet.watchdog() ${boot.watchdog}`);
const walletClient = createWalletClient({ account, chain, transport: http(RPC_URL) });
const tokens = [
  { name: "mWETH", address: dep.mWETH, dec: boot.decimals[0] },
  { name: "mUSDC", address: dep.mUSDC, dec: boot.decimals[1] },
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
  file: `${DATA}watchdog-local.jsonl`,
});

const st = newState(knownAddresses(dep), { maxActions: pos("MAX_ACTIONS_PER_10MIN", 5), policy: POLICY });
const startMs = Date.now();

// ---- cursor, persisted so a restart neither misses nor re-judges messages; the LOOKBACK window is for a first start
const CURSOR_FILE = `${DATA}cursor.json`;
const topicId = env.HCS_TOPIC_ID ?? "";
if (source === "hcs" && !/^\d+\.\d+\.\d+$/.test(topicId)) throw new Error(`HCS_TOPIC_ID must be a topic id like 0.0.123, got "${topicId}"`);
const cursor: Cursor = (() => {
  try {
    const c = JSON.parse(readFileSync(CURSOR_FILE, "utf8")) as Cursor;
    // Same chain AND same wallet: a fresh deploy (anvil, or the testnet redeploy) must not inherit a pending pause.
    if (c.chainId === chainId && c.wallet?.toLowerCase() === dep.wallet.toLowerCase()) return { ...c, seq: c.topic === topicId ? c.seq : undefined };
  } catch {
    // first start (or unreadable cursor): fall back to the lookback window
  }
  return { chainId, wallet: dep.wallet, fileOffset: 0 };
})();
cursor.topic = topicId;
if (cursor.block === undefined || BigInt(cursor.block) > boot.latest) cursor.block = String(boot.latest); // anvil restarted: start from now
function saveCursor() {
  Object.assign(cursor, save(st, pendingPause));
  mkdirSync(DATA, { recursive: true });
  writeFileSync(`${CURSOR_FILE}.tmp`, JSON.stringify(cursor));
  renameSync(`${CURSOR_FILE}.tmp`, CURSOR_FILE);
}
console.log(`airbag watchdog: chain ${chainId}, wallet ${dep.wallet}, signer ${account.address}, source ${source}, policy ${POLICY}, log sink ${sink}, pid ${process.pid}`);

const tail = fileTail(env.AGENT_LOG_FILE ?? `${AGENT_DIR}data/hcs-local.jsonl`, cursor, startMs - LOOKBACK_MS);
const mirror = { mirrorUrl: MIRROR_URL, topicId, sinceMs: startMs - LOOKBACK_MS };

// ---- onchain snapshot
let lastHf: number | undefined;
const hfOf = (acct: readonly bigint[]) => (acct[1] === 0n ? Infinity : Number(formatUnits(acct[5], 18)));
const isRevert = (e: unknown) => e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError);
async function readChain() {
  // Stop HEAD_LAG blocks short of the head: relays (Hashio) can serve a block before its logs are indexed. Not on
  // anvil: it mines only on a tx, so the newest block (the last action) could stay unread until the next tx.
  const to = (await pub.getBlockNumber()) - HEAD_LAG;
  const from = BigInt(cursor.block!) + 1n;
  const upTo = to - from > 999n ? from + 999n : to; // relays cap eth_getLogs ranges
  const events = upTo >= from ? await pub.getContractEvents({ ...w, eventName: "ActionExecuted", fromBlock: from, toBlock: upTo }) : [];
  const [acct, paused, trig, price, balance, gasPrice, head, ...caps] = await Promise.all([
    pub.readContract({ address: dep.pool, abi: poolAbi, functionName: "getUserAccountData", args: [dep.wallet] }),
    pub.readContract({ ...w, functionName: "paused" }),
    pub.readContract({ ...w, functionName: "triggerHf" }).catch((e: unknown) => (isRevert(e) ? undefined : Promise.reject(e))),
    // A failed price read must not hide HF: NaN, and the price check skips it.
    pub.readContract({ address: dep.oracle, abi: oracleAbi, functionName: "getPrice", args: [dep.mWETH] }).catch(() => undefined),
    pub.getBalance({ address: dep.agent }),
    pub.getGasPrice(),
    pub.getBlock({ blockNumber: upTo >= from ? upTo : to }),
    ...tokens.flatMap((t) => [pub.readContract({ ...w, functionName: "policy", args: [t.address] }), pub.readContract({ ...w, functionName: "spentToday", args: [t.address] })]),
  ]);
  // Each action: its block's time, and HF at the block before it (fallback: the HF read at the previous poll).
  const blockMs = new Map<bigint, number>();
  const actions: ActionEvent[] = [];
  for (const ev of events) {
    if (!blockMs.has(ev.blockNumber)) blockMs.set(ev.blockNumber, Number((await pub.getBlock({ blockNumber: ev.blockNumber })).timestamp) * 1000);
    const before = await pub
      .readContract({ address: dep.pool, abi: poolAbi, functionName: "getUserAccountData", args: [dep.wallet], blockNumber: ev.blockNumber - 1n })
      .then(hfOf, () => lastHf);
    actions.push({ ms: blockMs.get(ev.blockNumber)!, hfBefore: before });
  }
  if (upTo >= from) cursor.block = String(upTo);
  const hf = hfOf(acct);
  lastHf = hf;
  // ponytail: 1 day of costs = 24 wallet txs x 500k gas at today's gas price (HCS fees left out). Upgrade: measure.
  const minBalance = env.AGENT_MIN_BALANCE ? Number(env.AGENT_MIN_BALANCE) : Number(formatEther(gasPrice * 500_000n * 24n));
  return {
    hf,
    triggerHf: trig === undefined ? DEFAULT_TRIGGER_HF : Number(formatUnits(trig, 18)),
    price: price === undefined ? NaN : Number(formatUnits(price, 8)),
    paused,
    chainNowMs: Number(head.timestamp) * 1000,
    actions,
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
let pendingPause: PendingPause | undefined;
let pauseFailures = 0;
// Re-arm what the last run had not finished: a pause that had not landed, the action-rate window, the last action.
pendingPause = restore(st, cursor);
if (pendingPause) console.log(`re-armed pending ${pendingPause.kind} pause from the last run: ${pendingPause.detail}`);
let paused = false; // last onchain read
async function pauseWallet(reason: string) {
  if (await pub.readContract({ ...w, functionName: "paused" })) {
    console.log(`wallet already paused (${reason})`);
    return true;
  }
  const { request } = await pub.simulateContract({ ...w, account, functionName: "pause" });
  const hash = await walletClient.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (receipt.status !== "success") throw new Error(`pause tx ${hash} reverted`);
  paused = true;
  log("pause", { tx: hash, detail: `wallet paused by watchdog: ${reason}` });
  return true;
}

function handle(alerts: Alert[]) {
  for (const a of alerts) {
    const hf = a.hf !== undefined && Number.isFinite(a.hf) ? Number(a.hf.toFixed(4)) : undefined;
    // While paused, alerts driven by the agent's log stay local: whoever holds the agent key could otherwise make
    // the watchdog spend its HBAR on topic fees. Chain alerts are one per condition, so they still go to HCS.
    log("alert", { hf, detail: `${a.pause ? "[pause] " : ""}${a.detail}` }, { localOnly: paused && a.source === "log" });
    if (a.pause && (!pendingPause || (pendingPause.kind === "news" && a.kind !== "news"))) {
      pendingPause = { detail: a.detail.slice(0, 200), kind: a.kind ?? "hard", atMs: Date.now() }; // a hard reason wins
    }
  }
}

let stopping = false;
const stop = () => (stopping ? process.exit(130) : (stopping = true));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
let lastBeat = 0;
while (!stopping) {
  let chainOk = false;
  try {
    const snap = await readChain(); // first, so injection decisions see the current HF / trigger
    paused = snap.paused;
    handle(fromChain(st, snap, Date.now()));
    chainOk = true;
  } catch (e) {
    console.error("[chain] error:", safeErr(e));
  }
  try {
    const onMsg = (m: unknown) => handle(fromLog(st, m, Date.now()));
    await (source === "hcs" ? readMirror(cursor, mirror, onMsg) : tail(onMsg));
  } catch (e) {
    console.error("[source] error:", safeErr(e)); // mirror node / file hiccup: keep watching
  }
  // A news pause is re-decided on this poll's chain read, so without one it waits. A hard pause does not depend on
  // it (one failing read, e.g. Hashio eth_getLogs, must not block it forever); pauseWallet checks paused() itself.
  const decision = pendingPause && (chainOk || pendingPause.kind === "hard") ? pauseDecision(st, pendingPause, Date.now()) : undefined;
  if (pendingPause && decision && !decision.send) {
    log("alert", { detail: `pause_dropped: ${decision.why}; was: ${pendingPause.detail}`.slice(0, 600) });
    [pendingPause, pauseFailures] = [undefined, 0];
  } else if (pendingPause && decision) {
    try {
      if (await pauseWallet(pendingPause.detail)) [pendingPause, pauseFailures] = [undefined, 0];
    } catch (e) {
      const err = safeErr(e);
      if (pauseFailures++ === 0) log("alert", { detail: `pause_failed (retrying every poll): ${err}` }); // logged once, not every poll
    }
  }
  saveCursor(); // after the pause attempt: an unlanded pause is saved with the advanced cursor
  if (Date.now() - lastBeat >= HEARTBEAT_MS) {
    lastBeat = Date.now();
    const at = source === "hcs" ? `seq ${cursor.seq ?? "-"}` : `offset ${cursor.fileOffset}`;
    log("heartbeat", { hf: st.hf !== undefined && Number.isFinite(st.hf) ? Number(st.hf.toFixed(4)) : undefined, detail: `ok; paused ${paused}; policy ${POLICY}; ${source} ${at}; block ${cursor.block}` });
  }
  for (let i = 0; i < POLL_MS / 100 && !stopping; i++) await sleep(100);
}
saveCursor();
await log.flush();
console.log("watchdog stopped");
