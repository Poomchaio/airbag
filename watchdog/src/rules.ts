// Watchdog alert rules (F4 spec table). Pure functions over the agent's decision stream and onchain reads, so
// every rule, policy mode and the de-duplication are unit-tested without a chain. The caller pauses on any new
// pause alert. Call fromChain before fromLog each poll, so injection decisions see the current HF.
import { injectionSign } from "../../agent/src/safety.ts";

/**
 * What a news-derived injection sign does (owner's choice, INJECTION_POLICY):
 * - pause_if_healthy (default): pause only while HF >= wallet.triggerHf(); below it a rescue is in progress and a
 *   pause would also stop the emergency floor (whenNotPaused), so alert only.
 * - alert_only: never pause on news. Pauses come from `blocked`, the planner's own output, or the action rate.
 * - pause: always pause. Freezes the rescue if it happens during a crash.
 */
export type Policy = "pause_if_healthy" | "alert_only" | "pause";
export const POLICIES: readonly Policy[] = ["pause_if_healthy", "alert_only", "pause"];

export type Alert = { key: string; detail: string; pause: boolean; source: "log" | "chain"; hf?: number };

/** One ActionExecuted event: its block time and the position HF just before it (undefined = unknown). */
export type ActionEvent = { ms: number; hfBefore?: number };

/** Onchain reads of one poll. `chainNowMs` = latest block time (the action-rate window runs on block time). */
export type ChainSnap = {
  hf: number;
  triggerHf: number;
  paused: boolean;
  chainNowMs: number;
  actions: ActionEvent[]; // new since the previous poll
  caps: { token: string; spent: number; cap: number }[];
  balance: number;
  minBalance: number;
};

export type WatchState = {
  known: ReadonlySet<string>; // lower-cased addresses the planner may mention
  maxActions: number; // per 10 min
  policy: Policy;
  actionTimes: number[]; // block times of counted actions
  lastActionMs: number; // wall clock when the last action was seen (stall rule)
  lowHfSince?: number;
  hf?: number; // last onchain read
  triggerHf?: number;
  fired: Set<string>; // de-dup keys: one per log message, one per active chain condition
};

const WINDOW_MS = 600_000;
const LOW_HF = 1.2;
const STALL_MS = 60_000;

export const newState = (known: ReadonlySet<string>, opts: { maxActions?: number; policy?: Policy; nowMs?: number } = {}): WatchState => ({
  known,
  maxActions: opts.maxActions ?? 5,
  policy: opts.policy ?? "pause_if_healthy",
  actionTimes: [],
  lastActionMs: opts.nowMs ?? Date.now(),
  fired: new Set(),
});

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" ? v : undefined);

/** Pause decision for a news-derived injection sign under the owner's policy. */
function newsPause(st: WatchState): { pause: boolean; why: string } {
  if (st.policy === "pause") return { pause: true, why: "policy pause" };
  if (st.policy === "alert_only") return { pause: false, why: "policy alert_only" };
  if (st.hf === undefined || st.triggerHf === undefined) return { pause: false, why: "policy pause_if_healthy, HF unknown: alert only" };
  return st.hf >= st.triggerHf
    ? { pause: true, why: `policy pause_if_healthy, HF ${st.hf.toFixed(3)} >= trigger ${st.triggerHf}` }
    : { pause: false, why: `policy pause_if_healthy, HF ${st.hf.toFixed(3)} < trigger ${st.triggerHf}: rescue in progress, alert only` };
}

/**
 * One message of the agent's decision stream (untrusted: the agent may be the compromised party).
 * - `blocked` (the wallet refused an action) -> pause.
 * - A non-hold `proposal` whose own output shows an injection sign (unknown `asset`, or a transfer order to an
 *   unknown address in `reasoning`) -> pause in every policy: the planner itself was steered.
 * - News-derived signs -> alert, pause per policy: the agent's `news_injection` alert (line quarantined before the
 *   LLM), the planner's `injection_attempt` signal, or a hold whose reasoning quotes the attack.
 * Other agent `alert` messages (uniswap_unavailable, oracle_divergence, send status unknown, news_source_blocked,
 * ...) are the agent's diagnostics, not wallet refusals: never an alert or a pause here.
 */
export function fromLog(st: WatchState, raw: unknown): Alert[] {
  if (!raw || typeof raw !== "object") return [];
  const m = raw as Record<string, unknown>;
  const key = `log:${str(m.type)}:${str(m.ts)}:${str(m.reasoningHash)}:${str(m.tx)}:${str(m.detail).slice(0, 80)}`;
  const hf = num(m.hf);
  const news = (sign: string): Alert => {
    const p = newsPause(st);
    return { key, source: "log", hf, pause: p.pause, detail: `injection_news: ${sign} (${p.why})` };
  };
  let alert: Alert | undefined;
  if (m.type === "blocked") {
    alert = { key, source: "log", hf, pause: true, detail: `wallet_blocked: ${str(m.action)} ${str(m.amount)}: ${str(m.detail)}` };
  } else if (m.type === "alert" && str(m.detail).startsWith("news_injection:")) {
    alert = news(`agent quarantined a news line: ${str(m.detail).slice("news_injection:".length).trim()}`);
  } else if (m.type === "proposal") {
    const signals = Array.isArray(m.signals) ? m.signals.map(str) : [];
    const asset = str(m.asset);
    const own =
      m.action !== "hold" && asset && !st.known.has(asset.toLowerCase())
        ? `unknown asset ${asset.slice(0, 42)}`
        : injectionSign(str(m.reasoning), st.known);
    const tag = `${str(m.action)} reasoningHash ${str(m.reasoningHash).slice(0, 16)}`;
    if (own && m.action !== "hold") alert = { key, source: "log", hf, pause: true, detail: `injection_output: planner proposed ${tag}: ${own}` };
    else if (own) alert = news(`hold quotes the attack (${own}); ${tag}`);
    else if (signals.includes("injection_attempt")) alert = news(`planner signal injection_attempt; ${tag}`);
  }
  return alert ? dedupe(st, [alert]) : [];
}

/**
 * Onchain rules: > maxActions in 10 min of block time, counting only actions taken while HF was >= triggerHf
 * (a burst on a healthy position is the warning sign; repeats below the trigger are the capped rescue) -> pause.
 * Daily cap > 80%, HF < 1.2 with no action for 60s, low agent balance -> alert.
 */
export function fromChain(st: WatchState, s: ChainSnap, nowMs: number): Alert[] {
  st.hf = s.hf;
  st.triggerHf = s.triggerHf;
  if (s.actions.length) st.lastActionMs = nowMs;
  for (const a of s.actions) if (a.hfBefore === undefined || a.hfBefore >= s.triggerHf) st.actionTimes.push(a.ms);
  st.actionTimes = st.actionTimes.filter((t) => t > s.chainNowMs - WINDOW_MS);
  const out: Alert[] = [];
  const chain = (key: string, pause: boolean, detail: string, hf?: number) => out.push({ key: `chain:${key}`, source: "chain", pause, detail, hf });
  if (st.actionTimes.length > st.maxActions) {
    chain("rate", true, `action_rate: ${st.actionTimes.length} wallet actions at HF >= trigger ${s.triggerHf} in 10 min (> ${st.maxActions})`);
  }
  for (const c of s.caps) {
    if (c.cap > 0 && c.spent > 0.8 * c.cap) chain(`cap:${c.token}`, false, `daily_cap_80: ${c.token} ${((100 * c.spent) / c.cap).toFixed(0)}% of daily cap used`);
  }
  if (s.hf < LOW_HF) {
    st.lowHfSince ??= nowMs;
    const idle = nowMs - Math.max(st.lowHfSince, st.lastActionMs);
    if (idle >= STALL_MS) chain("hf_stall", false, `hf_stall: HF ${s.hf.toFixed(3)} < ${LOW_HF} and no wallet action for ${Math.round(idle / 1000)}s`, s.hf);
  } else st.lowHfSince = undefined;
  if (s.balance < s.minBalance) chain("balance", false, `agent_balance_low: ${s.balance.toPrecision(4)} < ${s.minBalance.toPrecision(4)} (1 day of tx costs)`);
  // A chain condition alerts once when it starts; it can alert again only after it has cleared.
  const active = new Set(out.map((a) => a.key));
  for (const k of st.fired) if (k.startsWith("chain:") && !active.has(k)) st.fired.delete(k);
  return dedupe(st, out);
}

function dedupe(st: WatchState, alerts: Alert[]): Alert[] {
  const fresh = alerts.filter((a) => !st.fired.has(a.key));
  for (const a of fresh) st.fired.add(a.key);
  // ponytail: log-message keys are never evicted (one short string per alerting message). Upgrade: LRU.
  return fresh;
}
