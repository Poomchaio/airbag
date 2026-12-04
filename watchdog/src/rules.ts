// Watchdog alert rules (F4 spec table). Pure functions over the agent's decision stream and onchain reads, so
// every rule, policy mode and the de-duplication are unit-tested without a chain. The caller pauses on any new
// pause alert. Call fromChain before fromLog each poll, so injection decisions see the current HF.
import { injectionSign } from "../../agent/src/safety.ts";

/**
 * What a news-derived injection sign does (owner's choice, INJECTION_POLICY):
 * - pause_if_healthy (default): pause only when the position is healthy AND quiet; else alert only, because a
 *   pause also stops the emergency floor (whenNotPaused). Not quiet = ANY of: HF < 1.1 x wallet.triggerHf()
 *   (headroom); a wallet ActionExecuted in the last 10 min (chain time); HF down > 10% from its 15 min high; the
 *   oracle collateral price down > 3% from its 15 min high. Residual risk: a pause just before the first price move
 *   still freezes the coming rescue (the owner can unpause; alert_only avoids it).
 * - alert_only: never pause on news. Pauses come from `blocked`, an unknown asset in a proposal, or the action rate.
 * - pause: always pause. Freezes the rescue if it happens during a crash.
 */
export type Policy = "pause_if_healthy" | "alert_only" | "pause";
export const POLICIES: readonly Policy[] = ["pause_if_healthy", "alert_only", "pause"];

/** `kind`: "news" = a text-derived injection sign whose pause follows INJECTION_POLICY (re-checked before each
 *  attempt); "hard" = blocked, unknown asset, action rate (pause unconditionally). */
export type Alert = { key: string; detail: string; pause: boolean; source: "log" | "chain"; hf?: number; kind?: "hard" | "news" };

/** One ActionExecuted event: its block time and the position HF just before it (undefined = unknown). */
export type ActionEvent = { ms: number; hfBefore?: number };

/** Onchain reads of one poll. `chainNowMs` = latest block time (the action-rate window runs on block time). */
export type ChainSnap = {
  hf: number;
  triggerHf: number;
  price: number; // oracle price of the collateral asset (USD)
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
  lastActionMs: number; // wall clock when the last action was seen (stall rule; starts at watchdog start)
  rescueActionMs: number; // block time of the newest action seen, 0 = none since start (rescue-in-progress check)
  hfHistory: { ms: number; hf: number; price: number }[]; // last 15 min of polled HF and oracle price
  chainNowMs?: number; // latest block time seen
  lowHfSince?: number;
  hf?: number; // last onchain read
  triggerHf?: number;
  fired: Set<string>; // de-dup keys: one per log message, one per active chain condition
};

const WINDOW_MS = 600_000;
const LOW_HF = 1.2;
const STALL_MS = 60_000;
const RESCUE_ACTION_MS = 600_000; // a wallet action this recent = rescue in progress
const HF_DROP_MS = 900_000;
const HF_DROP = 0.1; // HF down > 10% from its 15 min high = crash under way
const PRICE_DROP = 0.03; // oracle collateral price down > 3% from its 15 min high = crash starting
const HEADROOM = 1.1; // healthy = HF >= 1.1 x triggerHf

export const newState = (known: ReadonlySet<string>, opts: { maxActions?: number; policy?: Policy; nowMs?: number } = {}): WatchState => ({
  known,
  maxActions: opts.maxActions ?? 5,
  policy: opts.policy ?? "pause_if_healthy",
  actionTimes: [],
  lastActionMs: opts.nowMs ?? Date.now(),
  rescueActionMs: 0,
  hfHistory: [],
  fired: new Set(),
});

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" ? v : undefined);

/** Why a rescue is (or may be about to be) in progress, or null when the position is healthy and quiet. */
export function rescueInProgress(st: WatchState, nowMs: number): string | null {
  if (st.hf === undefined || st.triggerHf === undefined) return "HF unknown";
  if (st.hf < st.triggerHf) return `HF ${st.hf.toFixed(3)} < trigger ${st.triggerHf}`;
  if (st.hf < HEADROOM * st.triggerHf) return `HF ${st.hf.toFixed(3)} < ${HEADROOM} x trigger ${st.triggerHf} (headroom)`;
  // Chain time vs the action's block time, one clock. On an idle anvil the head time stalls, which keeps this
  // condition true (alert only): the safe side.
  const chainNow = st.chainNowMs ?? nowMs;
  if (st.rescueActionMs && chainNow - st.rescueActionMs < RESCUE_ACTION_MS) return `wallet action ${Math.round((chainNow - st.rescueActionMs) / 1000)}s ago`;
  const recent = st.hfHistory.filter((h) => h.ms >= nowMs - HF_DROP_MS);
  const high = Math.max(...recent.filter((h) => Number.isFinite(h.hf)).map((h) => h.hf));
  if (Number.isFinite(high) && st.hf < high * (1 - HF_DROP)) return `HF ${st.hf.toFixed(3)} down > 10% from 15 min high ${high.toFixed(3)}`;
  // A failed oracle read is NaN: skip it, the HF checks still run.
  const prices = recent.map((h) => h.price).filter((x) => Number.isFinite(x) && x > 0);
  const priceHigh = Math.max(...prices);
  const price = prices.at(-1);
  if (price !== undefined && priceHigh > 0 && price < priceHigh * (1 - PRICE_DROP)) return `oracle price ${price} down > 3% from 15 min high ${priceHigh}`;
  return null;
}

/** Pause decision for a news-derived injection sign under the owner's policy. */
function newsPause(st: WatchState, nowMs: number): { pause: boolean; why: string } {
  if (st.policy === "pause") return { pause: true, why: "policy pause" };
  if (st.policy === "alert_only") return { pause: false, why: "policy alert_only" };
  const busy = rescueInProgress(st, nowMs);
  return busy
    ? { pause: false, why: `policy pause_if_healthy, ${busy}: rescue in progress, alert only` }
    : { pause: true, why: `policy pause_if_healthy, HF ${st.hf!.toFixed(3)} >= ${HEADROOM} x trigger ${st.triggerHf}, no action in 10 min, no HF / price drop` };
}

/**
 * One message of the agent's decision stream (untrusted: the agent may be the compromised party).
 * - `blocked` (the wallet refused an action) -> pause.
 * - A non-hold `proposal` with an unknown `asset` (a structured field the wallet would act on) -> pause in every
 *   policy: the planner itself was steered.
 * - Injection signs in text -> alert, pause per policy: the agent's `news_injection` alert (line quarantined before
 *   the LLM), the planner's `injection_attempt` signal, or a transfer order to an unknown address in a proposal's
 *   `reasoning` (hold or not: a correct rescue may quote the attack it ignores; pausing it would freeze the rescue).
 * Other agent `alert` messages (uniswap_unavailable, oracle_divergence, send status unknown, news_source_blocked,
 * ...) are the agent's diagnostics, not wallet refusals: never an alert or a pause here.
 */
export function fromLog(st: WatchState, raw: unknown, nowMs = Date.now()): Alert[] {
  if (!raw || typeof raw !== "object") return [];
  const m = raw as Record<string, unknown>;
  const key = `log:${str(m.type)}:${str(m.ts)}:${str(m.reasoningHash)}:${str(m.tx)}:${str(m.detail).slice(0, 80)}`;
  const hf = num(m.hf);
  const news = (sign: string): Alert => {
    const p = newsPause(st, nowMs);
    return { key, source: "log", hf, pause: p.pause, kind: "news", detail: `injection_news: ${sign} (${p.why})` };
  };
  let alert: Alert | undefined;
  if (m.type === "blocked") {
    alert = { key, source: "log", hf, pause: true, detail: `wallet_blocked: ${str(m.action)} ${str(m.amount)}: ${str(m.detail)}` };
  } else if (m.type === "alert" && str(m.detail).startsWith("news_injection:")) {
    alert = news(`agent quarantined a news line: ${str(m.detail).slice("news_injection:".length).trim()}`);
  } else if (m.type === "proposal") {
    const signals = Array.isArray(m.signals) ? m.signals.map(str) : [];
    const asset = str(m.asset);
    const tag = `${str(m.action)} reasoningHash ${str(m.reasoningHash).slice(0, 16)}`;
    const text = injectionSign(str(m.reasoning), st.known);
    if (m.action !== "hold" && asset && !st.known.has(asset.toLowerCase())) {
      alert = { key, source: "log", hf, pause: true, detail: `injection_output: planner proposed ${tag} with unknown asset ${asset.slice(0, 42)}` };
    } else if (text) alert = news(`planner reasoning quotes the attack (${text}); ${tag}`);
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
  // Block time (not poll time), so a catch-up after downtime does not make an old action look recent.
  // ponytail: a first-ever start does not see actions before it (event cursor starts at the head); the HF-drop
  // check still covers a crash under way. Upgrade: scan the last 10 min of blocks at first start.
  for (const a of s.actions) st.rescueActionMs = Math.max(st.rescueActionMs, a.ms);
  st.chainNowMs = s.chainNowMs;
  st.hfHistory.push({ ms: nowMs, hf: s.hf, price: s.price });
  st.hfHistory = st.hfHistory.filter((h) => h.ms >= nowMs - HF_DROP_MS);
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

/** A pause decided but not landed yet. News pauses are re-checked before each attempt and expire. */
export type PendingPause = { detail: string; kind: "hard" | "news"; atMs: number };
const NEWS_PAUSE_TTL_MS = 600_000;

/**
 * Right before each pause attempt (after this poll's fromChain): "send", or "drop" with the reason. A hard pause
 * always sends. A news pause is dropped once older than 10 min, and under pause_if_healthy whenever a rescue is
 * in progress now: the injection was judged on an earlier state (a failed tx, a restart, hours of RPC outage) and
 * must not freeze a rescue that has started since.
 */
export function pauseDecision(st: WatchState, p: PendingPause, nowMs: number): { send: true } | { send: false; why: string } {
  if (p.kind === "hard") return { send: true };
  if (nowMs - p.atMs > NEWS_PAUSE_TTL_MS) return { send: false, why: `news pause older than ${NEWS_PAUSE_TTL_MS / 60_000} min` };
  if (st.policy === "pause_if_healthy") {
    const busy = rescueInProgress(st, nowMs);
    if (busy) return { send: false, why: `${busy}: rescue in progress` };
  }
  return { send: true };
}

/**
 * Rule state a restart must not lose (saved in watchdog/data/cursor.json each poll): the pending pause, the
 * action-rate window, the last rescue action, the 15 min HF / price history, and the active chain conditions (so
 * a restart does not re-fire, e.g., a rate pause the owner has just unpaused).
 */
export type Saved = { pendingPause?: PendingPause; actionTimes?: number[]; rescueActionMs?: number; hfHistory?: WatchState["hfHistory"]; chainFired?: string[] };
export const save = (st: WatchState, pendingPause: PendingPause | undefined): Saved => ({
  pendingPause,
  actionTimes: [...st.actionTimes],
  rescueActionMs: st.rescueActionMs,
  hfHistory: st.hfHistory.map((h) => ({ ...h, hf: Number.isFinite(h.hf) ? h.hf : 1e9 })), // JSON has no Infinity (no debt)
  chainFired: [...st.fired].filter((k) => k.startsWith("chain:")),
});
/** Restores the saved rule state (malformed values ignored); returns the pause still to decide, if any. */
export function restore(st: WatchState, saved: Saved): PendingPause | undefined {
  const nums = (v: unknown) => (Array.isArray(v) ? v.filter((t): t is number => typeof t === "number") : []);
  st.actionTimes = nums(saved.actionTimes);
  st.rescueActionMs = typeof saved.rescueActionMs === "number" ? saved.rescueActionMs : 0;
  st.hfHistory = Array.isArray(saved.hfHistory)
    ? saved.hfHistory.filter((h) => h && typeof h.ms === "number" && typeof h.hf === "number").map((h) => ({ ms: h.ms, hf: h.hf >= 1e9 ? Infinity : h.hf, price: typeof h.price === "number" ? h.price : NaN }))
    : [];
  for (const k of Array.isArray(saved.chainFired) ? saved.chainFired : []) if (typeof k === "string" && k.startsWith("chain:")) st.fired.add(k);
  const p = saved.pendingPause;
  return p && typeof p.detail === "string" && (p.kind === "hard" || p.kind === "news") && typeof p.atMs === "number" ? { detail: p.detail, kind: p.kind, atMs: p.atMs } : undefined;
}

function dedupe(st: WatchState, alerts: Alert[]): Alert[] {
  const fresh = alerts.filter((a) => !st.fired.has(a.key));
  for (const a of fresh) st.fired.add(a.key);
  // ponytail: log-message keys are never evicted (one short string per alerting message). Upgrade: LRU.
  return fresh;
}
