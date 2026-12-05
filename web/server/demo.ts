// Public demo API (F5 "Test it here"): fixed owner / liquidator operations on the demo deployment, so a judge with
// no wallet can drive the whole crash test. Server-only: the signing keys come from server env and never reach the
// client. Every action reads chain state first and refuses no-ops, so spam cannot burn the owner's HBAR.
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  defineChain,
  formatUnits,
  http,
  nonceManager,
  parseAbi,
  type Abi,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_TICK_GAP_S, BUDGET_REFUSAL, LIQUIDATOR_APPROVAL, PRICE_COOLDOWN_S, budgetOk, requestGate, SEED_PRICE, WICK_PRICE, crashTarget, isDemoAction, planReset, type AgentResult, type Call, type DemoAction, type DemoResponse, type Target } from "../src/demo.ts";
import { liquidateOutcome } from "../src/lib.ts";

export type DemoDeployment = Record<"wallet" | "pool" | "oracle" | "mWETH" | "mUSDC" | "owner" | "liquidator" | "unguarded", Address> & { chainId: number };
export type DemoEnv = {
  rpcUrl: string;
  ownerKey: Hex;
  liquidatorKey: Hex;
  deployment: DemoDeployment;
  /** One agent tick; `minBlock` = receipt block of a tx it must see (the relay's `latest` lags receipts). */
  runAgent: (minBlock?: bigint) => Promise<AgentResult>;
  /** Agent HCS topic: the agent_tick gap is checked on the mirror node (all instances). Unset (file sink) = per-instance gap only. */
  agentTopic?: string;
  mirrorUrl: string;
};

const ABI: Record<Target, Abi> = {
  oracle: parseAbi([
    "function getPrice(address) view returns (uint256)",
    "function setPrice(address asset, uint256 price)",
    "event PriceSet(address indexed asset, uint256 price)",
    "error OwnableUnauthorizedAccount(address account)",
  ]),
  wallet: parseAbi([
    "function owner() view returns (address)",
    "function paused() view returns (bool)",
    "function spentToday(address) view returns (uint256)",
    "function openPosition(address pool, address collateral, uint256 collateralAmount, address debtAsset, uint256 borrowAmount)",
    "function ownerRepay(address pool, address asset, uint256 amount)",
    "function ownerWithdrawCollateral(address pool, address asset, uint256 amount)",
    "function withdraw(address token, uint256 amount, address to)",
    "function unpause()",
    "function resetSpent(address token)",
    "error OwnableUnauthorizedAccount(address account)",
    "error ExpectedPause()",
  ]),
  pool: parseAbi([
    "function getUserAccountData(address) view returns (uint256 totalCollateralETH, uint256 totalDebtETH, uint256 availableBorrowsETH, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
    "function collateralOf(address user, address asset) view returns (uint256)",
    "function debtOf(address user, address asset) view returns (uint256)",
    "function deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
    "function withdraw(address asset, uint256 amount, address to) returns (uint256)",
    "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
    "function repay(address asset, uint256 amount, uint256 rateMode, address onBehalfOf) returns (uint256)",
    "function liquidate(address collateralAsset, address debtAsset, address user, uint256 debtToCover) returns (uint256 debtCovered, uint256 collateralSeized)",
    "error UnknownReserve(address asset)",
    "error ZeroAmount()",
    "error NoDebt()",
    "error InsufficientCollateral()",
    "error HealthFactorTooLow(uint256 healthFactor)",
    "error HealthFactorNotBelowOne(uint256 healthFactor)",
    "error BorrowExceedsLtv()",
    "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
    "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  ]),
  mWETH: [],
  mUSDC: [],
};
ABI.mWETH = ABI.mUSDC = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
  "error OwnableUnauthorizedAccount(address account)",
]);

const HEX_KEY = /^0x[0-9a-fA-F]{64}$/;
const AGENT_MIN_INTERVAL_MS = 10_000;
// ponytail: per-instance guards only (module state survives between requests on a warm instance, not across
// instances). Two judges on two instances can still race (nonce clash, double mint fixed by the next reset); the UI
// says it is a shared demo. Upgrade: a lock in a KV store.
let running: DemoAction | undefined;
let lastAgentRunMs = 0;

class Refused extends Error {}
/** Message already safe to show (built from errText or fixed text). */
class PublicError extends Error {}

type Ctx = ReturnType<typeof clients> & { dep: DemoDeployment; env: DemoEnv; runAgent: DemoEnv["runAgent"]; txs: DemoResponse["txs"]; /** Newest receipt block of this request (0 = none yet). */ lastBlock: bigint };

function clients(env: DemoEnv) {
  const chain = defineChain({
    id: env.deployment.chainId,
    name: `chain-${env.deployment.chainId}`,
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
    rpcUrls: { default: { http: [env.rpcUrl] } },
  });
  const transport = http(env.rpcUrl, { retryCount: 2, timeout: 30_000 });
  const pub = createPublicClient({ chain, transport, pollingInterval: 1_000 });
  // nonceManager: sequential txs of one request never reuse a nonce while the relay's count lags.
  const owner = createWalletClient({ account: privateKeyToAccount(env.ownerKey, { nonceManager }), chain, transport });
  const liquidator = createWalletClient({ account: privateKeyToAccount(env.liquidatorKey, { nonceManager }), chain, transport });
  return { pub, owner, liquidator };
}

const read = <T>(c: Ctx, to: Target, functionName: string, args: readonly unknown[] = []) =>
  c.pub.readContract({ address: c.dep[to], abi: ABI[to], functionName, args }) as Promise<T>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Fallback backoff if a pinned simulation still reverts right after a receipt (should be rare, see `pinned`). */
const SIM_RETRY_MS = [1_000, 2_000];

/**
 * Block to simulate / estimate at: the relay head, never below the newest receipt of this request. Hashio's `latest`
 * can lag a just-received receipt (seen live: the twin's deposit reverted right after its approve), but reads at an
 * explicit block number are current. Undefined before the first tx (plain `latest`).
 */
async function pinned(c: Ctx): Promise<bigint | undefined> {
  if (!c.lastBlock) return undefined;
  const head = await c.pub.getBlockNumber({ cacheTime: 0 });
  return head > c.lastBlock ? head : c.lastBlock;
}

/**
 * Simulate at the pinned block (a revert is reported decoded, nothing sent), estimate gas there too (writeContract
 * would estimate at the lagging `latest`), send, wait for the receipt, remember its block.
 */
async function send(c: Ctx, who: "owner" | "liquidator", call: Call): Promise<{ hash: Hash; result: unknown }> {
  const wc = c[who];
  if (!budgetOk(await c.pub.getBalance({ address: wc.account.address }))) throw new Refused(BUDGET_REFUSAL);
  const base = { account: wc.account, address: c.dep[call.to], abi: ABI[call.to], functionName: call.fn, args: call.args } as const;
  let sim: Awaited<ReturnType<typeof c.pub.simulateContract>> | undefined;
  let gas: bigint | undefined;
  for (let i = 0; !sim; i++) {
    try {
      const blockNumber = await pinned(c);
      sim = await c.pub.simulateContract({ ...base, blockNumber });
      if (blockNumber !== undefined) gas = ((await c.pub.estimateContractGas({ ...base, blockNumber })) * 12n) / 10n; // Hedera bills >= 80% of the limit: small margin only
    } catch (e) {
      sim = undefined;
      const reverted = e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError);
      if (!reverted || !c.lastBlock || i >= SIM_RETRY_MS.length) throw new PublicError(`${call.label}: ${errText(e)}`, { cause: e });
      await sleep(SIM_RETRY_MS[i]);
    }
  }
  const hash = await wc.writeContract({ ...sim.request, gas } as Parameters<typeof wc.writeContract>[0]);
  c.txs.push({ label: call.label, hash });
  const r = await c.pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
  if (r.status !== "success") throw new PublicError(`${call.label}: reverted onchain`);
  if (r.blockNumber > c.lastBlock) c.lastBlock = r.blockNumber;
  return { hash, result: sim.result };
}

/**
 * Short public error text: decoded custom error name(args), else the revert reason, else viem's first message line
 * (a trailing ":" means viem had nothing to add). URLs (may embed RPC keys) redacted. Full error to the function log.
 */
export function errText(e: unknown): string {
  console.error(e);
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (rev instanceof ContractFunctionRevertedError) {
      if (rev.data?.errorName) return `${rev.data.errorName}(${(rev.data.args ?? []).map(String).join(", ")})`;
      if (rev.reason) return `reverted: ${rev.reason}`;
      return "reverted without a reason (the relay may be behind, try again)";
    }
  }
  const err = e as { shortMessage?: string; message?: string };
  const line = (err?.shortMessage ?? err?.message ?? "error").split("\n")[0].trim().replace(/:$/, "");
  return line.replace(/[a-z][\w+.-]*:\/\/\S+/gi, "<rpc>").slice(0, 300);
}

const usd = (p: bigint) => `$${Number(formatUnits(p, 8)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Refuse a price change within PRICE_COOLDOWN_S of the last one (oracle PriceSet events, any caller). */
async function priceCooldown(c: Ctx) {
  const head = await c.pub.getBlockNumber();
  const logs = await c.pub.getContractEvents({ address: c.dep.oracle, abi: ABI.oracle, eventName: "PriceSet", fromBlock: head > 100n ? head - 100n : 0n, toBlock: head });
  const last = logs.at(-1);
  if (!last?.blockNumber) return;
  const { timestamp } = await c.pub.getBlock({ blockNumber: last.blockNumber });
  const left = PRICE_COOLDOWN_S - Math.floor(Date.now() / 1000 - Number(timestamp));
  if (left > 0) throw new Refused(`The price was changed less than ${PRICE_COOLDOWN_S}s ago (maybe by someone else). Try again in ${left}s.`);
}

/** Refuse a manual agent tick within AGENT_TICK_GAP_S of the newest agent topic message. Fails closed on a mirror error. */
async function agentGap(c: Ctx) {
  const topic = c.env.agentTopic;
  if (!topic) return;
  let ts: string | undefined;
  try {
    const r = await fetch(`${c.env.mirrorUrl}/api/v1/topics/${topic}/messages?order=desc&limit=1`, { signal: AbortSignal.timeout(8_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const body = (await r.json()) as { messages?: { consensus_timestamp?: unknown }[] };
    const t = body.messages?.[0]?.consensus_timestamp;
    ts = typeof t === "string" ? t : undefined;
  } catch (e) {
    console.error("[demo] mirror read failed", e);
    throw new Refused("Cannot check when the agent last ran (mirror node unreachable). Try again in a minute.");
  }
  if (!ts) return; // empty topic
  const left = AGENT_TICK_GAP_S - Math.floor(Date.now() / 1000 - Number(ts.split(".")[0]));
  if (left > 0) throw new Refused(`The agent ran less than ${AGENT_TICK_GAP_S}s ago (maybe for someone else). Try again in ${left}s.`);
}

/** Owner sets the mWETH price, then one agent tick that reads at least at the price tx's block. */
async function movePrice(c: Ctx, target: bigint, label: string, out: DemoResponse) {
  await send(c, "owner", { label, to: "oracle", fn: "setPrice", args: [c.dep.mWETH, target] });
  await agentTick(c, out);
}

async function agentTick(c: Ctx, out: DemoResponse) {
  lastAgentRunMs = Date.now();
  try {
    out.agent = await c.runAgent(c.lastBlock || undefined);
  } catch (e) {
    out.agentError = `Agent tick failed: ${errText(e)}`;
  }
}

async function reset(c: Ctx, out: DemoResponse) {
  const d = c.dep;
  const onchainOwner = await read<Address>(c, "wallet", "owner");
  if (onchainOwner.toLowerCase() !== c.owner.account.address.toLowerCase()) throw new Error("demo server misconfigured: owner key is not wallet.owner()");
  const twinIsOwner = d.unguarded.toLowerCase() === onchainOwner.toLowerCase();
  const [wethPrice, usdcPrice, coll, debt, idleWeth, idleUsdc, paused, spentWeth, spentUsdc, liquidatorUsdc, twinColl, twinDebt] = await Promise.all([
    read<bigint>(c, "oracle", "getPrice", [d.mWETH]),
    read<bigint>(c, "oracle", "getPrice", [d.mUSDC]),
    read<bigint>(c, "pool", "collateralOf", [d.wallet, d.mWETH]),
    read<bigint>(c, "pool", "debtOf", [d.wallet, d.mUSDC]),
    read<bigint>(c, "mWETH", "balanceOf", [d.wallet]),
    read<bigint>(c, "mUSDC", "balanceOf", [d.wallet]),
    read<boolean>(c, "wallet", "paused"),
    read<bigint>(c, "wallet", "spentToday", [d.mWETH]),
    read<bigint>(c, "wallet", "spentToday", [d.mUSDC]),
    read<bigint>(c, "mUSDC", "balanceOf", [d.liquidator]),
    twinIsOwner ? read<bigint>(c, "pool", "collateralOf", [d.unguarded, d.mWETH]) : 0n,
    twinIsOwner ? read<bigint>(c, "pool", "debtOf", [d.unguarded, d.mUSDC]) : 0n,
  ]);
  const plan = planReset(
    {
      wethPrice,
      usdcPrice,
      wallet: { coll, debt, idleWeth, idleUsdc, paused, spentWeth, spentUsdc },
      twin: twinIsOwner ? { coll: twinColl, debt: twinDebt } : undefined,
      liquidatorUsdc,
    },
    { wallet: d.wallet, pool: d.pool, owner: onchainOwner, liquidator: d.liquidator, mWETH: d.mWETH, mUSDC: d.mUSDC },
  );
  if (!plan.length) throw new Refused("Already in the fresh state ($3,000, both positions at HF 1.6): nothing to reset.");
  await priceCooldown(c);
  for (const call of plan) await send(c, "owner", call);
  out.note = `Reset done in ${plan.length} transaction${plan.length > 1 ? "s" : ""}: $3,000, both positions 10 mWETH / 15,000 mUSDC (HF 1.6), agent caps reset. Risk profile kept.${twinIsOwner ? "" : " The twin is not the owner's account, so it was not reset."}`;
}

async function liquidateTwin(c: Ctx, out: DemoResponse) {
  const d = c.dep;
  const [acct, debt, balance, allowance] = await Promise.all([
    read<readonly bigint[]>(c, "pool", "getUserAccountData", [d.unguarded]),
    read<bigint>(c, "pool", "debtOf", [d.unguarded, d.mUSDC]),
    read<bigint>(c, "mUSDC", "balanceOf", [c.liquidator.account.address]),
    read<bigint>(c, "mUSDC", "allowance", [c.liquidator.account.address, d.pool]),
  ]);
  const hf = acct[5];
  if (acct[1] === 0n) throw new Refused("Without Airbag has no debt left. Reset to rebuild it.");
  if (hf >= 10n ** 18n) throw new Refused(`Without Airbag HF is ${Number(formatUnits(hf, 18)).toFixed(3)} (>= 1), so the pool would refuse. Crash the price first, or reset if it was already liquidated.`);
  const need = debt / 2n; // MockLendingPool close factor: one call covers at most 50% of the debt
  if (balance < need) throw new Refused("The demo liquidator is out of mUSDC. Press Reset to top it up.");
  if (allowance < need) await send(c, "liquidator", { label: "Liquidator approves mUSDC to the pool", to: "mUSDC", fn: "approve", args: [d.pool, LIQUIDATOR_APPROVAL] });
  const args = [d.mWETH, d.mUSDC, d.unguarded, LIQUIDATOR_APPROVAL] as const;
  const { result } = await send(c, "liquidator", { label: "Liquidate Without Airbag", to: "pool", fn: "liquidate", args });
  const [covered, seized] = result as readonly [bigint, bigint];
  const fmt = (v: bigint, dec: number) => Number(formatUnits(v, dec)).toLocaleString("en-US", { maximumFractionDigits: 4 });
  out.note = `Without Airbag liquidated at HF ${Number(formatUnits(hf, 18)).toFixed(3)}: ${fmt(covered, 6)} mUSDC debt covered, ${fmt(seized, 18)} mWETH collateral taken (incl. 10% bonus).`;
}

/** Simulation only: never sends. The pool's refusal (HealthFactorNotBelowOne) is the expected outcome. */
async function liquidateAirbag(c: Ctx, out: DemoResponse) {
  const d = c.dep;
  try {
    await c.pub.simulateContract({ account: c.liquidator.account, address: d.pool, abi: ABI.pool, functionName: "liquidate", args: [d.mWETH, d.mUSDC, d.wallet, LIQUIDATOR_APPROVAL] });
  } catch (e) {
    const rev = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    const name = rev instanceof ContractFunctionRevertedError ? rev.data?.errorName : undefined;
    if (!name) throw e;
    const o = liquidateOutcome(name, (rev as ContractFunctionRevertedError).data?.args ?? [], 6);
    if (o.kind === "refused") throw new Refused(`${o.text}. Simulated only, nothing was sent.`);
    if (o.kind === "error") throw new PublicError(`simulation reverted: ${name}`, { cause: e });
    // HF < 1 but the pool stopped on the liquidator's allowance: it would liquidate after an approve.
    out.note = "The Airbag wallet is below HF 1 right now: the pool would accept a liquidation. Simulated only, nothing was sent.";
    return;
  }
  out.note = "The Airbag wallet is below HF 1 right now: the pool would accept a liquidation. Simulated only, nothing was sent.";
}

export async function runAction(action: DemoAction, env: DemoEnv): Promise<DemoResponse> {
  const out: DemoResponse = { ok: false, action, txs: [] };
  const c: Ctx = { ...clients(env), dep: env.deployment, env, runAgent: env.runAgent, txs: out.txs, lastBlock: 0n };
  const readOnly = action === "liquidate_airbag";
  if (!readOnly && running) return { ...out, refused: "Another demo action is still running. Try again in a few seconds." };
  if (!readOnly) running = action;
  try {
    const chainId = await c.pub.getChainId();
    if (chainId !== env.deployment.chainId) throw new Error("demo server misconfigured: RPC chain does not match the deployment");
    if (action === "reset") await reset(c, out);
    else if (action === "crash_step" || action === "wick" || action === "recover") {
      const price = await read<bigint>(c, "oracle", "getPrice", [c.dep.mWETH]);
      const target = action === "crash_step" ? crashTarget(price) : action === "wick" ? (price === SEED_PRICE ? WICK_PRICE : null) : price === SEED_PRICE ? null : SEED_PRICE;
      if (target === null) {
        throw new Refused(
          action === "crash_step"
            ? `The price is already at the ${usd(price)} floor (-40%). Reset to start over.`
            : action === "wick"
              ? `A wick starts from $3,000; the price is ${usd(price)}. Recover or reset first.`
              : "The price is already $3,000.",
        );
      }
      await priceCooldown(c);
      await movePrice(c, target, `Set mWETH price ${usd(price)} -> ${usd(target)}`, out);
    } else if (action === "agent_tick") {
      const wait = Math.ceil((lastAgentRunMs + AGENT_MIN_INTERVAL_MS - Date.now()) / 1000);
      if (wait > 0) throw new Refused(`The agent just ran. Try again in ${wait}s.`);
      await agentGap(c);
      await agentTick(c, out);
    } else if (action === "liquidate_twin") await liquidateTwin(c, out);
    else await liquidateAirbag(c, out);
    out.ok = true;
  } catch (e) {
    if (e instanceof Refused) out.refused = e.message;
    else out.error = e instanceof PublicError ? e.message : errText(e);
  } finally {
    if (!readOnly) running = undefined;
  }
  return out;
}

const MAX_BODY = 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (b: Buffer) => {
      size += b.length;
      if (size <= MAX_BODY) chunks.push(b);
      else reject(new Error("body too large")); // keep draining (discarded) so the 400 still reaches the client
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Env from the server's process env. Undefined = not configured (the response never says which name is missing). */
export function envFromProcess(deployment: DemoDeployment, runAgent: DemoEnv["runAgent"]): DemoEnv | undefined {
  const { RPC_URL, OWNER_PRIVATE_KEY, LIQUIDATOR_PRIVATE_KEY, HCS_TOPIC_ID, HCS_SINK, MIRROR_URL } = process.env;
  if (!RPC_URL || !HEX_KEY.test(OWNER_PRIVATE_KEY ?? "") || !HEX_KEY.test(LIQUIDATOR_PRIVATE_KEY ?? "")) return undefined;
  // Testnet (296) always logs to HCS: a missing topic id is a misconfiguration, not a reason to skip the gap check.
  const agentTopic = HCS_SINK === "file" ? undefined : HCS_TOPIC_ID;
  if (!agentTopic && deployment.chainId === 296) return undefined;
  return {
    rpcUrl: RPC_URL,
    ownerKey: OWNER_PRIVATE_KEY as Hex,
    liquidatorKey: LIQUIDATOR_PRIVATE_KEY as Hex,
    deployment,
    runAgent,
    agentTopic,
    mirrorUrl: MIRROR_URL || "https://testnet.mirrornode.hedera.com",
  };
}

/** Node (req, res) handler: POST {"action": "<DemoAction>"} -> DemoResponse JSON. */
export function demoHandler(getEnv: () => DemoEnv | undefined) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const reply = (status: number, body: DemoResponse) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify(body));
    };
    const bad = (status: number, error: string) => reply(status, { ok: false, action: "unknown", txs: [], error });
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return bad(405, "Use POST.");
    }
    const h = (name: string) => {
      const v = req.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };
    const blocked = requestGate({ contentType: h("content-type"), secFetchSite: h("sec-fetch-site"), origin: h("origin"), host: h("host") });
    if (blocked) return bad(blocked.startsWith("Content-Type") ? 415 : 403, blocked);
    let action: unknown;
    try {
      action = (JSON.parse(await readBody(req)) as { action?: unknown })?.action;
    } catch {
      return bad(400, "Body must be JSON: {\"action\": \"...\"}.");
    }
    if (!isDemoAction(action)) return bad(400, "Unknown action.");
    const env = getEnv();
    if (!env) return reply(503, { ok: false, action, txs: [], error: "The demo server is not configured." });
    const out = await runAction(action, env);
    // A refusal is a normal answer (cooldown, no-op, the pool saying no): 200 with ok:false + refused. 5xx = real error.
    reply(out.ok || out.refused ? 200 : 500, out);
  };
}
