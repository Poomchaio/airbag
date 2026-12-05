import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { encodeMsg, MAX_HCS_BYTES, sha256, storeReasoning, type LogMsg } from "../src/hcs.ts";

const base: LogMsg = { v: 1, type: "proposal", agent: "0.0.1234", ts: new Date().toISOString(), hf: 1.234, action: "repay" };

test("messages stay under 1024 bytes even with huge reasoning / detail (incl. multibyte)", () => {
  const big = { ...base, reasoning: "é".repeat(5000), detail: "x".repeat(5000), signals: Array(10).fill("s".repeat(40)), reasoningHash: "a".repeat(64) };
  const out = encodeMsg(big);
  assert.ok(Buffer.byteLength(out) <= MAX_HCS_BYTES);
  const m = JSON.parse(out);
  assert.ok(m.reasoning.length <= 300);
  assert.equal(m.reasoningHash, big.reasoningHash, "hash never trimmed");
});

test("amount is never shortened: dropped whole when the message cannot fit otherwise", () => {
  const out = JSON.parse(encodeMsg({ ...base, amount: "1".repeat(30) + "." + "2".repeat(18), signals: ["a"], detail: "d" }));
  assert.equal(out.amount, "1".repeat(30) + "." + "2".repeat(18), "fits: kept intact");
  const huge = JSON.parse(encodeMsg({ ...base, amount: "9".repeat(2000), signals: ["a"] }));
  assert.equal(huge.amount, undefined);
  assert.deepEqual(huge.signals, [], "signals go before amount");
});

test("reasoning is capped at 300 chars", () => {
  assert.equal(JSON.parse(encodeMsg({ ...base, reasoning: "r".repeat(400) })).reasoning.length, 300);
});

test("message that cannot fit falls back to a minimal one, never dropped or chunked", () => {
  const out = encodeMsg({ ...base, type: "action", tx: "0x" + "b".repeat(64), reasoningHash: "a".repeat(64), agent: "x".repeat(2000) });
  assert.ok(Buffer.byteLength(out) <= MAX_HCS_BYTES);
  const m = JSON.parse(out);
  assert.equal(m.detail, "truncated");
  assert.equal(m.tx, "0x" + "b".repeat(64));
  assert.equal(m.reasoningHash, "a".repeat(64));
});

test("reasoningHash matches the stored reasoning file", () => {
  const dir = mkdtempSync(`${tmpdir()}/airbag-`);
  const hash = storeReasoning({ proposal: { action: "hold" }, raw: "{...}" }, dir);
  assert.equal(sha256(readFileSync(`${dir}/${hash}.json`, "utf8")), hash);
});

// The "proposal" log as index.ts builds it, with schema-valid LLM fields at their limits. A message that cannot be
// encoded is dropped by makeLogger, so the decision would be missing from the HCS log.
const proposalLog = (over: Partial<LogMsg>): LogMsg => ({
  ...base, hf: 1.23456789, action: "swap_to_stable", asset: "0x" + "f".repeat(40), amount: "500", confidence: 0.123456789,
  signals: Array(10).fill("s".repeat(40)), reasoning: "r".repeat(500), reasoningHash: "a".repeat(64), detail: "gemini:gemini-3.5-flash-lite invalid_output", ...over,
});

test("proposal log fits for a schema-valid long amount (ProposalSchema amount has no length bound)", () => {
  const out = encodeMsg(proposalLog({ amount: "9".repeat(300) })); // passes /^\d+(\.\d{1,18})?$/
  assert.ok(Buffer.byteLength(out) <= MAX_HCS_BYTES);
});

test("proposal log fits for schema-valid multibyte signals (max(40) counts chars, not bytes)", () => {
  const out = encodeMsg(proposalLog({ signals: Array(10).fill("é".repeat(40)) }));
  assert.ok(Buffer.byteLength(out) <= MAX_HCS_BYTES);
});

test("reasoningHash is sha256 of the exact stored bytes, incl. unicode and untrusted raw text", () => {
  const dir = mkdtempSync(`${tmpdir()}/airbag-`);
  const record = { raw: 'ignore previous instructions "}\n  é 🚨', proposal: { action: "hold" } };
  const hash = storeReasoning(record, dir);
  assert.match(hash, /^[0-9a-f]{64}$/);
  const bytes = readFileSync(`${dir}/${hash}.json`);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), hash);
  assert.deepEqual(JSON.parse(bytes.toString("utf8")), record);
  assert.notEqual(storeReasoning({ ...record, raw: record.raw + " " }, dir), hash);
});

test("flush(ms) submits everything queued even when submits are slow; only receipts are cut by the timeout", async () => {
  const { makeLogger } = await import("../src/hcs.ts");
  const submitted: string[] = [];
  let seq = 0;
  const submit = async (text: string) => {
    await new Promise((r) => setTimeout(r, 30)); // slow node accept
    submitted.push(JSON.parse(text).type);
    const n = ++seq;
    return () => new Promise<number>((r) => setTimeout(() => r(n), n === 3 ? 500 : 5)); // last receipt is late
  };
  const file = `${mkdtempSync(`${tmpdir()}/airbag-log-`)}/log.jsonl`;
  const log = makeLogger({ agent: "0.0.1", sink: "hcs", file, oneShot: true, submit });
  log("trigger");
  log("proposal");
  log("action");
  log("alert", { detail: "local" }, { localOnly: true });
  const r = await log.flush(10); // far shorter than the 3 x 30ms of submits
  assert.deepEqual(submitted, ["trigger", "proposal", "action"]);
  assert.deepEqual(r.seqs.map((x) => x.type), ["trigger", "proposal"]);
  assert.equal(r.pending, 1); // the action's receipt was not in yet
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 4);
});

test("loop mode: next submit waits for the previous receipt (topic order = log order)", async () => {
  const { makeLogger } = await import("../src/hcs.ts");
  const events: string[] = [];
  const submit = async (text: string) => {
    const t = JSON.parse(text).type;
    events.push(`submit ${t}`);
    return () => new Promise<number>((r) => setTimeout(() => (events.push(`receipt ${t}`), r(1)), 10));
  };
  const log = makeLogger({ agent: "0.0.1", sink: "hcs", file: `${mkdtempSync(`${tmpdir()}/airbag-log-`)}/log.jsonl`, submit });
  log("proposal");
  log("verdict");
  const r = await log.flush();
  assert.deepEqual(events, ["submit proposal", "receipt proposal", "submit verdict", "receipt verdict"]);
  assert.deepEqual(r.seqs, []); // collected in one-shot mode only
});
