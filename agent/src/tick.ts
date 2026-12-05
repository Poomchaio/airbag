// Market Watcher tick (F2), shared by the long-running loop (src/index.ts) and the stateless one-shot entry
// (`runOnce`, e.g. a serverless function). One tick: read the position, oracle and Uniswap prices, compute triggers,
// and on a trigger wake the Rescue Planner; its proposal goes through the Safety Checker before the agent key calls
// the Guardrail Wallet. Emergency floor (HF < 1.1) acts without the LLM. Every decision (incl. hold) is logged to
// HCS (F4) with a reasoningHash of the stored full reasoning.
// No side effects on import: no chain connection, no file reads, no loop.
import { connect, type Chain } from "./chain.ts";
import { config, type Deployment } from "./config.ts";
import { lastActionText, type AgentRecords } from "./ens.ts";
import { makeLogger, safeErr, storeReasoning, type Logger } from "./hcs.ts";
import { plan, hold, type Proposal } from "./planner.ts";
import { check, maxAmount, NO_PLAN, plannerDue, rescue, targetUnreachable, type PlanMemo, type State } from "./safety.ts";
import { divergence, uniswapPrice } from "./uniswap.ts";

const round = (x: number, d = 4) => (Number.isFinite(x) ? Number(x.toFixed(d)) : x);

/** What the watcher carries from one tick to the next. The loop keeps one; a one-shot tick derives a fresh one. */
export type TickState = {
  history: { t: number; price: number; hf: number }[];
  base?: { oracle: number; uni: number; t: number }; // cross-check baseline
  baseOracle?: number; // when set, the baseline's oracle side (one-shot: the seed price), else the first oracle read
  lastActionMs: number;
  lastEmergencyHoldMs: number;
  lastPlan: PlanMemo;
  divergenceFlagged: boolean;
  uniswapDown: boolean;
  profileSeen?: string; // "trigger/target" or "issue: ...", to alert once on fallback or owner change
  unreachableAlerted: boolean; // once per crash episode (HF below the owner's trigger)
  news: string[]; // screened news for the planner (the loop fills it from NEWS_FILE)
};

export const freshState = (over: Partial<TickState> = {}): TickState => ({
  history: [],
  lastActionMs: 0,
  lastEmergencyHoldMs: 0,
  lastPlan: NO_PLAN,
  divergenceFlagged: false,
  uniswapDown: false,
  unreachableAlerted: false,
  news: [],
  ...over,
});

export type TickDeps = {
  chain: Chain;
  log: Logger;
  ens?: { update: (r: AgentRecords) => void };
  planOnce?: boolean; // PLAN_ONCE: force one planner decision, never send a tx
  deadlineMs?: number; // wall-clock budget: the LLM and the tx receipt wait are cut to fit
  uniswap?: () => Promise<number>; // cross-check price source (default: the real pool read); tests inject one
  oneShot?: boolean; // stateless tick (runOnce): fresh state every call, see runOnce
};

export type TickResult = {
  hf: number;
  priceUsd: number;
  uniswapPrice?: number;
  oracleDivergence: boolean;
  triggers: string[];
  paused: boolean;
  decision?: {
    kind: "emergency" | "planner";
    source: string; // emergency_floor | rules | groq:<model> | gemini:<model>
    action: Proposal["action"];
    amount: string;
    reasoning: string;
    verdict: string; // "approved..." | "rejected: ..."
    reasoningHash: string;
  };
  tx?: { hash?: string; status: "success" | "reverted" | "unknown" | "send_failed" | "simulation_reverted"; hfAfter?: number; hfSource?: "onchain" | "simulated" };
  reason: string; // one line: what the agent did and why
};

/** Reserve kept after the LLM for the fresh read, the tx and its receipt (one-shot budget). */
const TX_RESERVE_MS = 20_000;

function market(history: TickState["history"], nowMs: number, price: number) {
  const since = (ms: number) => history.find((h) => h.t >= nowMs - ms) ?? history[0];
  const pct = (a: number, b: number) => (a / b - 1) * 100;
  const hour = history.filter((h) => h.t >= nowMs - 3_600_000);
  const rets = hour.slice(1).map((h, i) => pct(h.price, hour[i].price));
  const last = rets.at(-1) ?? 0;
  const prev = rets.slice(0, -1);
  const mean = prev.reduce((a, b) => a + b, 0) / (prev.length || 1);
  const vol = Math.sqrt(prev.reduce((a, b) => a + (b - mean) ** 2, 0) / (prev.length || 1));
  return {
    change1hPct: round(pct(price, since(3_600_000).price), 2),
    change24hPct: round(pct(price, since(86_400_000).price), 2),
    volatilityPct: round(vol, 3), // stdev of tick returns over the last hour
    lastTickChangePct: round(last, 2),
    recentPrices: history.slice(-8).map((h) => round(h.price, 2)),
    spike: prev.length >= 3 && Math.abs(last) > 0.5 && Math.abs(last) > 2 * vol, // > 2 sigma move
  };
}

type Snap = { s: State; div: boolean; uniOk: boolean; uni?: number; triggers: string[]; context: object };
type Meta = { source: string; attempts?: string[]; raw?: string; error?: string };
type Out = Pick<TickResult, "decision" | "tx" | "reason">;

function emergencyProposal(s: State, div: boolean, uniOk: boolean): Proposal | null {
  // Deterministic, no LLM: one capped repay / supply (deleverage only with a fresh, agreeing Uniswap read) toward HF 1.3.
  const r = rescue(s, config.emergencyTargetHf, uniOk && !div);
  if (!r) return null;
  return {
    action: r.action,
    asset: r.action === "repay" ? s.debtAsset : s.collAsset,
    amount: String(r.amount),
    targetHealthFactor: config.emergencyTargetHf,
    confidence: 1,
    reasoning: `emergency floor: HF ${s.hf.toFixed(3)} < ${config.emergencyHf}; ${r.action} ${r.amount} -> simulated HF ${r.hfAfter.toFixed(3)}`,
    signals: div ? ["emergency_floor", "oracle_divergence"] : ["emergency_floor"],
  };
}

async function decide(d: TickDeps, st: TickState, kind: "emergency" | "planner", snap: Snap): Promise<Out> {
  const { chain, log } = d;
  let { s, div } = snap;
  log("trigger", { hf: round(s.hf), detail: `${kind}: ${snap.triggers.join(", ")}; profile ${s.triggerHf}/${s.targetHf}` });

  let proposal: Proposal;
  let meta: Meta;
  let superseded = false;
  let stale = false; // fresh state read after planning failed: never act on the old snapshot
  if (kind === "emergency") {
    proposal = emergencyProposal(s, div, snap.uniOk) ?? hold(`emergency floor: HF ${s.hf.toFixed(3)} but no capped action improves HF`, ["emergency_floor"]);
    meta = { source: "emergency_floor" };
    if (proposal.action === "hold") st.lastEmergencyHoldMs = Date.now();
  } else {
    // Under a budget, the LLM must leave TX_RESERVE_MS for the tx; past it the planner falls back to rules.
    const budget = d.deadlineMs === undefined ? undefined : AbortSignal.timeout(Math.max(0, d.deadlineMs - TX_RESERVE_MS - Date.now()));
    const r = await plan(s, snap.context, st.news, div, snap.uniOk, fetch, budget);
    proposal = r.proposal;
    meta = { source: r.source, attempts: r.attempts, raw: r.raw, error: r.error };
    // The planner can take up to 2 x 20s: check against fresh state, and let the floor take over if HF fell below it.
    const fresh = await chain.readState().catch((e: unknown) => (safeErr(e), undefined));
    if (fresh) {
      s = fresh;
      if (snap.uni && st.base) div = divergence(s.priceColl, st.base.oracle, snap.uni, st.base.uni).flagged;
      superseded = s.hf < config.emergencyHf;
    } else stale = true;
    st.lastPlan = { ms: Date.now(), hf: s.hf, triggers: new Set(snap.triggers), txAttempted: false }; // set true below if a tx is tried
  }

  const nowMs = Date.now();
  const verdict = stale
    ? { ok: false as const, reason: "fresh state unavailable after planning" }
    : superseded
    ? { ok: false as const, reason: `superseded: fresh HF ${s.hf.toFixed(3)} < ${config.emergencyHf}, emergency floor takes over` }
    : check(proposal, s, {
        divergence: div,
        uniswapOk: snap.uniOk,
        nowMs,
        lastActionMs: st.lastActionMs,
        emergency: kind === "emergency",
      });
  const reasoningHash = storeReasoning({ ts: new Date(nowMs).toISOString(), kind, triggers: snap.triggers, context: snap.context, ...meta, proposal, verdict });
  log("proposal", {
    hf: round(snap.s.hf),
    action: proposal.action,
    amount: proposal.amount,
    asset: proposal.asset || undefined,
    confidence: proposal.confidence,
    signals: proposal.signals,
    reasoningHash,
    reasoning: proposal.reasoning,
    detail: meta.error ? `${meta.source} invalid_output` : meta.source,
  });
  const verdictText = verdict.ok ? `approved${verdict.hfAfter ? `, simulated HF ${verdict.hfAfter.toFixed(3)}` : ""}` : `rejected: ${verdict.reason}`;
  log("verdict", { hf: round(s.hf), action: proposal.action, reasoningHash, detail: verdictText });
  const decision = { kind, source: meta.source, action: proposal.action, amount: proposal.amount, reasoning: proposal.reasoning, verdict: verdictText, reasoningHash };
  if (superseded && !d.planOnce) return decide(d, st, "emergency", { ...snap, s, div, triggers: [`hf<${config.emergencyHf}`, ...snap.triggers] });
  if (!verdict.ok) return { decision, reason: `${kind} proposed ${proposal.action}, ${verdictText}` };
  if (proposal.action === "hold" || d.planOnce) return { decision, reason: `${kind}: ${proposal.action}${d.planOnce ? " (PLAN_ONCE, no tx)" : ""}: ${proposal.reasoning}` };

  st.lastActionMs = nowMs;
  st.lastPlan = { ...st.lastPlan, txAttempted: true }; // any tx (planner or emergency floor) lets the planner re-check next interval
  const fields = { action: proposal.action, amount: proposal.amount, asset: proposal.asset, reasoningHash };
  const what = `${proposal.action} ${proposal.amount}`;
  let sent: Awaited<ReturnType<Chain["execute"]>>;
  try {
    // Hedera receipts take seconds; under a budget wait at most what is left (an unconfirmed tx is reported "unknown").
    const receiptMs = d.deadlineMs === undefined ? undefined : Math.max(5_000, d.deadlineMs - Date.now() - 5_000);
    sent = await chain.execute(proposal.action, proposal.amount, receiptMs);
  } catch (e) {
    const detail = `simulation reverted, nothing sent: ${safeErr(e)}`;
    log("blocked", { ...fields, detail }); // the wallet / pool refused it
    return { decision, tx: { status: "simulation_reverted" }, reason: `${what} blocked: ${detail}` };
  }
  if (sent.status === "send_failed") {
    const detail = `send status unknown: ${safeErr(sent.error)}`;
    log("alert", { ...fields, detail });
    return { decision, tx: { status: "send_failed" }, reason: `${what}: ${detail}` };
  }
  if (sent.status === "success") {
    // Wait (bounded) until the read shows the tx, else report the Safety Checker's simulated HF, labelled.
    const untilMs = Math.min(Date.now() + 5_000, d.deadlineMs === undefined ? Infinity : d.deadlineMs - 2_000);
    const after = await hfAfterTx(() => chain.readState().then((a) => a.hf), s.hf, verdict.ok ? verdict.hfAfter : undefined, untilMs);
    const hf = after.hf === undefined ? undefined : round(after.hf, 3);
    const simulated = after.source === "simulated";
    const label = simulated ? " (simulated: onchain read still showed the pre-tx HF)" : "";
    log("action", { ...fields, hf, tx: sent.hash, detail: simulated ? "hf simulated: onchain read still showed the pre-tx HF" : undefined });
    d.ens?.update({ status: "active", lastAction: lastActionText(proposal.action, proposal.amount, sent.hash) });
    return { decision, tx: { hash: sent.hash, status: sent.status, hfAfter: hf, hfSource: after.source }, reason: `${what} sent, HF now ${hf?.toFixed(3) ?? "n/a"}${label}` };
  }
  const hf = await chain.readState().then((a) => round(a.hf, 3), () => undefined);
  const tx = { hash: sent.hash, status: sent.status, hfAfter: hf };
  if (sent.status === "reverted") {
    log("blocked", { ...fields, hf, tx: sent.hash, detail: "reverted onchain" });
    return { decision, tx, reason: `${what} reverted onchain` };
  }
  log("alert", { ...fields, hf, tx: sent.hash, detail: "tx sent, receipt not confirmed in time" });
  return { decision, tx, reason: `${what} sent, receipt not confirmed in time` };
}

/**
 * HF after a landed tx. RPC state can lag a receipt (Hashio), so re-read until HF differs from the pre-tx value (a
 * landed repay / supply / deleverage always changes it), at most until `untilMs`; then fall back to the simulated
 * HF, marked as such.
 */
export async function hfAfterTx(read: () => Promise<number>, preHf: number, simulated: number | undefined, untilMs: number, waitMs = 1_000): Promise<{ hf?: number; source: "onchain" | "simulated" }> {
  for (let i = 0; i < 5; i++) {
    const hf = await read().catch(() => undefined);
    if (hf !== undefined && Math.abs(hf - preHf) > 1e-9) return { hf, source: "onchain" };
    if (Date.now() + waitMs > untilMs) break;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return { hf: simulated, source: "simulated" };
}

/** One watcher tick. Mutates `st` (the loop keeps it across ticks). Throws on a failed chain read. */
export async function tick(d: TickDeps, st: TickState): Promise<TickResult> {
  const { chain, log } = d;
  const nowMs = Date.now();
  // Episode alerts (uniswap down, divergence, profile, target unreachable) fire once per episode in the loop. A
  // one-shot tick starts fresh every call, so they would fire on every call: keep them local (stdout + file) there.
  const alert = (fields: Parameters<Logger>[1]) => log("alert", fields, { localOnly: d.oneShot });
  // UNISWAP INTEGRATION: oracle cross-check, read in parallel with the chain (short timeout). A failed read marks
  // Uniswap unavailable (deleverage then fails closed) and never stops the loop.
  const [s, uniRead] = await Promise.all([chain.readState(), (d.uniswap ?? uniswapPrice)().then((v) => v, (e: unknown) => e)]);
  const uni = typeof uniRead === "number" ? uniRead : undefined;
  if (uni === undefined && !st.uniswapDown) alert({ detail: `uniswap_unavailable: ${safeErr(uniRead)}` });
  if (uni !== undefined && st.uniswapDown) console.log("[uniswap] available again");
  st.uniswapDown = uni === undefined;

  const history = st.history;
  history.push({ t: nowMs, price: s.priceColl, hf: s.hf });
  while (history.length && history[0].t < nowMs - 86_400_000) history.shift();

  if (uni !== undefined && !st.base) st.base = { oracle: st.baseOracle ?? s.priceColl, uni, t: nowMs };
  const base = st.base;
  const cross = uni !== undefined && base ? divergence(s.priceColl, base.oracle, uni, base.uni) : undefined;
  const div = cross?.flagged ?? false;
  if (div && !st.divergenceFlagged) {
    alert({ hf: round(s.hf), detail: `oracle_divergence: oracle ${cross!.oracleMovePct.toFixed(1)}% vs uniswap ${cross!.uniMovePct.toFixed(1)}% since baseline (gap ${cross!.gapPct.toFixed(1)}%)` });
  }
  st.divergenceFlagged = div;
  // Real ETH drifts; refresh the baseline while the sources agree, so drift never becomes a permanent divergence.
  // ponytail: an oracle that lags the market by < 3% per rebase window is not caught. Upgrade: compare short windows.
  if (uni !== undefined && base && !div && nowMs - base.t >= config.uniswap.rebaseMinutes * 60_000) st.base = { oracle: s.priceColl, uni, t: nowMs };

  const m = market(history, nowMs, s.priceColl);
  const recentHfs = history.filter((h) => h.t >= nowMs - 900_000 && Number.isFinite(h.hf)).map((h) => h.hf); // no-debt HF is Infinity
  const hfHigh15m = recentHfs.length ? Math.max(...recentHfs) : s.hf;
  const triggers: string[] = [];
  if (s.hf < s.triggerHf) triggers.push(`hf<${s.triggerHf}`);
  if (s.hf < hfHigh15m * (1 - config.hfDropTriggerPct / 100)) triggers.push("hf_drop>10%/15m");
  if (m.spike) triggers.push("price>2sigma");
  if (div) triggers.push("oracle_divergence");
  if (d.planOnce) triggers.push("manual");
  console.log(`tick hf=${round(s.hf, 3)} price=${round(s.priceColl, 2)} uni=${uni ? round(uni, 2) : "n/a"} gap=${cross ? round(cross.gapPct, 2) + "%" : "n/a"} triggers=[${triggers.join(",")}]`);
  const result = (o: Out): TickResult => ({ hf: round(s.hf, 3), priceUsd: s.priceColl, uniswapPrice: uni, oracleDivergence: div, triggers, paused: s.paused, ...o });

  // Owner's risk profile: one alert when it can't be used (no getters / invalid values) or the owner changes it.
  const profile = s.profileIssue ? `issue: ${s.profileIssue}` : `${s.triggerHf}/${s.targetHf}`;
  if (profile !== st.profileSeen) {
    if (s.profileIssue) alert({ detail: `risk_profile_unavailable: ${s.profileIssue}; using ${s.triggerHf}/${s.targetHf}` });
    else if (st.profileSeen) alert({ detail: `risk_profile_changed: ${st.profileSeen} -> ${profile} (trigger/target HF)` });
    if (st.profileSeen) st.unreachableAlerted = false; // new target: re-evaluate reachability
    st.profileSeen = profile;
  }
  // The owner's target may be out of reach of today's caps and idle funds: say so once per crash episode.
  const best = targetUnreachable(s);
  if (best !== null && !st.unreachableAlerted) {
    alert({ hf: round(s.hf), detail: `target_unreachable: target ${s.targetHf.toFixed(2)}, best ${best.toFixed(2)} with full remaining caps / idle funds` });
    st.unreachableAlerted = true;
  }
  if (s.hf >= s.triggerHf) st.unreachableAlerted = false;

  d.ens?.update({ status: s.paused ? "paused" : "active" }); // writes only on a change
  if (s.paused) {
    console.log("wallet paused: agent idle");
    return result({ reason: "wallet paused: agent idle" });
  }
  const uniOk = uni !== undefined;
  const context = {
    position: { healthFactor: round(s.hf), collateralUsd: round(s.collateralUsd, 2), debtUsd: round(s.debtUsd, 2), liquidationThreshold: s.liqThreshold },
    assets: { collateral: { symbol: "mWETH", address: s.collAsset, priceUsd: s.priceColl }, debt: { symbol: "mUSDC", address: s.debtAsset, priceUsd: s.priceDebt } },
    wallet: { idleCollateral: s.idleColl, idleDebt: s.idleDebt },
    limits: {
      repay: { maxAmount: round(maxAmount(s, "repay", config.plannerCapShare), 6) },
      supply_collateral: { maxAmount: round(maxAmount(s, "supply_collateral", config.plannerCapShare), 6) },
      swap_to_stable: { maxAmount: round(maxAmount(s, "swap_to_stable", config.plannerCapShare), 6), allowed: uniOk && !div },
      maxHealthFactorAfter: round(s.targetHf + config.targetMarginHf, 2),
      secondsUntilNextAction: Math.max(0, Math.ceil((st.lastActionMs + config.cooldownSeconds * 1000 - nowMs) / 1000)),
    },
    // One-shot ticks have a single price point: say so instead of showing 0% moves.
    market: d.oneShot ? "unavailable: one-shot tick, no price history (see oracleCheck for the move since the baseline)" : { ...m, spike: undefined },
    oracleCheck: cross
      ? { uniswapPrice: round(uni!, 2), oracleMovePct: round(cross.oracleMovePct, 2), uniswapMovePct: round(cross.uniMovePct, 2), gapPct: round(cross.gapPct, 2), oracle_divergence: div }
      : "unavailable",
    riskProfile: { triggerHf: s.triggerHf, targetHf: s.targetHf, source: s.profileOnchain ? "owner (onchain)" : `fallback (${s.profileIssue}): last good onchain values, else default`, bestReachableHf: best === null ? undefined : round(best, 3) },
    triggers,
  };
  const snap: Snap = { s, div, uniOk, uni, triggers, context };

  const cooled = nowMs - st.lastActionMs >= config.cooldownSeconds * 1000;
  if (s.hf < config.emergencyHf && cooled && nowMs - st.lastEmergencyHoldMs >= config.plannerIntervalSeconds * 1000) {
    return result(await decide(d, st, "emergency", { ...snap, triggers: [`hf<${config.emergencyHf}`, ...triggers] }));
  }
  if (config.planner !== "off" && plannerDue(nowMs, s.hf, triggers, st.lastPlan, st.lastActionMs)) {
    return result(await decide(d, st, "planner", snap));
  }
  const wait = Math.max(0, Math.ceil((st.lastActionMs + config.cooldownSeconds * 1000 - nowMs) / 1000));
  if (!triggers.length) return result({ reason: `no trigger: HF ${round(s.hf, 3)} >= owner trigger ${s.triggerHf}` });
  if (wait > 0) return result({ reason: `cooldown: last wallet action < ${config.cooldownSeconds}s ago, next in ${wait}s` });
  return result({ reason: config.planner === "off" ? "planner off, HF above the emergency floor" : "planner not due (already decided on these triggers)" });
}

/** Oracle price the demo's seed / reset sets (mWETH $3000), the one-shot cross-check baseline. */
export const SEED_ORACLE_USD = 3000;

export type OneShotResult = TickResult & { chainId: number; wallet: string; agentLog: "hcs" | "file"; hcsSeqs: { type: string; seq: number }[]; hcsPending: number; ms: number };

/**
 * Stateless one-shot tick (serverless): connect, derive the cross-tick state from chain data, run one tick, flush
 * the HCS log, return what happened. Pass `minBlock` = the receipt block of the caller's price tx so the tick never
 * reads state from before it (Hashio's "latest" can lag). Env as the loop (see config.ts); `deployment` replaces the
 * contracts/deployments/<chainId>.json file read (pass the statically imported JSON when bundling).
 * State: cooldown from the wallet's ActionExecuted events (chain.lastActionMs); planner memo, history and alert
 * flags start fresh (so a tick below triggerHf runs the planner, below 1.1 the emergency floor); cross-check
 * baseline = seed oracle price vs the current Uniswap read. Full reasoning files go to DATA_DIR/reasoning (set
 * DATA_DIR=/tmp/... on a read-only fs; lost after the request, the reasoningHash on HCS stays).
 */
export async function runOnce(opts: { deployment?: Deployment; budgetMs?: number; oracleBaselineUsd?: number; minBlock?: bigint | number } = {}): Promise<OneShotResult> {
  const startMs = Date.now();
  const deadlineMs = startMs + (opts.budgetMs ?? 45_000);
  const chain = await connect({ deployment: opts.deployment });
  // The caller's own tx (e.g. the price change) landed in this block: read no older state than that.
  if (opts.minBlock !== undefined) chain.noteBlock(BigInt(opts.minBlock));
  const sink = config.hcsSink ?? (chain.chainId === 31337 ? "file" : "hcs");
  const log = makeLogger({ agent: sink === "hcs" ? config.hederaAccountId! : chain.agentAddress, sink, topicId: config.hcsTopicId, accountId: config.hederaAccountId, key: config.hederaKey, oneShot: true });
  try {
    // ponytail: baseline = the seed's $3000 oracle vs Uniswap now, so the oracle's whole move since the last reset
    // counts as divergence and real ETH's move since then is ignored. Fine while a demo lasts minutes and always
    // starts from seed; wrong if the oracle is set to a new level outside seed. Upgrade: persist the baseline at seed.
    const st = freshState({ lastActionMs: await chain.lastActionMs(), baseOracle: opts.oracleBaselineUsd ?? SEED_ORACLE_USD });
    const r = await tick({ chain, log, deadlineMs, oneShot: true }, st);
    const left = Math.max(1_000, deadlineMs + 10_000 - Date.now()); // HCS receipts may use the 10s past the tick budget
    const { seqs, pending } = await log.flush(left);
    return { ...r, chainId: chain.chainId, wallet: chain.dep.wallet, agentLog: sink, hcsSeqs: seqs, hcsPending: pending, ms: Date.now() - startMs };
  } catch (e) {
    await log.flush(5_000);
    throw e;
  }
}
