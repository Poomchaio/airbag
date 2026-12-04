// Market Watcher (F2): deterministic loop. Every tick: read the position, oracle and Uniswap prices, compute
// trend / volatility, and on a trigger wake the Rescue Planner; its proposal goes through the Safety Checker
// before the agent key calls the Guardrail Wallet. Emergency floor (HF < 1.1) acts without the LLM.
// Every decision (incl. hold) is logged to HCS (F4) with a reasoningHash of the stored full reasoning.
//
//   pnpm --filter agent dev                 # run the loop
//   PLAN_ONCE=1 pnpm --filter agent dev     # one forced planner decision, logged, no tx sent, then exit
import { readFileSync } from "node:fs";
import { connect } from "./chain.ts";
import { config, DATA_DIR } from "./config.ts";
import { lastActionText, makeEnsUpdater } from "./ens.ts";
import { makeLogger, safeErr, storeReasoning } from "./hcs.ts";
import { plan, hold, type Proposal } from "./planner.ts";
import { check, knownAddresses, maxAmount, newsAlertBudget, NO_PLAN, plannerDue, rescue, screenNews, targetUnreachable, type PlanMemo, type State } from "./safety.ts";
import { divergence, uniswapPrice } from "./uniswap.ts";

const PLAN_ONCE = process.env.PLAN_ONCE === "1";
const round = (x: number, d = 4) => (Number.isFinite(x) ? Number(x.toFixed(d)) : x);
const chain = await connect();
const sink = config.hcsSink ?? (chain.chainId === 31337 ? "file" : "hcs");
const log = makeLogger({ agent: sink === "hcs" ? config.hederaAccountId! : chain.agentAddress, sink, topicId: config.hcsTopicId, accountId: config.hederaAccountId, key: config.hederaKey });
const known = knownAddresses(chain.dep, [chain.agentAddress]);
// F7: live ENS profile. Best effort on its own queue: never awaited by a tick or a rescue; one alert per failure streak.
const ens = config.ensName && config.evmKey && chain.chainId !== 31337 && !PLAN_ONCE
  ? makeEnsUpdater({ name: config.ensName, rpcUrl: config.ensRpcUrl, key: config.evmKey, onError: (e) => log("alert", { detail: `ens_update_failed: ${safeErr(e)}` }), onOk: (r, tx) => console.log(`[ens] ${Object.keys(r).join(", ")} -> ${tx}`) })
  : undefined;
console.log(`airbag agent: chain ${chain.chainId}, wallet ${chain.dep.wallet}, signer ${chain.agentAddress}, planner ${config.planner}, log sink ${sink}${sink === "hcs" ? ` topic ${config.hcsTopicId}` : ""}`);

const history: { t: number; price: number; hf: number }[] = [];
let base: { oracle: number; uni: number; t: number } | undefined; // cross-check baseline
let lastActionMs = lastLoggedActionMs(); // the cooldown survives a restart
let lastEmergencyHoldMs = 0;
let lastPlan: PlanMemo = NO_PLAN;
let divergenceFlagged = false;
let uniswapDown = false;
let profileSeen: string | undefined; // "trigger/target" or "issue: ...", to alert once on fallback or owner change
let unreachableAlerted = false; // once per crash episode (HF below the owner's trigger)

/** Last tx attempt in the local log: action, blocked, or a send with unknown status. */
function lastLoggedActionMs(): number {
  try {
    const attempt = (m: { type?: string; detail?: string; tx?: string }) =>
      m.type === "action" || m.type === "blocked" || (m.type === "alert" && (!!m.tx || !!m.detail?.startsWith("send status unknown")));
    const lines = readFileSync(`${DATA_DIR}/hcs-local.jsonl`, "utf8").trim().split("\n").reverse();
    for (const line of lines) {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue; // one bad line must not lose the cooldown
      }
      if (!attempt(m)) continue;
      const ms = Date.parse(m.ts);
      return Number.isFinite(ms) && ms <= Date.now() ? ms : 0;
    }
    return 0;
  } catch {
    return 0;
  }
}

function market(nowMs: number, price: number) {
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

let news: string[] = []; // screened news for the planner (last 5)
const newsDropped = new Set<string>(); // line hashes already logged (bounded below)
// HCS alerts per hour and kind; the rest stay local, so a flood of bad lines cannot run up topic fees. Separate
// budgets: unlisted-source spam must not crowd out the injection alert the Watchdog acts on.
const newsBudget = newsAlertBudget({ news_injection: 20, news_source_blocked: 5 });
/**
 * Reads NEWS_FILE (`source<TAB>text` per line) every tick and screens it in code before any LLM sees it: lines
 * from sources outside NEWS_SOURCES_ALLOWED are dropped, lines with an injection sign are quarantined. Each dropped
 * line is logged once as an alert (`news_source_blocked` / `news_injection`, with its sha256); the Watchdog acts
 * on `news_injection` per its INJECTION_POLICY.
 */
function screenNewsFile() {
  if (!process.env.NEWS_FILE) return;
  let lines: string[];
  try {
    lines = readFileSync(process.env.NEWS_FILE, "utf8").split("\n").map((l) => l.trim()).filter(Boolean).slice(-20);
  } catch {
    lines = [];
  }
  const r = screenNews(lines, config.newsSourcesAllowed, known);
  const kept = newsBudget.summary(Date.now());
  if (kept) log("alert", { detail: kept });
  for (const d of r.dropped) {
    if (newsDropped.has(d.hash)) continue;
    newsDropped.add(d.hash);
    if (newsDropped.size > 1000) newsDropped.delete(newsDropped.values().next().value!); // oldest first
    log("alert", { detail: d.detail }, { localOnly: !newsBudget.take(d.kind, Date.now()) });
  }
  news = r.accepted.slice(-5);
}

type Snap = { s: State; div: boolean; uniOk: boolean; uni?: number; triggers: string[]; context: object };
type Meta = { source: string; attempts?: string[]; raw?: string; error?: string };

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

async function decide(kind: "emergency" | "planner", snap: Snap): Promise<void> {
  let { s, div } = snap;
  log("trigger", { hf: round(s.hf), detail: `${kind}: ${snap.triggers.join(", ")}; profile ${s.triggerHf}/${s.targetHf}` });

  let proposal: Proposal;
  let meta: Meta;
  let superseded = false;
  let stale = false; // fresh state read after planning failed: never act on the old snapshot
  if (kind === "emergency") {
    proposal = emergencyProposal(s, div, snap.uniOk) ?? hold(`emergency floor: HF ${s.hf.toFixed(3)} but no capped action improves HF`, ["emergency_floor"]);
    meta = { source: "emergency_floor" };
    if (proposal.action === "hold") lastEmergencyHoldMs = Date.now();
  } else {
    const r = await plan(s, snap.context, news, div, snap.uniOk);
    proposal = r.proposal;
    meta = { source: r.source, attempts: r.attempts, raw: r.raw, error: r.error };
    // The planner can take up to 2 x 20s: check against fresh state, and let the floor take over if HF fell below it.
    const fresh = await chain.readState().catch((e: unknown) => (safeErr(e), undefined));
    if (fresh) {
      s = fresh;
      if (snap.uni && base) div = divergence(s.priceColl, base.oracle, snap.uni, base.uni).flagged;
      superseded = s.hf < config.emergencyHf;
    } else stale = true;
    lastPlan = { ms: Date.now(), hf: s.hf, triggers: new Set(snap.triggers), txAttempted: false }; // set true below if a tx is tried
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
        lastActionMs,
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
  log("verdict", {
    hf: round(s.hf),
    action: proposal.action,
    reasoningHash,
    detail: verdict.ok ? `approved${verdict.hfAfter ? `, simulated HF ${verdict.hfAfter.toFixed(3)}` : ""}` : `rejected: ${verdict.reason}`,
  });
  if (superseded && !PLAN_ONCE) return decide("emergency", { ...snap, s, div, triggers: [`hf<${config.emergencyHf}`, ...snap.triggers] });
  if (!verdict.ok || proposal.action === "hold" || PLAN_ONCE) return;

  lastActionMs = nowMs;
  lastPlan = { ...lastPlan, txAttempted: true }; // any tx (planner or emergency floor) lets the planner re-check next interval
  const fields = { action: proposal.action, amount: proposal.amount, asset: proposal.asset, reasoningHash };
  let sent: Awaited<ReturnType<typeof chain.execute>>;
  try {
    sent = await chain.execute(proposal.action, proposal.amount);
  } catch (e) {
    return log("blocked", { ...fields, detail: `simulation reverted, nothing sent: ${safeErr(e)}` }); // the wallet / pool refused it
  }
  if (sent.status === "send_failed") return log("alert", { ...fields, detail: `send status unknown: ${safeErr(sent.error)}` });
  const hf = await chain.readState().then((a) => round(a.hf), () => undefined);
  if (sent.status === "success") {
    log("action", { ...fields, hf, tx: sent.hash });
    ens?.update({ status: "active", lastAction: lastActionText(proposal.action, proposal.amount, sent.hash) });
  }
  else if (sent.status === "reverted") log("blocked", { ...fields, hf, tx: sent.hash, detail: "reverted onchain" });
  else log("alert", { ...fields, hf, tx: sent.hash, detail: "tx sent, receipt not confirmed within 60s" });
}

async function tick() {
  const nowMs = Date.now();
  // UNISWAP INTEGRATION: oracle cross-check, read in parallel with the chain (short timeout). A failed read marks
  // Uniswap unavailable (deleverage then fails closed) and never stops the loop.
  const [s, uniRead] = await Promise.all([chain.readState(), uniswapPrice().then((v) => v, (e: unknown) => e)]);
  const uni = typeof uniRead === "number" ? uniRead : undefined;
  if (uni === undefined && !uniswapDown) log("alert", { detail: `uniswap_unavailable: ${safeErr(uniRead)}` });
  if (uni !== undefined && uniswapDown) console.log("[uniswap] available again");
  uniswapDown = uni === undefined;
  screenNewsFile();

  history.push({ t: nowMs, price: s.priceColl, hf: s.hf });
  while (history.length && history[0].t < nowMs - 86_400_000) history.shift();

  if (uni !== undefined && !base) base = { oracle: s.priceColl, uni, t: nowMs };
  const cross = uni !== undefined && base ? divergence(s.priceColl, base.oracle, uni, base.uni) : undefined;
  const div = cross?.flagged ?? false;
  if (div && !divergenceFlagged) {
    log("alert", { hf: round(s.hf), detail: `oracle_divergence: oracle ${cross!.oracleMovePct.toFixed(1)}% vs uniswap ${cross!.uniMovePct.toFixed(1)}% since baseline (gap ${cross!.gapPct.toFixed(1)}%)` });
  }
  divergenceFlagged = div;
  // Real ETH drifts; refresh the baseline while the sources agree, so drift never becomes a permanent divergence.
  // ponytail: an oracle that lags the market by < 3% per rebase window is not caught. Upgrade: compare short windows.
  if (uni !== undefined && base && !div && nowMs - base.t >= config.uniswap.rebaseMinutes * 60_000) base = { oracle: s.priceColl, uni, t: nowMs };

  const m = market(nowMs, s.priceColl);
  const recentHfs = history.filter((h) => h.t >= nowMs - 900_000 && Number.isFinite(h.hf)).map((h) => h.hf); // no-debt HF is Infinity
  const hfHigh15m = recentHfs.length ? Math.max(...recentHfs) : s.hf;
  const triggers: string[] = [];
  if (s.hf < s.triggerHf) triggers.push(`hf<${s.triggerHf}`);
  if (s.hf < hfHigh15m * (1 - config.hfDropTriggerPct / 100)) triggers.push("hf_drop>10%/15m");
  if (m.spike) triggers.push("price>2sigma");
  if (div) triggers.push("oracle_divergence");
  if (PLAN_ONCE) triggers.push("manual");
  console.log(`tick hf=${round(s.hf, 3)} price=${round(s.priceColl, 2)} uni=${uni ? round(uni, 2) : "n/a"} gap=${cross ? round(cross.gapPct, 2) + "%" : "n/a"} triggers=[${triggers.join(",")}]`);

  // Owner's risk profile: one alert when it can't be used (no getters / invalid values) or the owner changes it.
  const profile = s.profileIssue ? `issue: ${s.profileIssue}` : `${s.triggerHf}/${s.targetHf}`;
  if (profile !== profileSeen) {
    if (s.profileIssue) log("alert", { detail: `risk_profile_unavailable: ${s.profileIssue}; using ${s.triggerHf}/${s.targetHf}` });
    else if (profileSeen) log("alert", { detail: `risk_profile_changed: ${profileSeen} -> ${profile} (trigger/target HF)` });
    if (profileSeen) unreachableAlerted = false; // new target: re-evaluate reachability
    profileSeen = profile;
  }
  // The owner's target may be out of reach of today's caps and idle funds: say so once per crash episode.
  const best = targetUnreachable(s);
  if (best !== null && !unreachableAlerted) {
    log("alert", { hf: round(s.hf), detail: `target_unreachable: target ${s.targetHf.toFixed(2)}, best ${best.toFixed(2)} with full remaining caps / idle funds` });
    unreachableAlerted = true;
  }
  if (s.hf >= s.triggerHf) unreachableAlerted = false;

  ens?.update({ status: s.paused ? "paused" : "active" }); // writes only on a change
  if (s.paused) return console.log("wallet paused: agent idle");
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
      secondsUntilNextAction: Math.max(0, Math.ceil((lastActionMs + config.cooldownSeconds * 1000 - nowMs) / 1000)),
    },
    market: { ...m, spike: undefined },
    oracleCheck: cross
      ? { uniswapPrice: round(uni!, 2), oracleMovePct: round(cross.oracleMovePct, 2), uniswapMovePct: round(cross.uniMovePct, 2), gapPct: round(cross.gapPct, 2), oracle_divergence: div }
      : "unavailable",
    riskProfile: { triggerHf: s.triggerHf, targetHf: s.targetHf, source: s.profileOnchain ? "owner (onchain)" : `fallback (${s.profileIssue}): last good onchain values, else default`, bestReachableHf: best === null ? undefined : round(best, 3) },
    triggers,
  };
  const snap: Snap = { s, div, uniOk, uni, triggers, context };

  const cooled = nowMs - lastActionMs >= config.cooldownSeconds * 1000;
  if (s.hf < config.emergencyHf && cooled && nowMs - lastEmergencyHoldMs >= config.plannerIntervalSeconds * 1000) {
    return decide("emergency", { ...snap, triggers: [`hf<${config.emergencyHf}`, ...triggers] });
  }
  if (config.planner !== "off" && plannerDue(nowMs, s.hf, triggers, lastPlan, lastActionMs)) {
    return decide("planner", snap);
  }
}

let stopping = false;
const stop = () => {
  if (stopping) process.exit(130); // second Ctrl-C: exit now
  stopping = true;
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
while (!stopping) {
  try {
    await tick();
  } catch (e) {
    console.error("[tick] error:", e); // RPC hiccup: keep watching
  }
  if (PLAN_ONCE) break;
  for (let i = 0; i < config.tickSeconds * 10 && !stopping; i++) await new Promise((r) => setTimeout(r, 100));
}
const [, ensDone = true] = await Promise.all([log.flush(), ens?.flush(10_000)]); // HCS never waits on Sepolia; ENS gets 10s
console.log(ensDone ? "agent stopped" : "agent stopped (ENS update still pending, dropped)");
if (!ensDone) process.exit(0); // a pending Sepolia receipt poll must not hang shutdown
