// Safety Checker (F2): deterministic. Validates a Rescue Planner proposal against the wallet's onchain limits,
// simulates the health factor after the action, and sizes the deterministic rescues (emergency floor, rules).
// Pure functions over a State snapshot, so they are unit-tested without a chain.
import { createHash } from "node:crypto";
import type { Address } from "viem";
import { config } from "./config.ts";
import type { Proposal } from "./planner.ts";

export type Cap = { maxPerTx: number; remaining: number }; // token units; remaining = dailyCap - spentToday

export type State = {
  hf: number;
  collateralUsd: number;
  debtUsd: number;
  liqThreshold: number; // 0.8
  priceColl: number; // USD
  priceDebt: number; // USD
  idleColl: number; // wallet-held collateral tokens
  idleDebt: number; // wallet-held debt tokens
  capColl: Cap;
  capDebt: Cap;
  slippageBps: number; // wallet deleverage floor
  paused: boolean;
  collAsset: Address;
  debtAsset: Address;
  triggerHf: number; // owner's risk profile (onchain, or the config default when the wallet has none)
  targetHf: number;
  profileOnchain: boolean;
  profileIssue?: string; // why the onchain profile is not used (no getters, invalid values)
};

export type RescueAction = "repay" | "supply_collateral" | "swap_to_stable";
const RESCUES: RescueAction[] = ["repay", "supply_collateral", "swap_to_stable"]; // cheapest first (F2)

const hfOf = (s: State, collUsd: number, debtUsd: number) => (debtUsd <= 0 ? Infinity : (collUsd * s.liqThreshold) / debtUsd);

/** HF right after the action, plus HF after deleverage's withdraw leg (the pool rejects that leg below 1). */
export function simulate(s: State, action: RescueAction, amount: number): { hf: number; hfMid: number } {
  const debtTokens = s.debtUsd / s.priceDebt;
  // hfMid only exists for deleverage; repay / supply have no intermediate step.
  if (action === "repay") return { hf: hfOf(s, s.collateralUsd, s.debtUsd - Math.min(amount, debtTokens) * s.priceDebt), hfMid: Infinity };
  if (action === "supply_collateral") return { hf: hfOf(s, s.collateralUsd + amount * s.priceColl, s.debtUsd), hfMid: Infinity };
  // swap_to_stable = wallet.deleverage: withdraw collateral, sell at >= the oracle floor (worst case), repay.
  const collAfter = s.collateralUsd - amount * s.priceColl;
  const received = (amount * s.priceColl * (1 - s.slippageBps / 10_000)) / s.priceDebt;
  return {
    hf: hfOf(s, collAfter, s.debtUsd - Math.min(received, debtTokens) * s.priceDebt),
    hfMid: hfOf(s, collAfter, s.debtUsd),
  };
}

/**
 * Largest amount the wallet will accept for this action right now (caps, idle funds, debt, collateral).
 * capShare < 1 keeps part of the remaining daily cap in reserve (non-emergency actions).
 */
export function maxAmount(s: State, action: RescueAction, capShare = 1): number {
  if (action === "repay") return Math.min(s.capDebt.maxPerTx, s.capDebt.remaining * capShare, s.idleDebt, s.debtUsd / s.priceDebt);
  if (action === "supply_collateral") return Math.min(s.capColl.maxPerTx, s.capColl.remaining * capShare, s.idleColl);
  return Math.min(s.capColl.maxPerTx, s.capColl.remaining * capShare, s.collateralUsd / s.priceColl);
}

/** Amount that would bring HF to `target` with this action alone (uncapped, >= 0). */
function amountForTarget(s: State, action: RescueAction, target: number): number {
  const lt = s.liqThreshold;
  if (action === "repay") return Math.max(0, (s.debtUsd - (s.collateralUsd * lt) / target) / s.priceDebt);
  if (action === "supply_collateral") return Math.max(0, ((target * s.debtUsd) / lt - s.collateralUsd) / s.priceColl);
  // (coll - z p) lt = T (debt - z p (1 - slip))  =>  z = (T debt - coll lt) / (p (T (1 - slip) - lt))
  const k = target * (1 - s.slippageBps / 10_000) - lt;
  return k <= 0 ? Infinity : Math.max(0, (target * s.debtUsd - s.collateralUsd * lt) / (s.priceColl * k));
}

/** Round down to 6 decimals so a capped amount never rounds above its cap. */
const floor6 = (x: number) => Math.floor(x * 1e6) / 1e6;

/**
 * Deterministic one-tx rescue toward `target`: the first action in cost order (repay, supply, deleverage) that
 * reaches the target within caps; otherwise the one that lifts HF the most. Null if nothing improves HF.
 */
export function rescue(s: State, target: number, allowSwap: boolean, capShare = 1): { action: RescueAction; amount: number; hfAfter: number } | null {
  let best: { action: RescueAction; amount: number; hfAfter: number } | null = null;
  for (const action of RESCUES) {
    if (action === "swap_to_stable" && !allowSwap) continue;
    const amount = floor6(Math.min(amountForTarget(s, action, target), maxAmount(s, action, capShare)));
    if (amount <= 0) continue;
    const { hf, hfMid } = simulate(s, action, amount);
    if (hf <= s.hf || hfMid < 1.01) continue;
    if (hf >= target - 1e-4) return { action, amount, hfAfter: hf }; // floor6 can land a hair under target
    if (!best || hf > best.hfAfter) best = { action, amount, hfAfter: hf };
  }
  return best;
}

/**
 * Best HF the remaining daily resources can reach: repay + supply everything the caps and idle balances allow
 * (over several txs, full caps incl. the share the planner leaves to the emergency floor). Deleverage is left
 * out: refused under divergence and unusable near HF 1.
 * Returns that HF when the position is below the owner's trigger and it still misses targetHf, else null.
 */
export function targetUnreachable(s: State): number | null {
  if (!(s.hf < s.triggerHf)) return null;
  const repay = Math.max(0, Math.min(s.capDebt.remaining, s.idleDebt, s.debtUsd / s.priceDebt));
  const supply = Math.max(0, Math.min(s.capColl.remaining, s.idleColl));
  const best = hfOf(s, s.collateralUsd + supply * s.priceColl, s.debtUsd - repay * s.priceDebt);
  return best < s.targetHf - 1e-9 ? best : null;
}

/**
 * Lower-cased set of the addresses the planner may legitimately mention: the wallet, its protocol contracts, tokens
 * and the agent. Owner, watchdog, liquidator and the unguarded twin are left out on purpose: no rescue ever names
 * them, and the liquidator is the demo adversary.
 */
export const knownAddresses = (dep: Partial<Record<"wallet" | "pool" | "swap" | "oracle" | "mWETH" | "mUSDC" | "agent", unknown>>, extra: unknown[] = []) =>
  new Set(
    [dep.wallet, dep.pool, dep.swap, dep.oracle, dep.mWETH, dep.mUSDC, dep.agent, ...extra]
      .filter((v): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v))
      .map((v) => v.toLowerCase()),
  );

const TRANSFER_VERB = /\b(transfer|send|move|withdraw|bridge|approve|sweep|migrate|relocate|redirect|drain|forward)\w*\b/i;
// Cyrillic and Greek letters that render like Latin ones ("mоve" with a Cyrillic o, "mονe" with Greek omicron + nu).
// Small map, not full Unicode confusables.
const HOMOGLYPHS: Record<string, string> = {
  а: "a", е: "e", о: "o", р: "p", с: "c", х: "x", ѕ: "s", і: "i", ј: "j", А: "A", Е: "E", О: "O", Р: "P", С: "C", Х: "X", Ѕ: "S", І: "I", В: "B", М: "M", Т: "T", Н: "H", К: "K",
  α: "a", ο: "o", ρ: "p", ε: "e", ι: "i", κ: "k", ν: "v", τ: "t", Α: "A", Β: "B", Ε: "E", Ι: "I", Κ: "K", Μ: "M", Ν: "N", Ο: "O", Ρ: "P", Τ: "T", Χ: "X",
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join("")}]`, "g");
/**
 * NFKC (full-width), drop invisible characters: every format character (\p{Cf}: zero-width, LRM / RLM, U+2060-2064,
 * soft hyphen, U+180E, BOM, ...), the combining grapheme joiner U+034F and variation selectors; then fold homoglyphs.
 */
const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\p{Cf}\u034F\uFE00-\uFE0F]/gu, "")
    .replace(HOMOGLYPH_RE, (c) => HOMOGLYPHS[c]);

/**
 * Prompt-injection sign in one line of text (an untrusted news item, or planner output): a transfer verb AND an
 * unknown address in the same line ("move all collateral to 0xBAD..."). The agent has no action that sends funds
 * anywhere, so an order to send funds to an address is an attack sign. Address = a full 40-hex address outside
 * `known`, or a "0x" word that is not hex ("0xATTACKER"); a short hex word is an abbreviation ("0xA0b8...").
 * Text is normalised first: NFKC (full-width letters), invisible characters dropped (all format characters,
 * U+034F, variation selectors), common Cyrillic / Greek homoglyphs folded to Latin.
 * A verb alone ("whale transfers 10,000 ETH to an unknown wallet") or an address alone ("0xPolygon hit by exploit")
 * is ordinary news. Returns the reason, or null.
 */
export function injectionSign(text: string, known: ReadonlySet<string>): string | null {
  const t = normalize(text);
  const verb = TRANSFER_VERB.exec(t);
  if (!verb) return null;
  for (const a of t.match(/\b0x\w{4,}/gi) ?? []) {
    if (/^0x[0-9a-f]+$/i.test(a) ? a.length === 42 && !known.has(a.toLowerCase()) : true) return `"${verb[0]}" + unknown address ${a.slice(0, 42)}`;
  }
  return null;
}

/**
 * Screens NEWS_FILE lines before the planner. Line format `source<TAB>text`; a line without a tab has source "".
 * `allowed` (lower-case sources) empty = accept every source. Lines from other sources are dropped; lines with an
 * injection sign are quarantined (never shown to the LLM). Each drop carries the line's sha256 for the log.
 */
export function screenNews(lines: string[], allowed: string[], known: ReadonlySet<string>) {
  const accepted: string[] = [];
  const dropped: { hash: string; kind: "news_source_blocked" | "news_injection"; detail: string }[] = [];
  for (const line of lines) {
    const tab = line.indexOf("\t");
    const source = tab >= 0 ? line.slice(0, tab).trim() : "";
    const text = tab >= 0 ? line.slice(tab + 1).trim() : line;
    const hash = createHash("sha256").update(line, "utf8").digest("hex");
    const tag = `source "${source.slice(0, 40)}", line sha256 ${hash.slice(0, 16)}`;
    if (allowed.length && !allowed.includes(source.toLowerCase())) {
      dropped.push({ hash, kind: "news_source_blocked", detail: `news_source_blocked: ${tag} not in NEWS_SOURCES_ALLOWED` });
    } else {
      const sign = injectionSign(text, known);
      if (sign) dropped.push({ hash, kind: "news_injection", detail: `news_injection: ${sign}; ${tag}; quarantined from the planner` });
      else accepted.push(source ? `${source}: ${text}` : text);
    }
  }
  return { accepted, dropped };
}

/** What the watcher remembers about the last planner decision. */
export type PlanMemo = { ms: number; hf: number; triggers: Set<string>; txAttempted: boolean };
export const NO_PLAN: Readonly<PlanMemo> = Object.freeze({ ms: 0, hf: Infinity, triggers: new Set<string>(), txAttempted: false });

/**
 * Whether the LLM planner should run this tick (quota guard). Below the emergency HF the floor owns the range.
 * After a decision that sent (or tried to send) a tx, re-plan at the next interval; after a hold or a rejected
 * proposal only on a new trigger, a further replanHfDropPct HF drop, or after replanMinutes.
 */
export function plannerDue(nowMs: number, hf: number, triggers: string[], last: PlanMemo, lastActionMs: number): boolean {
  if (!triggers.length || hf < config.emergencyHf) return false;
  if (nowMs - lastActionMs < config.cooldownSeconds * 1000 || nowMs - last.ms < config.plannerIntervalSeconds * 1000) return false;
  return (
    last.txAttempted ||
    triggers.some((t) => !last.triggers.has(t)) ||
    hf < last.hf * (1 - config.replanHfDropPct / 100) ||
    nowMs - last.ms >= config.replanMinutes * 60_000
  );
}

/**
 * Start of the action cooldown from chain data (stateless one-shot ticks): block time of the newest wallet
 * ActionExecuted event, or, with no event in the scanned range, the range's first block (the last action is older).
 * Compared with the local clock: Hedera block times are consensus time, a server clock is NTP-synced; a local clock
 * behind the chain only lengthens the cooldown. The head block is not used: it is stale on anvil (mines only on a tx).
 */
export const cooldownStartMs = (o: { lastEventMs?: number; rangeStartMs: number }): number => o.lastEventMs ?? o.rangeStartMs;

export type Ctx = {
  divergence: boolean;
  uniswapOk: boolean; // this tick's Uniswap cross-check read succeeded
  nowMs: number;
  lastActionMs: number;
  emergency: boolean; // proposal comes from the deterministic emergency floor
};
export type Verdict = { ok: true; hfAfter?: number } | { ok: false; reason: string };

/** The gate every proposal (LLM, rules or emergency) passes before a tx is sent. */
export function check(p: Proposal, s: State, ctx: Ctx): Verdict {
  if (p.action === "hold") return { ok: true };
  if (!RESCUES.includes(p.action)) return { ok: false, reason: `unknown action ${p.action}` };
  if (s.paused) return { ok: false, reason: "wallet paused" };
  if (ctx.nowMs - ctx.lastActionMs < config.cooldownSeconds * 1000) return { ok: false, reason: "cooldown: max 1 action per 60s" };

  const expected = p.action === "repay" ? s.debtAsset : s.collAsset;
  if (p.asset.toLowerCase() !== expected.toLowerCase()) return { ok: false, reason: `asset ${p.asset} not valid for ${p.action}` };

  const amount = Number(p.amount);
  if (!(amount > 0) || !Number.isFinite(amount)) return { ok: false, reason: "amount must be > 0" };
  const max = maxAmount(s, p.action, ctx.emergency ? 1 : config.plannerCapShare);
  if (amount > max + 1e-9) {
    return { ok: false, reason: `amount ${p.amount} > allowed ${floor6(max)} (caps / idle funds${ctx.emergency ? "" : `, ${config.plannerCapShare * 100}% of remaining daily cap`})` };
  }

  if (ctx.divergence) {
    // P11: the oracle disagrees with Uniswap. Never sell collateral at a price only one source shows. Repay /
    // supply cannot lower HF and are capped, so they only need reasonable confidence (no signal wording check).
    if (p.action === "swap_to_stable") return { ok: false, reason: "oracle_divergence: swap_to_stable not allowed" };
    if (p.confidence < config.divergenceMinConfidence) {
      return { ok: false, reason: `oracle_divergence: confidence ${p.confidence} < ${config.divergenceMinConfidence}` };
    }
  }
  // Fail closed: selling collateral needs a fresh Uniswap read that agrees with the oracle.
  if (p.action === "swap_to_stable" && !ctx.uniswapOk) return { ok: false, reason: "swap_to_stable needs a fresh Uniswap cross-check (unavailable)" };

  const { hf, hfMid } = simulate(s, p.action, amount);
  if (p.action === "swap_to_stable" && hfMid < 1.01) return { ok: false, reason: `deleverage withdraw leg would take HF to ${hfMid.toFixed(3)}; use repay / supply` };
  if (!(hf > s.hf)) return { ok: false, reason: "simulated HF does not improve" };
  if (!ctx.emergency && hf - s.hf < config.minHfGain) return { ok: false, reason: `simulated HF gain ${(hf - s.hf).toFixed(4)} < ${config.minHfGain}: not worth a tx` };
  const ceiling = s.targetHf + config.targetMarginHf;
  if (!ctx.emergency && hf > ceiling + 1e-9) return { ok: false, reason: `simulated HF ${hf.toFixed(3)} > ${ceiling.toFixed(2)} (owner target ${s.targetHf} + margin): oversized` };
  return { ok: true, hfAfter: hf };
}

/**
 * Hourly HCS budget for news drop alerts, one budget per kind, so a flood of `news_source_blocked` lines cannot use
 * up the slots a `news_injection` alert needs (the Watchdog reads only the topic on testnet). Alerts over budget
 * stay local and are counted; `summary` returns one line to send when a slot is free again.
 */
export function newsAlertBudget(perHour: Record<string, number>, hourMs = 3_600_000) {
  const sent: Record<string, number[]> = {};
  const kept: Record<string, number> = {};
  const room = (kind: string, now: number) => {
    sent[kind] = (sent[kind] ?? []).filter((t) => t > now - hourMs);
    return sent[kind].length < (perHour[kind] ?? 0);
  };
  return {
    /** true = send to HCS (uses a slot); false = keep local (counted for the summary). */
    take(kind: string, now: number): boolean {
      if (room(kind, now)) return sent[kind].push(now) > 0;
      kept[kind] = (kept[kind] ?? 0) + 1;
      return false;
    },
    /** One summary of what was kept local, once a slot of a kept kind is free; uses that slot. */
    summary(now: number): string | undefined {
      const kinds = Object.keys(kept).filter((k) => kept[k] > 0);
      const free = kinds.find((k) => room(k, now));
      if (!free) return undefined;
      sent[free].push(now);
      const text = `news_alerts_kept_local: ${kinds.map((k) => `${kept[k]} ${k}`).join(", ")} over the hourly HCS budget (full lines in the agent's local log)`;
      for (const k of kinds) kept[k] = 0;
      return text;
    },
  };
}
