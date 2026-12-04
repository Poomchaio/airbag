// Pure helpers (no Vite / DOM imports) so `node --test` can run them directly.

/** Agent's fixed emergency floor (F2): below this it repays without the LLM. */
export const EMERGENCY_HF = 1.1;
export const MIN_TRIGGER_HF = 1.2; // GuardrailWallet.MIN_TRIGGER_HF
export const MAX_TARGET_HF = 3; // GuardrailWallet.MAX_TARGET_HF

export type Level = "safe" | "watch" | "risk" | "critical" | "none";

export const LEVEL_LABEL: Record<Level, string> = {
  safe: "Safe",
  watch: "Watch",
  risk: "Below trigger",
  critical: "Critical",
  none: "No debt",
};

/** HF band against the owner's risk profile: >= target safe, trigger..target watch, < trigger risk, < 1.1 critical. */
export function hfLevel(hf: number, trigger: number, target: number): Level {
  if (!Number.isFinite(hf)) return "none";
  if (hf < EMERGENCY_HF) return "critical";
  if (hf < trigger) return "risk";
  if (hf < target) return "watch";
  return "safe";
}

/**
 * Collateral-asset price at which HF = 1, holding the debt-asset price fixed.
 * c/d = collateral/debt amounts (token units) of the volatile asset (v) and the stable asset (s), pS = stable price,
 * lt = liquidation threshold as a fraction (0.8). Solves (cV*p + cS*pS) * lt = dV*p + dS*pS for p.
 * Null when there is no debt or the position cannot be liquidated by a price drop.
 */
export function liquidationPrice(p: { cV: number; cS: number; dV: number; dS: number; pS: number; lt: number }): number | null {
  const num = p.dS * p.pS - p.cS * p.pS * p.lt;
  const den = p.cV * p.lt - p.dV;
  if (p.dV + p.dS <= 0 || den <= 0 || num <= 0) return null;
  return num / den;
}

export const PRESETS = [
  { id: "conservative", label: "Conservative", trigger: 1.8, target: 2.0 },
  { id: "balanced", label: "Balanced", trigger: 1.5, target: 1.7 },
  { id: "aggressive", label: "Aggressive", trigger: 1.3, target: 1.4 },
] as const;

export function presetFor(trigger: number, target: number): string {
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
  return PRESETS.find((p) => near(p.trigger, trigger) && near(p.target, target))?.id ?? "custom";
}

const WAD = 10n ** 18n;
const MIN_TRIGGER_WAD = (WAD * 12n) / 10n;
const MAX_TARGET_WAD = 3n * WAD;

/**
 * Form text -> 1e18 fixed-point args for setRiskProfile, checked with the contract's rule
 * (1.2 <= trigger < target <= 3) on the bigints that will be sent. Plain decimals only (no exponent, max 18 places).
 */
export function parseProfile(triggerText: string, targetText: string): { args: readonly [bigint, bigint] } | { error: string } {
  const wad = (s: string) => {
    const m = /^(\d{1,3})(?:\.(\d{0,18}))?$/.exec(s.trim());
    return m ? BigInt(m[1]) * WAD + BigInt((m[2] ?? "").padEnd(18, "0") || "0") : null;
  };
  const trigger = wad(triggerText);
  const target = wad(targetText);
  if (trigger === null || target === null) return { error: "Enter both as plain decimals, e.g. 1.5." };
  if (trigger < MIN_TRIGGER_WAD) return { error: `Trigger must be at least ${MIN_TRIGGER_HF}.` };
  if (target <= trigger) return { error: "Target must be above trigger." };
  if (target > MAX_TARGET_WAD) return { error: `Target must be at most ${MAX_TARGET_HF}.` };
  return { args: [trigger, target] };
}

/** One decoded HCS message. Every field is attacker-influenced text: render as text only. */
export type LogMsg = {
  type?: string;
  agent?: string;
  ts?: string;
  hf?: number;
  action?: string;
  amount?: string;
  asset?: string;
  confidence?: number;
  reasoning?: string;
  reasoningHash?: string;
  signals?: string[];
  detail?: string;
  tx?: string;
};

const STR_FIELDS = ["type", "agent", "ts", "action", "amount", "asset", "reasoning", "reasoningHash", "detail", "tx"] as const;
const NUM_FIELDS = ["hf", "confidence"] as const;
const MAX_TEXT = 1024; // one HCS chunk

/** base64 mirror-node payload -> typed message (only known fields, right types, bounded) or null if not JSON. */
export function decodeMessage(b64: string): { msg: LogMsg | null; raw: string } {
  let raw: string;
  try {
    raw = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))).slice(0, MAX_TEXT);
  } catch {
    return { msg: null, raw: "" };
  }
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { msg: null, raw };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { msg: null, raw };
  const o = obj as Record<string, unknown>;
  const msg: LogMsg = {};
  for (const k of STR_FIELDS) if (typeof o[k] === "string") msg[k] = o[k];
  for (const k of NUM_FIELDS) if (typeof o[k] === "number" && Number.isFinite(o[k])) msg[k] = o[k];
  if (Array.isArray(o.signals)) msg.signals = o.signals.filter((s): s is string => typeof s === "string").slice(0, 20);
  return { msg, raw };
}

export const isTxHash = (s: string | undefined): s is string => !!s && /^0x[0-9a-fA-F]{64}$/.test(s);
export const isTopicId = (s: string | undefined): s is string => !!s && /^0\.0\.\d+$/.test(s);

/** Mirror consensus timestamp is "seconds.nanos"; anything else is dropped (a NaN date would throw in render). */
export const isConsensusTs = (s: unknown): s is string => typeof s === "string" && /^\d{1,12}\.\d{1,9}$/.test(s);
/** Mirror consensus timestamp "seconds.nanos" -> ms. */
export const consensusMs = (ts: string) => Number(ts.split(".")[0]) * 1000;

export const fmtUsd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
export const fmtNum = (n: number, max = 4) => n.toLocaleString("en-US", { maximumFractionDigits: max });
export const fmtHf = (hf: number) => (Number.isFinite(hf) ? hf.toFixed(3) : "-");
export const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
