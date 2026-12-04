import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileTail, readMirror, type Cursor } from "../src/sources.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const line = (seq: number, ts = new Date(NOW).toISOString()) => JSON.stringify({ v: 1, type: "proposal", ts, seq, reasoning: "é ✓" }) + "\n";
const b64 = (seq: number) => Buffer.from(line(seq)).toString("base64");

/** Fake mirror node: pages of sequence numbers; `fail` = page index that answers HTTP 500. */
function mirror(pages: number[][], fail?: number) {
  const urls: string[] = [];
  const fetchFn = (async (url: string) => {
    urls.push(url);
    const i = urls.length - 1;
    if (i === fail) return new Response("busy", { status: 500 });
    const page = pages[i] ?? [];
    return Response.json({ messages: page.map((s) => ({ sequence_number: s, message: b64(s) })), links: { next: i + 1 < pages.length ? "/next" : null } });
  }) as unknown as typeof fetch;
  return { urls, fetchFn };
}
const opts = { mirrorUrl: "https://mirror.test", topicId: "0.0.1", sinceMs: NOW - 60_000 };
const seqs = (got: unknown[]) => got.map((m) => (m as { seq: number }).seq);

test("mirror: first start by consensus timestamp, then by sequence number, across pages", async () => {
  const c: Cursor = { chainId: 296, fileOffset: 0 };
  const { urls, fetchFn } = mirror([[1, 2], [3]]);
  const got: unknown[] = [];
  await readMirror(c, opts, (m) => got.push(m), fetchFn);
  assert.deepEqual(seqs(got), [1, 2, 3]);
  assert.equal(c.seq, 3);
  assert.match(urls[0], /timestamp=gt:1796385540\.000000000$/);
  assert.match(urls[1], /sequencenumber=gt:2$/);
});

test("mirror: a failing later page keeps what was handled and resumes after it", async () => {
  const c: Cursor = { chainId: 296, fileOffset: 0, seq: 10 };
  const { fetchFn } = mirror([[11, 12], []], 1);
  const got: unknown[] = [];
  await assert.rejects(readMirror(c, opts, (m) => got.push(m), fetchFn), /HTTP 500/);
  assert.deepEqual(seqs(got), [11, 12], "page 1 was handled, not dropped");
  assert.equal(c.seq, 12, "cursor past page 1 only");
});

test("mirror: a handler error leaves the cursor on the failing message", async () => {
  const c: Cursor = { chainId: 296, fileOffset: 0, seq: 0 };
  const { fetchFn } = mirror([[1, 2, 3]]);
  await assert.rejects(readMirror(c, opts, (m) => { if ((m as { seq: number }).seq === 2) throw new Error("disk full"); }, fetchFn), /disk full/);
  assert.equal(c.seq, 1);
});

test("file tail: partial lines wait, UTF-8 survives, handler errors retry, long garbage is skipped, new file re-read", () => {
  const dir = mkdtempSync(`${tmpdir()}/wd-`);
  const path = `${dir}/hcs-local.jsonl`;
  const old = line(0, new Date(NOW - 3_600_000).toISOString()); // an hour old: before the first-start lookback
  writeFileSync(path, old + line(1));
  const c: Cursor = { chainId: 31337, fileOffset: 0 };
  const tail = fileTail(path, c, NOW - 60_000);
  const got: unknown[] = [];
  const on = (m: unknown) => got.push(m);
  tail(on);
  assert.deepEqual(seqs(got), [1], "first start: old line skipped");
  assert.equal((got[0] as { reasoning: string }).reasoning, "é ✓");

  const l2 = line(2);
  appendFileSync(path, l2.slice(0, 20)); // half a line
  tail(on);
  assert.deepEqual(seqs(got), [1]);
  appendFileSync(path, l2.slice(20) + line(3));
  assert.throws(() => tail((m) => { if ((m as { seq: number }).seq === 3) throw new Error("boom"); on(m); }), /boom/);
  assert.deepEqual(seqs(got), [1, 2]);
  tail(on);
  assert.deepEqual(seqs(got), [1, 2, 3], "line 3 retried after the handler error, line 2 not repeated");

  appendFileSync(path, "x".repeat(5000)); // unterminated garbage > 4 KB
  tail(on);
  appendFileSync(path, "yyy\n" + line(4));
  tail(on);
  assert.deepEqual(seqs(got), [1, 2, 3, 4], "garbage dropped up to its newline");

  renameSync(path, `${path}.old`);
  writeFileSync(path, old + line(5)); // replaced (new inode): read from the top, no lookback filter any more
  tail(on);
  assert.deepEqual(seqs(got), [1, 2, 3, 4, 0, 5]);
});
