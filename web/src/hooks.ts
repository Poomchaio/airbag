import { useCallback, useEffect, useRef, useState } from "react";
import { MIRROR_URL, errorText, readSnapshot, type Snapshot } from "./chain.ts";
import { decodeMessage, type LogMsg } from "./lib.ts";

const CHAIN_POLL_MS = 8_000;
const TOPIC_POLL_MS = 4_000; // a new HCS message shows within ~4s + mirror lag (target <= 10s)
const HISTORY = 180; // HF points kept for the sparkline (~24 min at 8s)
const MAX_MESSAGES = 300;

/** Runs `fn` now and then every `ms` after each run finishes (no overlap). Returns a "run now" function. */
function usePoll(fn: () => Promise<void>, ms: number) {
  const fnRef = useRef(fn);
  const kick = useRef<() => void>(() => {});
  useEffect(() => {
    fnRef.current = fn;
  });
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      clearTimeout(timer);
      await fnRef.current();
      if (alive) timer = setTimeout(run, ms);
    };
    kick.current = () => void run();
    void run();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [ms]);
  return useCallback(() => kick.current(), []);
}

export type HfPoint = { t: number; hf: number };
export type PositionState = { snap?: Snapshot; at?: number; error?: string; history: HfPoint[] };

/** Polls the wallet + pool. A failed read keeps the last good snapshot and sets `error` (UI shows "stale"). */
export function usePosition() {
  const [state, setState] = useState<PositionState>({ history: [] });
  const refresh = usePoll(async () => {
    try {
      const snap = await readSnapshot();
      const t = Date.now();
      setState((s) => ({ snap, at: t, history: [...s.history, { t, hf: snap.hf }].slice(-HISTORY) }));
    } catch (e) {
      setState((s) => ({ ...s, error: errorText(e) }));
    }
  }, CHAIN_POLL_MS);
  return { ...state, refresh };
}

export type TopicMsg = { topic: string; seq: number; consensus: string; msg: LogMsg | null; raw: string; live: boolean };
type MirrorPage = { messages?: { sequence_number: number; consensus_timestamp: string; message: string }[] };

/**
 * Polls a topic on the mirror node, newest first. First load takes the latest 50; later polls ask only for
 * sequence numbers after the newest seen. `live` marks messages that arrived after the first load (for toasts).
 */
export function useTopic(topic: string | undefined) {
  const [msgs, setMsgs] = useState<TopicMsg[]>([]);
  const [error, setError] = useState<string>();
  const [at, setAt] = useState<number>();
  const last = useRef<number | undefined>(undefined);
  usePoll(async () => {
    if (!topic) return;
    const first = last.current === undefined;
    const q = first ? "order=desc&limit=50" : `order=asc&limit=100&sequencenumber=gt:${last.current}`;
    try {
      const res = await fetch(`${MIRROR_URL}/api/v1/topics/${topic}/messages?${q}`);
      if (res.status === 404) throw new Error("topic not found");
      if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`);
      const page = (await res.json()) as MirrorPage;
      const fresh = (page.messages ?? [])
        .filter((m) => Number.isSafeInteger(m.sequence_number) && typeof m.message === "string")
        .map((m) => ({ topic, seq: m.sequence_number, consensus: String(m.consensus_timestamp), live: !first, ...decodeMessage(m.message) }));
      if (fresh.length) {
        last.current = Math.max(last.current ?? 0, ...fresh.map((m) => m.seq));
        setMsgs((old) => {
          const seen = new Set(old.map((m) => m.seq));
          return [...fresh.filter((m) => !seen.has(m.seq)), ...old].sort((a, b) => b.seq - a.seq).slice(0, MAX_MESSAGES);
        });
      } else if (first) {
        last.current = 0;
      }
      setError(undefined);
      setAt(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : "mirror node error");
    }
  }, TOPIC_POLL_MS);
  return { msgs, error, at };
}

/** Re-renders every `ms` so "x s ago" labels and staleness badges stay current. */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}
