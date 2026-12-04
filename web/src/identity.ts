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
  wallet: Fact<{ agent: string; paused: boolean }>;
  account: Fact<{ evm: string }>; // mirror node: EVM address of hedera.account
  topic: Fact<{ payers: string[]; newestMs?: number }>; // payers of the newest messages
  tokens: Record<string, TokenFact>; // by lowercase token address
  tx: Fact<{ success: boolean; from: string; to: string | null; kinds: string[] }>; // lastAction tx receipt
};
export type RowState = "ok" | "bad" | "info" | "wait";
export type Row = { key: string; value: string; state: RowState; reason: string };

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HEDERA_ID = /^0\.0\.\d+$/; // same rule as lib.ts isTopicId
const eq = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a);
export const ACTION_KIND: Record<string, string> = { repay: "REPAY", supply_collateral: "SUPPLY", swap_to_stable: "DELEVERAGE" };

export type PolicyEntry = { amount: string; symbol: string; token: string };
/** `500 mUSDC@0x9091..., 1 mWETH@0x63c6...` -> entries; null when any part does not parse. */
export function parsePolicy(v: string): PolicyEntry[] | null {
  const parts = v.split(",").map((p) => p.trim()).filter(Boolean);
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
  if (!entries) return row(key, v, "bad", "Unreadable. Expected `500 mUSDC@0x<token>` entries, comma separated.");
  const field = key === "policy.maxPerTx" ? "maxPerTx" : "dailyCap";
  const bad: string[] = [];
  for (const e of entries) {
    const t = f.tokens[e.token.toLowerCase()];
    if (!t) return row(key, v, "wait", "Reading the wallet...");
    if (!t.ok) bad.push(`${e.symbol}: ${t.error}`);
    else if (t.symbol !== e.symbol) bad.push(`${short(e.token)} is ${t.symbol}, not ${e.symbol}`);
    else if (Number(t[field]) !== Number(e.amount)) bad.push(`${e.symbol}: record ${e.amount}, wallet ${t[field]}`);
  }
  return bad.length
    ? row(key, v, "bad", bad.join("; "))
    : row(key, v, "ok", `Matches wallet.policy(${entries.map((e) => e.symbol).join(", ")}).${field}`);
}

/** One row per verified key (green / red with the reason), then the shown-only records that are set. */
export function checkIdentity(r: Records, f: Facts, nowMs = Date.now()): Row[] {
  const rows: Row[] = [];
  const get = (k: string) => (r[k] ?? "").trim();
  const missing = (k: string) => row(k, "", "bad", "Record not set.");
  const w = f.wallet;

  // hedera.account: the Hedera account the wallet trusts as its agent.
  const acct = get("hedera.account");
  if (!acct) rows.push(missing("hedera.account"));
  else if (!HEDERA_ID.test(acct)) rows.push(row("hedera.account", acct, "bad", "Not a Hedera account ID (0.0.x)."));
  else if (!f.account || !w) rows.push(row("hedera.account", acct, "wait", "Checking the mirror node and the wallet..."));
  else if (!f.account.ok) rows.push(row("hedera.account", acct, "bad", f.account.error));
  else if (!w.ok) rows.push(row("hedera.account", acct, "bad", "Cannot compare: the wallet in hedera.wallet is unreadable."));
  else if (eq(f.account.evm, w.agent)) rows.push(row("hedera.account", acct, "ok", `wallet.agent() is this account (${short(w.agent)}).`));
  else rows.push(row("hedera.account", acct, "bad", `wallet.agent() is ${short(w.agent)}, this account is ${short(f.account.evm)}.`));

  // hedera.wallet: a Guardrail Wallet answers agent() / paused().
  const wal = get("hedera.wallet");
  if (!wal) rows.push(missing("hedera.wallet"));
  else if (!ADDR.test(wal)) rows.push(row("hedera.wallet", wal, "bad", "Not an EVM address."));
  else if (!w) rows.push(row("hedera.wallet", wal, "wait", "Reading the wallet..."));
  else if (!w.ok) rows.push(row("hedera.wallet", wal, "bad", `No Guardrail Wallet at this address on Hedera testnet (${w.error}).`));
  else rows.push(row("hedera.wallet", wal, "ok", `Guardrail Wallet found on Hedera testnet, agent() ${short(w.agent)}.`));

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

  for (const k of ["policy.maxPerTx", "policy.dailyCap"] as const) rows.push(get(k) ? policyRow(k, get(k), f) : missing(k));

  // status: written by the agent; must follow wallet.paused().
  const status = get("status");
  if (!status) rows.push(missing("status"));
  else if (status !== "active" && status !== "paused") rows.push(row("status", status, "bad", "Expected `active` or `paused`."));
  else if (!w) rows.push(row("status", status, "wait", "Reading the wallet..."));
  else if (!w.ok) rows.push(row("status", status, "bad", "Cannot compare: the wallet is unreadable."));
  else if ((status === "paused") === w.paused) rows.push(row("status", status, "ok", `wallet.paused() is ${w.paused}.`));
  else rows.push(row("status", status, "bad", `Record says ${status}, the wallet is ${w.paused ? "paused" : "active"}.`));

  // lastAction: written by the agent; the tx must be the agent's call to this wallet with the matching event.
  const last = get("lastAction");
  const la = parseLastAction(last);
  const tx = f.tx;
  if (!last || last === "none") rows.push(row("lastAction", last || "", "info", "No action recorded yet."));
  else if (!la) rows.push(row("lastAction", last, "bad", "Unreadable. Expected `repay 120 mUSDC @ 0x<tx hash>`."));
  else if (!tx || !w) rows.push(row("lastAction", last, "wait", "Looking up the tx on Hedera testnet..."));
  else if (!tx.ok) rows.push(row("lastAction", last, "bad", tx.error));
  else if (!tx.success) rows.push(row("lastAction", last, "bad", "The tx reverted."));
  else if (!eq(tx.to, wal)) rows.push(row("lastAction", last, "bad", "The tx did not call hedera.wallet."));
  else if (!w.ok || !eq(tx.from, w.agent)) rows.push(row("lastAction", last, "bad", "The tx was not sent by wallet.agent()."));
  else if (!tx.kinds.includes(ACTION_KIND[la.action])) rows.push(row("lastAction", last, "bad", `No ${ACTION_KIND[la.action]} event from the wallet in this tx.`));
  else rows.push(row("lastAction", last, "ok", `Agent tx to the wallet with a ${ACTION_KIND[la.action]} event.`));

  for (const k of INFO_KEYS) if (get(k)) rows.push(row(k, get(k), "info", "Shown as published; not checked."));
  return rows;
}

