// F4 decision log: one HCS topic, a `type` field per message. Messages stay < 1024 bytes (one HCS chunk);
// full reasoning is stored locally under data/reasoning/<sha256>.json and referenced by reasoningHash,
// so anyone holding the file can prove it matches what was logged onchain.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AccountId, Client, PrivateKey, TopicMessageSubmitTransaction } from "@hashgraph/sdk";
import { BaseError, ContractFunctionRevertedError } from "viem";
import { DATA_DIR } from "./config.ts";

export const MAX_HCS_BYTES = 1024;

export type LogType = "trigger" | "proposal" | "verdict" | "action" | "blocked" | "alert" | "payment" | "pause" | "heartbeat";

export type LogFields = {
  hf?: number;
  action?: string;
  amount?: string;
  asset?: string;
  confidence?: number;
  reasoningHash?: string;
  reasoning?: string;
  signals?: string[];
  detail?: string; // trigger reasons, verdict ("approved" / "rejected: ..."), revert reason, alert kind
  tx?: string;
};

export type LogMsg = { v: 1; type: LogType; agent: string; ts: string } & LogFields;

export const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Writes the full reasoning record; returns its sha256 (the file name and the HCS reasoningHash). */
export function storeReasoning(record: unknown, dir = `${DATA_DIR}/reasoning`): string {
  const text = JSON.stringify(record, null, 2);
  const hash = sha256(text);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${hash}.json`, text);
  return hash;
}

/**
 * JSON-encodes a message under MAX_HCS_BYTES. Never fails, so no decision is ever missing from the log:
 * reasoning is capped at 300 chars; then reasoning and detail are trimmed, signals dropped, and amount removed
 * (never shortened: a cut number would read as a different amount) until it fits;
 * as a last resort only {v, type, agent, ts, reasoningHash, tx, detail: "truncated"} is sent (the hash still
 * points at the full record).
 */
export function encodeMsg(msg: LogMsg): string {
  const m = { ...msg };
  const fits = () => Buffer.byteLength(JSON.stringify(m)) <= MAX_HCS_BYTES;
  if (m.reasoning) m.reasoning = m.reasoning.slice(0, 300);
  for (const field of ["reasoning", "detail"] as const) {
    while (!fits() && m[field]) m[field] = m[field]!.slice(0, Math.floor(m[field]!.length * 0.8));
  }
  while (!fits() && m.signals?.length) m.signals = m.signals.slice(0, -1);
  if (!fits()) delete m.amount;
  if (fits()) return JSON.stringify(m);
  const { v, type, agent, ts, reasoningHash, tx } = msg;
  return JSON.stringify({ v, type, agent: agent.slice(0, 100), ts, reasoningHash, tx: tx?.slice(0, 100), detail: "truncated" });
}

/** Error text safe for the public HCS log: decoded revert name + viem's short message, URLs (may embed RPC keys) redacted. */
export const safeErr = (e: unknown) => {
  console.error(e); // full error to stdout only
  const err = e as { shortMessage?: string; message?: string };
  const rev = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  const revName = rev instanceof ContractFunctionRevertedError ? rev.data?.errorName : undefined;
  // viem errors: the one-line shortMessage (their full message carries request details and URLs).
  const text = `${revName ? `${revName}: ` : ""}${(err?.shortMessage ?? err?.message ?? "error").split("\n")[0]}`;
  return text.replace(/[a-z][\w+.-]*:\/\/\S+/gi, "<rpc>").slice(0, 300); // http(s), ws(s), ... URLs
};

/** `localOnly`: stdout + local file, never submitted to HCS (e.g. to bound topic fees). */
export type Logger = ((type: LogType, fields?: LogFields, opts?: { localOnly?: boolean }) => void) & {
  /**
   * Waits until every queued message is submitted (never cut short), then for the outstanding receipts (at most
   * `ms` when given), then closes the client. `seqs` (one-shot only) = confirmed sequence numbers; `pending` = not
   * confirmed in time.
   */
  flush: (ms?: number) => Promise<{ seqs: { type: LogType; seq: number }[]; pending: number }>;
};

/** Submits one message; resolves once a node accepted it, with a function that waits for its sequence number. */
export type Submit = (text: string) => Promise<() => Promise<number>>;

/** HCS submitter on testnet. `pin`: send every message to one node (random, re-picked once if it fails). */
function hederaSubmit(o: { topicId: string; accountId: string; key: string; pin: boolean }): { submit: Submit; close: () => void } {
  const client = Client.forTestnet().setOperator(o.accountId, PrivateKey.fromStringECDSA(o.key));
  const nodes = [...new Set(Object.values(client.network).map(String))];
  const pick = () => [AccountId.fromString(nodes[Math.floor(Math.random() * nodes.length)])];
  let node = o.pin ? pick() : undefined;
  const send = async (text: string) => {
    const tx = new TopicMessageSubmitTransaction().setTopicId(o.topicId).setMessage(text);
    return (node ? tx.setNodeAccountIds(node) : tx).execute(client);
  };
  return {
    submit: async (text) => {
      let resp;
      try {
        resp = await send(text);
      } catch (e) {
        if (!node) throw e;
        node = pick(); // pinned node failed: one retry on another node, later messages follow it (order kept)
        resp = await send(text);
      }
      return async () => Number((await resp.getReceipt(client)).topicSequenceNumber);
    },
    close: () => client.close(),
  };
}

/**
 * Every message goes to stdout and `file` (local mirror, default data/hcs-local.jsonl); with sink "hcs" it is also
 * submitted to the topic, in a serial queue so the caller never waits on consensus. A failed submit is reported and
 * never crashes the caller.
 * Loop (default): each message waits for its receipt before the next is submitted, so topic order = log order.
 * `oneShot` (one request, tight time budget): messages go to one pinned node in order (a node orders its own
 * submissions, so topic order still = log order) and receipts are awaited in parallel; sequence numbers are collected.
 */
export function makeLogger(opts: { agent: string; sink: "hcs" | "file"; topicId?: string; accountId?: string; key?: string; file?: string; oneShot?: boolean; submit?: Submit }): Logger {
  let hedera: { submit: Submit; close: () => void } | undefined;
  if (opts.sink === "hcs") {
    if (opts.submit) hedera = { submit: opts.submit, close: () => {} };
    else {
      if (!opts.topicId || !opts.accountId || !opts.key) throw new Error("HCS sink needs a topic id, a Hedera account id and its key");
      hedera = hederaSubmit({ topicId: opts.topicId, accountId: opts.accountId, key: opts.key, pin: !!opts.oneShot });
    }
  }
  const file = opts.file ?? `${DATA_DIR}/hcs-local.jsonl`;
  mkdirSync(dirname(file), { recursive: true });
  let queue = Promise.resolve();
  const receipts = new Set<Promise<void>>(); // one-shot: outstanding only, settled ones are removed
  const seqs: { type: LogType; seq: number }[] = []; // one-shot only (bounded by one request)
  let open = 0; // queued or submitted, receipt not yet in

  const log = (type: LogType, fields: LogFields = {}, o: { localOnly?: boolean } = {}) => {
    const text = encodeMsg({ v: 1, type, agent: opts.agent, ts: new Date().toISOString(), ...fields });
    console.log(`[${type}] ${text}`);
    appendFileSync(file, text + "\n");
    if (!hedera || o.localOnly) return;
    open++;
    const fail = (e: unknown) => console.error(`[hcs] submit failed for ${type}:`, (e as Error).message);
    const done = (seq: number) => {
      if (opts.oneShot) seqs.push({ type, seq });
      console.log(`[hcs] ${type} -> topic ${opts.topicId} seq ${seq}`);
    };
    queue = queue.then(async () => {
      let receipt: () => Promise<number>;
      try {
        receipt = await hedera!.submit(text);
      } catch (e) {
        open--;
        return fail(e);
      }
      const r = receipt().then(done, fail).finally(() => open--);
      if (!opts.oneShot) return r; // loop: next submit only after this one is confirmed
      const p: Promise<void> = r.finally(() => receipts.delete(p));
      receipts.add(p);
    });
  };
  return Object.assign(log, {
    flush: async (ms?: number) => {
      await queue; // every queued message is submitted, never cut short by the timeout
      let timer: NodeJS.Timeout | undefined;
      const all = Promise.all([...receipts]);
      await (ms === undefined ? all : Promise.race([all, new Promise((r) => (timer = setTimeout(r, ms)))]));
      clearTimeout(timer);
      const pending = open;
      hedera?.close();
      return { seqs: [...seqs].sort((a, b) => a.seq - b.seq), pending };
    },
  });
}
