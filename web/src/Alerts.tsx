import { useEffect, useRef, useState } from "react";
import type { TopicMsg } from "./hooks.ts";
import { LOG_TYPE_LABEL, splitLogText } from "./lib.ts";
import { Row } from "./Feed.tsx";

const ALERT_TYPES = new Set(["alert", "pause", "blocked"]);
const TOAST_MS = 10_000;
export const isAlert = (m: TopicMsg) => ALERT_TYPES.has(m.msg?.type ?? "");

/** Alert list (agent + watchdog topics) plus toasts for alerts that arrive while the page is open. */
export function Alerts({ alerts, now }: { alerts: TopicMsg[]; now: number }) {
  return (
    <section className="card" aria-labelledby="alerts-h">
      <h2 id="alerts-h">Alerts</h2>
      {alerts.length === 0 ? <p className="muted">No alerts, pauses or blocked actions in the recent log.</p> : null}
      <ol className="msgs">
        {alerts.slice(0, 20).map((m) => (
          <Row key={`${m.topic}-${m.seq}`} m={m} now={now} />
        ))}
      </ol>
    </section>
  );
}

export function Toasts({ alerts }: { alerts: TopicMsg[] }) {
  const [toasts, setToasts] = useState<TopicMsg[]>([]);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    const fresh = alerts.filter((m) => m.live && !seen.current.has(`${m.topic}-${m.seq}`));
    if (!fresh.length) return;
    fresh.forEach((m) => seen.current.add(`${m.topic}-${m.seq}`));
    setToasts((t) => [...fresh, ...t].slice(0, 4));
  }, [alerts]);
  const dismiss = (m: TopicMsg) => setToasts((t) => t.filter((x) => x !== m));
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((m) => (
        <Toast key={`${m.topic}-${m.seq}`} m={m} onDismiss={() => dismiss(m)} />
      ))}
    </div>
  );
}

function Toast({ m, onDismiss }: { m: TopicMsg; onDismiss: () => void }) {
  const dismissRef = useRef(onDismiss);
  useEffect(() => {
    dismissRef.current = onDismiss;
  });
  useEffect(() => {
    const id = setTimeout(() => dismissRef.current(), TOAST_MS);
    return () => clearTimeout(id);
  }, []);
  const type = m.msg?.type ?? "alert";
  const raw = (m.msg?.detail ?? m.msg?.reasoning ?? "").slice(0, 220);
  const parts = splitLogText(raw);
  return (
    <div className={`toast t-${type}`}>
      <div>
        <strong>
          {LOG_TYPE_LABEL[type] ?? type}
          {parts.tag ? ` · ${parts.tag}` : ""}
          {parts.title ? ` · ${parts.title}` : ""}
          {m.msg?.action ? ` · ${m.msg.action}` : ""}
        </strong>
        {parts.body ? <p className="small">{parts.body}</p> : null}
      </div>
      <button type="button" className="btn ghost" aria-label="Dismiss alert" onClick={onDismiss}>
        ×
      </button>
    </div>
  );
}
