// Market Watcher (F2): deterministic loop. Every tick: read the position, oracle and Uniswap prices, compute
// trend / volatility, and on a trigger wake the Rescue Planner; its proposal goes through the Safety Checker
// before the agent key calls the Guardrail Wallet. Emergency floor (HF < 1.1) acts without the LLM.
// Every decision (incl. hold) is logged to HCS (F4) with a reasoningHash of the stored full reasoning.
//
//   pnpm --filter agent dev                 # run the loop
//   PLAN_ONCE=1 pnpm --filter agent dev     # one forced planner decision, logged, no tx sent, then exit
import { readFileSync } from "node:fs";
import { connect } from "./chain.ts";
import { config } from "./config.ts";
import { makeLogger, storeReasoning } from "./hcs.ts";
import { plan, hold, type Proposal } from "./planner.ts";
import { check, maxAmount, rescue, type State } from "./safety.ts";
import { divergence, uniswapPrice } from "./uniswap.ts";

const PLAN_ONCE = process.env.PLAN_ONCE === "1";
const round = (x: number, d = 4) => (Number.isFinite(x) ? Number(x.toFixed(d)) : x);

const chain = await connect();
const sink = config.hcsSink ?? (chain.chainId === 31337 ? "file" : "hcs");
const log = makeLogger({ agent: sink === "hcs" ? config.hederaAccountId! : chain.agentAddress, sink, topicId: config.hcsTopicId, accountId: config.hederaAccountId, key: config.hederaKey });
console.log(`airbag agent: chain ${chain.chainId}, wallet ${chain.dep.wallet}, signer ${chain.agentAddress}, planner ${config.planner}, log sink ${sink}${sink === "hcs" ? ` topic ${config.hcsTopicId}` : ""}`);

const history: { t: number; price: number; hf: number }[] = [];
let base: { oracle: number; uni: number } | undefined; // cross-check baseline, captured at start
let lastActionMs = 0;
let lastPlanMs = 0;
let lastEmergencyHoldMs = 0;
let divergenceFlagged = false;
let uniswapDown = false;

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

function readNews(): string[] {
  if (!process.env.NEWS_FILE) return [];
  try {
    return readFileSync(process.env.NEWS_FILE, "utf8").split("\n").map((l) => l.trim()).filter(Boolean).slice(-5);
  } catch {
    return [];
  }
}

async function decide(kind: "emergency" | "planner", triggers: string[], s: State, div: boolean, context: object) {
  const nowMs = Date.now();
  log("trigger", { hf: round(s.hf), detail: `${kind}: ${triggers.join(", ")}` });

  let proposal: Proposal;
  let meta: object;
  if (kind === "emergency") {
    // Deterministic, no LLM: one capped repay / supply (deleverage only without divergence) toward HF 1.3.
    const r = rescue(s, config.emergencyTargetHf, !div);
    proposal = r
      ? {
          action: r.action,
          asset: r.action === "repay" ? s.debtAsset : s.collAsset,
          amount: String(r.amount),
          targetHealthFactor: config.emergencyTargetHf,
          confidence: 1,
          reasoning: `emergency floor: HF ${s.hf.toFixed(3)} < ${config.emergencyHf}; ${r.action} ${r.amount} -> simulated HF ${r.hfAfter.toFixed(3)}`,
          signals: div ? ["emergency_floor", "oracle_divergence"] : ["emergency_floor"],
        }
      : hold(`emergency floor: HF ${s.hf.toFixed(3)} but no capped action improves HF`, ["emergency_floor"]);
    meta = { source: "emergency_floor" };
    if (!r) lastEmergencyHoldMs = nowMs;
  } else {
    lastPlanMs = nowMs;
    const r = await plan(s, context, readNews(), div);
    proposal = r.proposal;
    meta = { source: r.source, attempts: r.attempts, raw: r.raw, error: r.error };
  }

  const verdict = check(proposal, s, { divergence: div, nowMs, lastActionMs });
  const reasoningHash = storeReasoning({ ts: new Date(nowMs).toISOString(), kind, triggers, context, ...meta, proposal, verdict });
  const src = (meta as { source: string }).source;
  log("proposal", {
    hf: round(s.hf),
    action: proposal.action,
    amount: proposal.amount,
    asset: proposal.asset || undefined,
    confidence: proposal.confidence,
    signals: proposal.signals,
    reasoningHash,
    reasoning: proposal.reasoning,
    detail: (meta as { error?: string }).error ? `${src} invalid_output` : src,
  });
  log("verdict", {
    action: proposal.action,
    reasoningHash,
    detail: verdict.ok ? `approved${verdict.hfAfter ? `, simulated HF ${verdict.hfAfter.toFixed(3)}` : ""}` : `rejected: ${verdict.reason}`,
  });
  if (!verdict.ok || proposal.action === "hold" || PLAN_ONCE) return;

  lastActionMs = nowMs;
  let sent: Awaited<ReturnType<typeof chain.execute>>;
  try {
    sent = await chain.execute(proposal.action, proposal.amount);
  } catch (e) {
    // Simulation revert = the Guardrail Wallet (or pool) refused it. Nothing was sent.
    const msg = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
    return log("blocked", { action: proposal.action, amount: proposal.amount, asset: proposal.asset, reasoningHash, detail: msg.slice(0, 300) });
  }
  const hf = await chain.readState().then((a) => round(a.hf), () => undefined);
  const fields = { hf, action: proposal.action, amount: proposal.amount, asset: proposal.asset, reasoningHash, tx: sent.hash };
  if (sent.status === "success") log("action", fields);
  else if (sent.status === "reverted") log("blocked", { ...fields, detail: "reverted onchain" });
  else log("alert", { ...fields, detail: "tx sent, receipt not confirmed within 60s" });
}

async function tick() {
  const nowMs = Date.now();
  const s = await chain.readState();
  history.push({ t: nowMs, price: s.priceColl, hf: s.hf });
  while (history.length && history[0].t < nowMs - 86_400_000) history.shift();

  // UNISWAP INTEGRATION: oracle cross-check. A failed read marks Uniswap unavailable and never stops the loop.
  let uni: number | undefined;
  try {
    uni = await uniswapPrice();
    if (uniswapDown) console.log("[uniswap] available again");
    uniswapDown = false;
  } catch (e) {
    if (!uniswapDown) log("alert", { detail: `uniswap_unavailable: ${(e as Error).message.slice(0, 120)}` });
    uniswapDown = true;
  }
  if (uni && !base) base = { oracle: s.priceColl, uni };
  const cross = uni && base ? divergence(s.priceColl, base.oracle, uni, base.uni) : undefined;
  const div = cross?.flagged ?? false;
  if (div && !divergenceFlagged) {
    log("alert", { hf: round(s.hf), detail: `oracle_divergence: oracle ${cross!.oracleMovePct.toFixed(1)}% vs uniswap ${cross!.uniMovePct.toFixed(1)}% since baseline (gap ${cross!.gapPct.toFixed(1)}%)` });
  }
  divergenceFlagged = div;

  const m = market(nowMs, s.priceColl);
  const hfHigh15m = Math.max(...history.filter((h) => h.t >= nowMs - 900_000).map((h) => h.hf));
  const triggers: string[] = [];
  if (s.hf < config.triggerHf) triggers.push(`hf<${config.triggerHf}`);
  if (s.hf < hfHigh15m * (1 - config.hfDropTriggerPct / 100)) triggers.push("hf_drop>10%/15m");
  if (m.spike) triggers.push("price>2sigma");
  if (div) triggers.push("oracle_divergence");
  if (PLAN_ONCE) triggers.push("manual");
  console.log(`tick hf=${round(s.hf, 3)} price=${round(s.priceColl, 2)} uni=${uni ? round(uni, 2) : "n/a"} gap=${cross ? round(cross.gapPct, 2) + "%" : "n/a"} triggers=[${triggers.join(",")}]`);

  if (s.paused) return console.log("wallet paused: agent idle");
  const context = {
    position: { healthFactor: round(s.hf), collateralUsd: round(s.collateralUsd, 2), debtUsd: round(s.debtUsd, 2), liquidationThreshold: s.liqThreshold },
    assets: { collateral: { symbol: "mWETH", address: s.collAsset, priceUsd: s.priceColl }, debt: { symbol: "mUSDC", address: s.debtAsset, priceUsd: s.priceDebt } },
    wallet: { idleCollateral: s.idleColl, idleDebt: s.idleDebt },
    limits: {
      repay: { maxAmount: round(maxAmount(s, "repay"), 6) },
      supply_collateral: { maxAmount: round(maxAmount(s, "supply_collateral"), 6) },
      swap_to_stable: { maxAmount: round(maxAmount(s, "swap_to_stable"), 6), allowed: !div },
      secondsUntilNextAction: Math.max(0, Math.ceil((lastActionMs + config.cooldownSeconds * 1000 - nowMs) / 1000)),
    },
    market: { ...m, spike: undefined },
    oracleCheck: cross
      ? { uniswapPrice: round(uni!, 2), oracleMovePct: round(cross.oracleMovePct, 2), uniswapMovePct: round(cross.uniMovePct, 2), gapPct: round(cross.gapPct, 2), oracle_divergence: div }
      : "unavailable",
    triggers,
  };

  const cooled = nowMs - lastActionMs >= config.cooldownSeconds * 1000;
  if (s.hf < config.emergencyHf && cooled && nowMs - lastEmergencyHoldMs >= config.plannerIntervalSeconds * 1000) {
    return decide("emergency", [`hf<${config.emergencyHf}`, ...triggers], s, div, context);
  }
  if (config.planner !== "off" && triggers.length && cooled && nowMs - lastPlanMs >= config.plannerIntervalSeconds * 1000) {
    return decide("planner", triggers, s, div, context);
  }
}

let stopping = false;
process.on("SIGINT", () => (stopping = true));
process.on("SIGTERM", () => (stopping = true));
while (!stopping) {
  try {
    await tick();
  } catch (e) {
    console.error("[tick] error:", (e as Error).message); // RPC hiccup: keep watching
  }
  if (PLAN_ONCE) break;
  for (let i = 0; i < config.tickSeconds * 10 && !stopping; i++) await new Promise((r) => setTimeout(r, 100));
}
await log.flush();
console.log("agent stopped");
