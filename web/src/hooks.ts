import { useCallback, useEffect, useRef, useState } from "react";
import { DEPLOY_BLOCK, MIRROR_URL, dep, errorText, publicClient, readSnapshot, type Snapshot } from "./chain.ts";
import { BORROW_TOPIC0, LIQUIDATION_TOPIC0, decodeMessage, decodePoolLog, eventKey, isConsensusTs, logWindows, type LogMsg, type PoolEvent } from "./lib.ts";

const CHAIN_POLL_MS = 8_000;
const TOPIC_POLL_MS = 4_000; // a new HCS message shows within ~4s + mirror lag (target <= 10s)
const HISTORY = 180; // HF points kept for the sparkline (~24 min at 8s)
const MAX_MESSAGES = 300;

/** Runs `fn` now and then every `ms` after each run finishes (no overlap). Returns a "run now" function. */
export function usePoll(fn: () => Promise<void>, ms: number) {
  const fnRef = useRef(fn);
  const kick = useRef<() => void>(() => {});
  useEffect(() => {
    fnRef.current = fn;
  });
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gen = 0;
    const run = async () => {
      clearTimeout(timer);
      const mine = ++gen;
      await fnRef.current();
      // Only the newest run re-arms the timer, so a refresh() during a poll never starts a second loop.
      if (alive && mine === gen) timer = setTimeout(run, ms);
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
  const seq = useRef({ sent: 0, applied: 0 });
  const refresh = usePoll(async () => {
    const id = ++seq.current.sent;
    try {
      const snap = await readSnapshot();
      if (id < seq.current.applied) return; // a newer read already landed (refresh() overlapped a poll)
      seq.current.applied = id;
      const t = Date.now();
      setState((s) => ({ snap, at: t, history: [...s.history, { t, hf: snap.hf }].slice(-HISTORY) }));
    } catch (e) {
      if (id < seq.current.applied) return;
      setState((s) => ({ ...s, error: errorText(e) }));
    }
  }, CHAIN_POLL_MS);
  return { ...state, refresh };
}

export type TopicMsg = { topic: string; seq: number; consensus: string; msg: LogMsg | null; raw: string; live: boolean };
type MirrorPage = { messages?: { sequence_number: number; consensus_timestamp: unknown; message: string }[] };

/**
 * Polls a topic on the mirror node, newest first. First load takes the latest 50; later polls ask only for
 * sequence numbers after the newest seen. `live` marks messages that arrived after the first load (for toasts).
 */
export function useTopic(topic: string | undefined) {
  const [msgs, setMsgs] = useState<TopicMsg[]>([]);
  const [error, setError] = useState<string>();
  const [at, setAt] = useState<number>();
  const last = useRef<{ topic: string; seq: number } | undefined>(undefined);
  usePoll(async () => {
    if (!topic) return;
    const first = last.current?.topic !== topic; // new topic: start over
    const q = first ? "order=desc&limit=50" : `order=asc&limit=100&sequencenumber=gte:${last.current!.seq + 1}`; // mirror rejects gt:0 (HTTP 400)
    try {
      const res = await fetch(`${MIRROR_URL}/api/v1/topics/${topic}/messages?${q}`);
      if (res.status === 404) throw new Error("topic not found");
      if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`);
      const page = (await res.json()) as MirrorPage;
      const fresh = (page.messages ?? [])
        .flatMap((m): TopicMsg[] =>
          Number.isSafeInteger(m.sequence_number) && typeof m.message === "string" && isConsensusTs(m.consensus_timestamp)
            ? [{ topic, seq: m.sequence_number, consensus: m.consensus_timestamp, live: !first, ...decodeMessage(m.message) }]
            : [],
        );
      const prev = first ? 0 : last.current!.seq;
      last.current = { topic, seq: Math.max(prev, ...fresh.map((m) => m.seq)) };
      setMsgs((old) => {
        const keep = first ? [] : old;
        const seen = new Set(keep.map((m) => m.seq));
        return [...fresh.filter((m) => !seen.has(m.seq)), ...keep].sort((a, b) => b.seq - a.seq).slice(0, MAX_MESSAGES);
      });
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

/**
 * Time (ms) of the block that deployed the current wallet. The topic outlives redeploys, so older messages are about
 * a previous wallet. Retries every 30s until the relay answers; undefined until then (nothing is flagged).
 */
export function useDeployTime() {
  const [at, setAt] = useState<number>();
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      publicClient.getBlock({ blockNumber: DEPLOY_BLOCK }).then(
        (b) => alive && setAt(Number(b.timestamp) * 1000),
        () => {
          if (alive) timer = setTimeout(load, 30_000);
        },
      );
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);
  return at;
}

const LIQ_POLL_MS = 15_000; // liquidations are rare; slower than the topic feed
const MAX_LOG_PAGES = 10; // per 7-day window, 100 logs per page

export type PoolEventsState = { events: PoolEvent[]; error?: string; at?: number; truncated?: boolean };

/**
 * Pool LiquidationCall + Borrow logs since the wallet's deploy block, from the mirror node contract logs (Borrow marks
 * a position rebuilt by `seed`, see `liquidationsFor`). Topic filters need a timestamp range of at most 7 days, so the
 * range is split into windows. Waits for `deployedAt`.
 */
export function useLiquidations(deployedAt: number | undefined) {
  const [state, setState] = useState<PoolEventsState>({ events: [] });
  const seq = useRef({ sent: 0, applied: 0 });
  const refresh = usePoll(async () => {
    if (deployedAt === undefined) return;
    const id = ++seq.current.sent;
    try {
      const events = new Map<string, PoolEvent>(); // windows overlap by one second: dedupe by tx + log index
      let truncated = false;
      // Newest window first, newest log first: if the page cap is hit, the oldest events are the ones dropped.
      for (const [from, to] of logWindows(deployedAt / 1000, Date.now() / 1000).reverse()) {
        let url: string | undefined = `${MIRROR_URL}/api/v1/contracts/${dep.pool}/results/logs?topic0=${LIQUIDATION_TOPIC0}&topic0=${BORROW_TOPIC0}&timestamp=gte:${from}&timestamp=lte:${to}&order=desc&limit=100`;
        for (let page = 0; url; page++) {
          if (page === MAX_LOG_PAGES) {
            truncated = true;
            break;
          }
          const res = await fetch(url);
          if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`);
          const body = (await res.json()) as { logs?: unknown[]; links?: { next?: unknown } };
          for (const l of body.logs ?? []) {
            const e = decodePoolLog(l);
            if (e) events.set(eventKey(e), e);
          }
          const next = body.links?.next;
          url = typeof next === "string" && next.startsWith("/api/v1/") ? `${MIRROR_URL}${next}` : undefined;
        }
      }
      if (id < seq.current.applied) return; // a newer refresh() already landed
      seq.current.applied = id;
      setState({ events: [...events.values()], at: Date.now(), truncated });
    } catch (e) {
      if (id < seq.current.applied) return;
      setState((s) => ({ ...s, error: e instanceof Error ? e.message : "mirror node error" }));
    }
  }, LIQ_POLL_MS);
  // deployedAt arrives after the first poll: fetch right away instead of waiting a full interval.
  useEffect(() => {
    if (deployedAt !== undefined) refresh();
  }, [deployedAt, refresh]);
  return { ...state, refresh };
}
