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

// ---- Crash test card: LiquidationCall history + liquidate outcomes ----

/** keccak256("LiquidationCall(address,address,address,uint256,uint256,address)") from MockLendingPool. */
export const LIQUIDATION_TOPIC0 = "0x62c17e2a17a00d43cfce82c97a035e2fad4eabdb8d38fdd8ca59ee150ecbebb6";
/** Mirror node rejects topic filters without a timestamp range, and the range must be within 7 days. */
export const MIRROR_LOG_WINDOW_S = 7 * 86_400 - 60;

export type Liquidation = {
  user: string; // lowercase 0x address
  collateralAsset: string;
  debtAsset: string;
  debtCovered: bigint;
  collateralSeized: bigint;
  liquidator: string;
  tx: string;
  consensus: string; // mirror "seconds.nanos"
};

const topicAddr = (t: unknown) => (typeof t === "string" && /^0x0{24}[0-9a-fA-F]{40}$/.test(t) ? `0x${t.slice(26).toLowerCase()}` : null);

/** One mirror-node contract log -> LiquidationCall, or null if it is anything else / malformed. */
export function decodeLiquidationLog(l: unknown): Liquidation | null {
  if (!l || typeof l !== "object") return null;
  const o = l as Record<string, unknown>;
  const topics = o.topics;
  if (!Array.isArray(topics) || topics.length !== 4 || String(topics[0]).toLowerCase() !== LIQUIDATION_TOPIC0) return null;
  const [collateralAsset, debtAsset, user] = topics.slice(1).map(topicAddr);
  const data = typeof o.data === "string" && /^0x[0-9a-fA-F]{192}$/.test(o.data) ? o.data.slice(2) : null;
  const tx = typeof o.transaction_hash === "string" && isTxHash(o.transaction_hash) ? o.transaction_hash : null;
  if (!collateralAsset || !debtAsset || !user || !data || !tx || !isConsensusTs(o.timestamp)) return null;
  const liquidator = topicAddr(`0x${data.slice(128)}`);
  if (!liquidator) return null;
  return {
    user,
    collateralAsset,
    debtAsset,
    debtCovered: BigInt(`0x${data.slice(0, 64)}`),
    collateralSeized: BigInt(`0x${data.slice(64, 128)}`),
    liquidator,
    tx,
    consensus: o.timestamp,
  };
}

/** [from, to] second ranges covering fromS..toS, each inside the mirror's 7-day topic-filter limit. Oldest first. */
export function logWindows(fromS: number, toS: number, maxS = MIRROR_LOG_WINDOW_S): [number, number][] {
  const out: [number, number][] = [];
  for (let a = Math.floor(fromS); a <= toS; a += maxS + 1) out.push([a, Math.min(toS, a + maxS)]);
  return out;
}

export type LiquidationSummary = { count: number; debtCovered: bigint; collateralSeized: bigint; latest?: Liquidation };

/** Badge state for one position: every liquidation of `user`, totals, and the newest one (for the tx link). */
export function liquidationsFor(all: Liquidation[], user: string): LiquidationSummary {
  const mine = all.filter((l) => l.user === user.toLowerCase());
  // "seconds.nanos" -> exact ns, so two liquidations in the same second still order correctly.
  const ns = (ts: string) => BigInt(ts.split(".")[0]) * 10n ** 9n + BigInt(ts.split(".")[1].padEnd(9, "0"));
  const latest = mine.reduce<Liquidation | undefined>((a, l) => (!a || ns(l.consensus) > ns(a.consensus) ? l : a), undefined);
  return {
    count: mine.length,
    debtCovered: mine.reduce((s, l) => s + l.debtCovered, 0n),
    collateralSeized: mine.reduce((s, l) => s + l.collateralSeized, 0n),
    latest,
  };
}

/** Token units -> number for display only. */
export const units = (v: bigint, decimals: number) => Number(v) / 10 ** decimals;

const MAX_UINT = 2n ** 256n - 1n;

/**
 * What a reverted `liquidate` simulation means for the person who pressed the button.
 * "refused" = the pool said no on purpose (the Airbag demo moment), "allowance" = approve mUSDC then retry,
 * "error" = something the user must fix. `usdcDecimals` formats token amounts.
 */
export function liquidateOutcome(name: string, args: readonly unknown[], usdcDecimals: number): { kind: "refused" | "allowance" | "error"; text: string } {
  const big = (i: number) => (typeof args[i] === "bigint" ? (args[i] as bigint) : undefined);
  if (name === "HealthFactorNotBelowOne") {
    const hf = big(0);
    if (hf === undefined || hf === MAX_UINT) return { kind: "refused", text: "Refused by the lending pool: HealthFactorNotBelowOne (no debt to liquidate)" };
    const shown = (Math.floor(units(hf, 18) * 100) / 100).toFixed(2); // floor: never round 0.999 up to "1.00 >= 1"
    return { kind: "refused", text: `Refused by the lending pool: HealthFactorNotBelowOne (HF ${shown} >= 1)` };
  }
  if (name === "ERC20InsufficientAllowance") return { kind: "allowance", text: "mUSDC allowance to the pool is too low." };
  if (name === "ERC20InsufficientBalance") {
    const has = big(1);
    const needs = big(2);
    const f = (v?: bigint) => (v === undefined ? "?" : fmtNum(units(v, usdcDecimals), 2));
    return { kind: "error", text: `Not enough mUSDC: the connected account holds ${f(has)}, this liquidation needs ${f(needs)}.` };
  }
  if (name === "ZeroAmount") return { kind: "refused", text: "Refused by the lending pool: ZeroAmount (no mUSDC debt or no mWETH collateral left)" };
  if (name === "UnknownReserve") return { kind: "error", text: "Refused by the lending pool: UnknownReserve (asset not listed in this pool)" };
  return { kind: "error", text: `${name}(${args.map(String).join(", ")})` };
}
