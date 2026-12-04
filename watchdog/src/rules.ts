// Watchdog alert rules (F4 spec table). Pure functions over the agent's decision stream and onchain reads, so
// every rule and the de-duplication are unit-tested without a chain. The caller pauses on any new pause alert.
import { injectionSign } from "../../agent/src/safety.ts";

export type Alert = { key: string; detail: string; pause: boolean; hf?: number };

/** Onchain reads of one poll. `actions` = ActionExecuted events seen since the previous poll. */
export type ChainSnap = { hf: number; actions: number; caps: { token: string; spent: number; cap: number }[]; balance: number; minBalance: number };

export type WatchState = {
  known: ReadonlySet<string>; // lower-cased addresses the planner may mention
  maxActions: number; // per 10 min
  actionTimes: number[];
  lastActionMs: number;
  lowHfSince?: number;
  fired: Set<string>; // de-dup keys: one per log message, one per active chain condition
};

const WINDOW_MS = 600_000;
const LOW_HF = 1.2;
const STALL_MS = 60_000;

export const newState = (known: ReadonlySet<string>, maxActions = 5, nowMs = Date.now()): WatchState =>
  ({ known, maxActions, actionTimes: [], lastActionMs: nowMs, fired: new Set() });

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" ? v : undefined);

/**
 * One message of the agent's decision stream (untrusted: the agent may be the compromised party).
 * Rules: `blocked` (the wallet refused an action) and an injection sign in a `proposal` -> alert + pause.
 * Agent `alert` messages (uniswap_unavailable, oracle_divergence, send status unknown, ...) are the agent's own
 * diagnostics, not wallet refusals: they never alert or pause here.
 */
export function fromLog(st: WatchState, raw: unknown): Alert[] {
  if (!raw || typeof raw !== "object") return [];
  const m = raw as Record<string, unknown>;
  const id = `log:${str(m.type)}:${str(m.ts)}:${str(m.reasoningHash)}:${str(m.tx)}`;
  let alert: Alert | undefined;
  if (m.type === "blocked") {
    alert = { key: id, pause: true, hf: num(m.hf), detail: `wallet_blocked: ${str(m.action)} ${str(m.amount)}: ${str(m.detail)}` };
  } else if (m.type === "proposal") {
    const signals = Array.isArray(m.signals) ? m.signals.map(str) : [];
    const flagged = signals.find((s) => /injection/i.test(s));
    // Code check on the planner's own words, independent of what the model chose to flag.
    const sign = flagged ? `planner signal ${flagged}` : injectionSign(`${str(m.reasoning)} ${str(m.asset)}`, st.known);
    if (sign) alert = { key: id, pause: true, hf: num(m.hf), detail: `injection_suspected: ${sign}; ${str(m.action)} reasoningHash ${str(m.reasoningHash).slice(0, 16)}` };
  }
  return alert ? dedupe(st, [alert]) : [];
}

/** Onchain rules: > maxActions in 10 min (pause), daily cap > 80%, HF < 1.2 with no action for 60s, low agent balance. */
export function fromChain(st: WatchState, s: ChainSnap, nowMs: number): Alert[] {
  for (let i = 0; i < s.actions; i++) st.actionTimes.push(nowMs);
  if (s.actions > 0) st.lastActionMs = nowMs;
  st.actionTimes = st.actionTimes.filter((t) => t > nowMs - WINDOW_MS);
  const out: Alert[] = [];
  if (st.actionTimes.length > st.maxActions) {
    out.push({ key: "chain:rate", pause: true, detail: `action_rate: ${st.actionTimes.length} wallet actions in 10 min (> ${st.maxActions})` });
  }
  for (const c of s.caps) {
    if (c.cap > 0 && c.spent > 0.8 * c.cap) out.push({ key: `chain:cap:${c.token}`, pause: false, detail: `daily_cap_80: ${c.token} ${((100 * c.spent) / c.cap).toFixed(0)}% of daily cap used` });
  }
  if (s.hf < LOW_HF) {
    st.lowHfSince ??= nowMs;
    const idle = nowMs - Math.max(st.lowHfSince, st.lastActionMs);
    if (idle >= STALL_MS) out.push({ key: "chain:hf_stall", pause: false, hf: s.hf, detail: `hf_stall: HF ${s.hf.toFixed(3)} < ${LOW_HF} and no wallet action for ${Math.round(idle / 1000)}s` });
  } else st.lowHfSince = undefined;
  if (s.balance < s.minBalance) out.push({ key: "chain:balance", pause: false, detail: `agent_balance_low: ${s.balance.toPrecision(4)} < ${s.minBalance.toPrecision(4)} (1 day of tx costs)` });
  // A chain condition alerts once when it starts; it can alert again only after it has cleared.
  const active = new Set(out.map((a) => a.key));
  for (const k of st.fired) if (k.startsWith("chain:") && !active.has(k)) st.fired.delete(k);
  return dedupe(st, out);
}

function dedupe(st: WatchState, alerts: Alert[]): Alert[] {
  const fresh = alerts.filter((a) => !st.fired.has(a.key));
  for (const a of fresh) st.fired.add(a.key);
  // ponytail: log-message keys are never evicted (one short string per blocked / injection message). Upgrade: LRU.
  return fresh;
}
