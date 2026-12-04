// F7 policy check, pure part: compares an ENS profile (the claim) with what Hedera says (the proof).
// No Vite / DOM / network imports so `node --test` runs it directly. Record text is untrusted: it is only parsed and
// compared here, and the UI renders it as text.
import { ago } from "./lib.ts";

/** Fixed key list read in one batched call. Verified keys first, then shown-only keys. */
export const VERIFIED_KEYS = ["hedera.account", "hedera.wallet", "hedera.hcsTopic", "policy.maxPerTx", "policy.dailyCap", "status", "lastAction"] as const;
export const INFO_KEYS = ["description", "agent-context", "url", "agent-endpoint[web]", "avatar"] as const;
export const ENS_KEYS = [...VERIFIED_KEYS, ...INFO_KEYS];

export type Records = Record<string, string>; // "" = not set
type Fact<T> = ({ ok: true } & T) | { ok: false; error: string } | undefined; // undefined = still loading
export type TokenFact = { ok: true; symbol: string; maxPerTx: string; dailyCap: string } | { ok: false; error: string };
export type Facts = {
  // code: hedera.wallet's runtime code equals this panel's Guardrail Wallet code (immutables compared by position, see sameWalletCode)
  wallet: Fact<{ agent: string; paused: boolean; code: "match" | "mismatch" }>;
  account: Fact<{ evm: string }>; // mirror node: EVM address of hedera.account
  topic: Fact<{ payers: string[]; newestMs?: number }>; // payers of the newest messages
  tokens: Record<string, TokenFact>; // by lowercase token address
  tx: Fact<{ success: boolean; from: string; to: string | null; events: { kind: string; token: string }[] }>; // lastAction receipt, wallet ActionExecuted events
  panelWallet?: string; // this panel's own deployment (contracts/deployments/296.json), for the "different wallet" flag
};
export type RowState = "ok" | "bad" | "warn" | "info" | "wait";
export type Row = { key: string; value: string; state: RowState; reason: string };

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HEDERA_ID = /^0\.0\.\d+$/; // same rule as lib.ts isTopicId
const eq = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a);
export const ACTION_KIND: Record<string, string> = { repay: "REPAY", supply_collateral: "SUPPLY", swap_to_stable: "DELEVERAGE" };

export type PolicyEntry = { amount: string; symbol: string; token: string };
const MAX_POLICY_ENTRIES = 10; // bounds the Hedera reads one record can trigger
/** `500 mUSDC@0x9091..., 1 mWETH@0x63c6...` -> entries; null when any part does not parse or there are too many. */
export function parsePolicy(v: string): PolicyEntry[] | null {
  const parts = v.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length > MAX_POLICY_ENTRIES) return null;
  const out = parts.map((p) => /^(\d+(?:\.\d+)?) (\S+)@(0x[0-9a-fA-F]{40})$/.exec(p));
  if (!out.length || out.some((m) => !m)) return null;
  return out.map((m) => ({ amount: m![1], symbol: m![2], token: m![3] }));
}

export type LastAction = { action: string; amount: string; symbol: string; tx: string };
/** `repay 120 mUSDC @ 0x<64 hex>` (agent/src/ens.ts lastActionText). */
export function parseLastAction(v: string): LastAction | null {
  const m = /^(repay|supply_collateral|swap_to_stable) (\d+(?:\.\d+)?) (\S+) @ (0x[0-9a-fA-F]{64})$/.exec(v.trim());
  return m ? { action: m[1], amount: m[2], symbol: m[3], tx: m[4] } : null;
}

/** Canonical decimal string ("0500.10" -> "500.1"), so caps compare exactly (no float rounding). */
export function canonDecimal(s: string): string | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) return null;
  const int = m[1].replace(/^0+(?=\d)/, "");
  const frac = (m[2] ?? "").replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

const pad32 = (a: string) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const nonZeroAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a) && BigInt(a) !== 0n;
/** Hex-char offsets (after "0x", word-aligned to bytes) where `word` occurs in `code`. */
function offsets(code: string, word: string): number[] {
  const out: number[] = [];
  for (let i = code.indexOf(word, 2); i !== -1; i = code.indexOf(word, i + 1)) if (i % 2 === 0) out.push(i);
  return out;
}
/**
 * GuardrailWallet's only immutables are `agent` and `watchdog`; solc inlines each as a 32-byte word in the runtime
 * code (5 and 3 references in this build), so two deploys of the same build differ only there. Compared by POSITION:
 * the slot offsets come from the trusted reference (where its own agent / watchdog words sit); the candidate must
 * carry its agent() word in every agent slot, its watchdog() word in every watchdog slot, and be byte-identical
 * everywhere else. So a crafted code cannot swap or zero slots while its getters report other values.
 */
export function sameWalletCode(ref: { code: string; agent: string; watchdog: string }, cand: { code: string; agent: string; watchdog: string }): boolean {
  if (![ref.agent, ref.watchdog, cand.agent, cand.watchdog].every(nonZeroAddr)) return false;
  if (ref.agent.toLowerCase() === ref.watchdog.toLowerCase() || cand.agent.toLowerCase() === cand.watchdog.toLowerCase()) return false;
  const r = ref.code.toLowerCase();
  const c = cand.code.toLowerCase();
  if (r.length <= 2 || c.length !== r.length) return false;
  const agentAt = offsets(r, pad32(ref.agent));
  const watchdogAt = offsets(r, pad32(ref.watchdog));
  if (!agentAt.length || !watchdogAt.length) return false;
  let expected = r;
  const put = (at: number[], word: string) => {
    for (const i of at) expected = expected.slice(0, i) + word + expected.slice(i + 64);
  };
  put(agentAt, pad32(cand.agent));
  put(watchdogAt, pad32(cand.watchdog));
  return expected === c;
}

/** Inputs the Hedera reads need, taken from the records only (no deployment file). */
export function readPlan(r: Records) {
  const tokens = new Set<string>();
  for (const k of ["policy.maxPerTx", "policy.dailyCap"]) for (const e of parsePolicy(r[k] ?? "") ?? []) tokens.add(e.token.toLowerCase());
  return {
    wallet: ADDR.test(r["hedera.wallet"] ?? "") ? r["hedera.wallet"] : undefined,
    account: HEDERA_ID.test(r["hedera.account"] ?? "") ? r["hedera.account"] : undefined,
    topic: HEDERA_ID.test(r["hedera.hcsTopic"] ?? "") ? r["hedera.hcsTopic"] : undefined,
    tokens: [...tokens],
    tx: parseLastAction(r.lastAction ?? "")?.tx,
  };
}

const row = (key: string, value: string, state: RowState, reason: string): Row => ({ key, value, state, reason });

function policyRow(key: "policy.maxPerTx" | "policy.dailyCap", v: string, f: Facts): Row {
  const entries = parsePolicy(v);
  if (!entries) return row(key, v, "bad", `Unreadable. Expected up to ${MAX_POLICY_ENTRIES} \`500 mUSDC@0x<token>\` entries, comma separated.`);
  const field = key === "policy.maxPerTx" ? "maxPerTx" : "dailyCap";
  const bad: string[] = [];
  for (const e of entries) {
    const t = f.tokens[e.token.toLowerCase()];
    if (!t) return row(key, v, "bad", `${e.symbol}: not read from the wallet.`);
    if (!t.ok) bad.push(`${e.symbol}: ${t.error}`);
    else if (t.symbol !== e.symbol) bad.push(`${short(e.token)} is ${t.symbol}, not ${e.symbol}`);
    else if (canonDecimal(t[field]) !== canonDecimal(e.amount)) bad.push(`${e.symbol}: record ${e.amount}, wallet ${t[field]}`);
  }
  return bad.length
    ? row(key, v, "bad", bad.join("; "))
    : row(key, v, "ok", `Matches the verified wallet's policy(${entries.map((e) => e.symbol).join(", ")}).${field}`);
}

/**
 * One row per verified key (green / red with the reason), then the shown-only records that are set.
 * Guarantee of a green set: hedera.wallet runs the same GuardrailWallet code as this panel's deployment, its agent()
 * is hedera.account, and the caps / pause state / last action are that contract's. It does not vouch for the owner's
 * allowlists or oracle, nor that it is this panel's wallet (a different one is flagged as a warning).
 */
export function checkIdentity(r: Records, f: Facts, nowMs = Date.now()): Row[] {
  const rows: Row[] = [];
  const get = (k: string) => (r[k] ?? "").trim();
  const missing = (k: string) => row(k, "", "bad", "Record not set.");
  const w = f.wallet;
  const wal = get("hedera.wallet");
  // Rows derived from the wallet are only meaningful once it is readable authentic Guardrail Wallet code.
  const blocked = (k: string, v: string): Row | null =>
    !ADDR.test(wal)
      ? row(k, v, "bad", "Cannot compare: hedera.wallet is missing or not an address.")
      : !w
        ? row(k, v, "wait", "Reading the wallet...")
        : !w.ok
          ? row(k, v, "bad", `Cannot compare: the wallet is unreadable (${w.error}).`)
          : w.code !== "match"
            ? row(k, v, "bad", "Cannot trust: hedera.wallet is not Guardrail Wallet code.")
            : null;

  // hedera.account: the Hedera account the verified wallet trusts as its agent.
  const acct = get("hedera.account");
  if (!acct) rows.push(missing("hedera.account"));
  else if (!HEDERA_ID.test(acct)) rows.push(row("hedera.account", acct, "bad", "Not a Hedera account ID (0.0.x)."));
  else {
    const b = blocked("hedera.account", acct);
    if (b) rows.push(b);
    else if (!f.account) rows.push(row("hedera.account", acct, "wait", "Checking the mirror node..."));
    else if (!f.account.ok) rows.push(row("hedera.account", acct, "bad", f.account.error));
    else if (w?.ok && eq(f.account.evm, w.agent)) rows.push(row("hedera.account", acct, "ok", `The verified wallet's agent() is this account (${short(w.agent)}).`));
    else rows.push(row("hedera.account", acct, "bad", `wallet.agent() is ${short(w?.ok ? w.agent : "")}, this account is ${short(f.account.evm)}.`));
  }

  // hedera.wallet: runtime code must be GuardrailWallet's (same build as this panel's deployment).
  if (!wal) rows.push(missing("hedera.wallet"));
  else if (!ADDR.test(wal)) rows.push(row("hedera.wallet", wal, "bad", "Not an EVM address."));
  else if (!w) rows.push(row("hedera.wallet", wal, "wait", "Reading the wallet code..."));
  else if (!w.ok) rows.push(row("hedera.wallet", wal, "bad", `Wallet unreadable on Hedera testnet (${w.error}).`));
  else if (w.code !== "match") rows.push(row("hedera.wallet", wal, "bad", "Contract code differs from GuardrailWallet: not an authentic Guardrail Wallet."));
  else rows.push(row("hedera.wallet", wal, "ok", `Authentic GuardrailWallet code on Hedera testnet, agent() ${short(w.agent)}.`));
  if (ADDR.test(wal) && f.panelWallet && !eq(wal, f.panelWallet))
    rows.push(row("deployment", wal, "warn", `Different wallet than this panel's deployment (${short(f.panelWallet)}). The other cards show that one.`));

  // hedera.hcsTopic: recent messages paid by hedera.account.
  const topic = get("hedera.hcsTopic");
  const t = f.topic;
  if (!topic) rows.push(missing("hedera.hcsTopic"));
  else if (!HEDERA_ID.test(topic)) rows.push(row("hedera.hcsTopic", topic, "bad", "Not a Hedera topic ID (0.0.x)."));
  else if (!t) rows.push(row("hedera.hcsTopic", topic, "wait", "Reading the topic..."));
  else if (!t.ok) rows.push(row("hedera.hcsTopic", topic, "bad", t.error));
  else if (!t.payers.length) rows.push(row("hedera.hcsTopic", topic, "bad", "No messages on this topic."));
  else {
    const other = t.payers.find((p) => p !== acct);
    const age = t.newestMs !== undefined ? `, newest ${ago(nowMs - t.newestMs)}` : "";
    rows.push(
      other
        ? row("hedera.hcsTopic", topic, "bad", `A recent message was sent by ${other}, not hedera.account.`)
        : row("hedera.hcsTopic", topic, "ok", `Last ${t.payers.length} messages sent by ${acct}${age}.`),
    );
  }

  for (const k of ["policy.maxPerTx", "policy.dailyCap"] as const) rows.push(!get(k) ? missing(k) : (blocked(k, get(k)) ?? policyRow(k, get(k), f)));

  // status: written by the agent; must follow the verified wallet's paused().
  const status = get("status");
  if (!status) rows.push(missing("status"));
  else if (status !== "active" && status !== "paused") rows.push(row("status", status, "bad", "Expected `active` or `paused`."));
  else {
    const b = blocked("status", status);
    if (b) rows.push(b);
    else if (w?.ok && (status === "paused") === w.paused) rows.push(row("status", status, "ok", `The verified wallet's paused() is ${w.paused}.`));
    else rows.push(row("status", status, "bad", `Record says ${status}, the wallet is ${w?.ok && w.paused ? "paused" : "active"}.`));
  }

  // lastAction: written by the agent; the agent's tx to the verified wallet with the matching event and token.
  const last = get("lastAction");
  const la = parseLastAction(last);
  const tx = f.tx;
  if (!last || last === "none") rows.push(row("lastAction", last || "", "info", "No action recorded yet."));
  else if (!la) rows.push(row("lastAction", last, "bad", "Unreadable. Expected `repay 120 mUSDC @ 0x<tx hash>`."));
  else {
    const token = [...(parsePolicy(get("policy.maxPerTx")) ?? []), ...(parsePolicy(get("policy.dailyCap")) ?? [])].find((e) => e.symbol === la.symbol)?.token;
    const kind = ACTION_KIND[la.action];
    const b = blocked("lastAction", last);
    if (b) rows.push(b);
    else if (!tx) rows.push(row("lastAction", last, "wait", "Looking up the tx on Hedera testnet..."));
    else if (!tx.ok) rows.push(row("lastAction", last, "bad", tx.error));
    else if (!tx.success) rows.push(row("lastAction", last, "bad", "The tx reverted."));
    else if (!eq(tx.to, wal)) rows.push(row("lastAction", last, "bad", "The tx did not call hedera.wallet."));
    else if (!w?.ok || !eq(tx.from, w.agent)) rows.push(row("lastAction", last, "bad", "The tx was not sent by wallet.agent()."));
    else if (!token) rows.push(row("lastAction", last, "bad", `${la.symbol} is not a token in policy.*.`));
    else if (!tx.events.some((e) => e.kind === kind && eq(e.token, token))) rows.push(row("lastAction", last, "bad", `No ${kind} event for ${la.symbol} from the wallet in this tx.`));
    else rows.push(row("lastAction", last, "ok", `Agent tx to the verified wallet with a ${kind} event for ${la.symbol}.`));
  }

  for (const k of INFO_KEYS) if (get(k)) rows.push(row(k, get(k), "info", "Shown as published; not checked."));
  return rows;
}
