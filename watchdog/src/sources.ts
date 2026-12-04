// Agent decision-stream readers for the Watchdog. Each calls onMsg per message and advances the cursor only past
// messages already handled, so a failure (mirror page, handler) retries from the first unhandled message next poll.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { Saved } from "./rules.ts";

/**
 * Persisted in watchdog/data/cursor.json: where to resume after a restart, plus the state a restart must not lose
 * (a pause not yet landed, the action-rate window, the last rescue action's block time).
 */
export type Cursor = {
  chainId: number;
  wallet?: string; // the cursor and saved state belong to this wallet only
  topic?: string;
  seq?: number;
  fileIno?: number;
  fileOffset: number;
  block?: string;
} & Saved;

const parse = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined; // one bad line is skipped, never fatal
  }
};
const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Mirror node (HCS). Without a sequence cursor (first start) it starts at consensus time `sinceMs` (the agent's own
 * `ts` field could be backdated); then by sequence number. At most 10 pages per call.
 */
export async function readMirror(c: Cursor, o: { mirrorUrl: string; topicId: string; sinceMs: number }, onMsg: (m: unknown) => void, fetchFn: typeof fetch = fetch) {
  const base = `/api/v1/topics/${o.topicId}/messages?order=asc&limit=100`;
  for (let page = 0; page < 10; page++) {
    const query = c.seq !== undefined ? `${base}&sequencenumber=gt:${c.seq}` : `${base}&timestamp=gt:${(o.sinceMs / 1000).toFixed(9)}`;
    const res = await fetchFn(o.mirrorUrl + query, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`); // 429 / 5xx: retried next poll from the same cursor
    const body = (await res.json()) as { messages?: { sequence_number: number; message: string }[]; links?: { next?: string | null } };
    for (const m of body.messages ?? []) {
      onMsg(parse(Buffer.from(m.message, "base64").toString("utf8")));
      c.seq = m.sequence_number; // only after the message was handled
    }
    if (!body.links?.next || !body.messages?.length) return;
  }
}

const MAX_READ = 1 << 20; // bytes per poll
const MAX_LINE = 4096; // agent lines are < 1.1 KB; a longer unterminated line is garbage and is skipped

/**
 * Tail of the agent's local log (anvil). On a first start (no file in the cursor) the lines already in the file are
 * judged only when their `ts` >= cutoffMs, so an old `blocked` from an earlier run does not pause now. A replaced
 * (new inode) or truncated file is read from the top.
 */
export function fileTail(path: string, c: Cursor, cutoffMs: number) {
  let skipToNewline = false;
  let firstStartEnd = -1; // the lookback filter applies to bytes before this offset
  const firstStart = c.fileIno === undefined;
  return (onMsg: (m: unknown) => void) => {
    let stat;
    try {
      stat = statSync(path);
    } catch {
      return; // the agent has not logged yet
    }
    if (c.fileIno !== stat.ino || stat.size < c.fileOffset) {
      firstStartEnd = firstStart && c.fileIno === undefined ? stat.size : -1; // a later new file is all new
      [c.fileIno, c.fileOffset, skipToNewline] = [stat.ino, 0, false];
    }
    const len = Math.min(stat.size - c.fileOffset, MAX_READ);
    if (len <= 0) return;
    const buf = Buffer.alloc(len);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buf, 0, len, c.fileOffset);
    } finally {
      closeSync(fd);
    }
    let pos = 0;
    if (skipToNewline) {
      const nl = buf.indexOf(10);
      if (nl < 0) return void (c.fileOffset += len);
      [pos, skipToNewline] = [nl + 1, false];
      c.fileOffset += pos;
    }
    // Split on the 0x0A byte: it never occurs inside a multi-byte UTF-8 sequence, so each line decodes whole.
    for (let nl = buf.indexOf(10, pos); nl >= 0; nl = buf.indexOf(10, pos)) {
      const m = parse(buf.toString("utf8", pos, nl));
      const old = c.fileOffset < firstStartEnd && !(Date.parse(str((m as { ts?: unknown })?.ts)) >= cutoffMs);
      if (!old) onMsg(m); // throws -> the offset stays on this line
      c.fileOffset += nl + 1 - pos;
      pos = nl + 1;
    }
    if (len - pos > MAX_LINE) [c.fileOffset, skipToNewline] = [c.fileOffset + len - pos, true];
  };
}
