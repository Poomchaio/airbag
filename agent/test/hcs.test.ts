import assert from "node:assert/strict";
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

test("reasoning is capped at 300 chars", () => {
  assert.equal(JSON.parse(encodeMsg({ ...base, reasoning: "r".repeat(400) })).reasoning.length, 300);
});

test("message that cannot fit throws instead of chunking", () => {
  assert.throws(() => encodeMsg({ ...base, signals: Array(100).fill("s".repeat(40)) }));
});

test("reasoningHash matches the stored reasoning file", () => {
  const dir = mkdtempSync(`${tmpdir()}/airbag-`);
  const hash = storeReasoning({ proposal: { action: "hold" }, raw: "{...}" }, dir);
  assert.equal(sha256(readFileSync(`${dir}/${hash}.json`, "utf8")), hash);
});
