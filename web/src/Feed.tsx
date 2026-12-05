import { useState } from "react";
import { HASHSCAN, tokenSymbol } from "./chain.ts";
import type { TopicMsg } from "./hooks.ts";
import { LOG_TYPE_LABEL, ago, consensusMs, fmtHf, isTxHash, splitLogText } from "./lib.ts";

const PAGE = 30;

/** Decision log. All message text is rendered as React text nodes (escaped): it can carry attacker-influenced strings. */
export function Feed({ msgs, error, now, topic, deployedAt }: { msgs: TopicMsg[]; error?: string; now: number; topic?: string; deployedAt?: number }) {
  const [shown, setShown] = useState(PAGE);
  return (
    <section className="card feed" aria-labelledby="feed-h">
      <div className="card-head">
        <h2 id="feed-h">Live decisions</h2>
        {topic ? (
          <a className="small" href={`${HASHSCAN}/topic/${topic}`} target="_blank" rel="noreferrer">
            Topic {topic}
          </a>
        ) : null}
      </div>
      {!topic ? <p className="muted">No HCS topic configured (set VITE_HCS_TOPIC_ID).</p> : null}
      {error ? (
        <p className="warn small" role="status">
          Mirror node unreachable ({error}). Showing the last messages received.
        </p>
      ) : null}
      {topic && msgs.length === 0 && !error ? <p className="muted">No decisions logged yet.</p> : null}
      <ol className="msgs">
        {msgs.slice(0, shown).map((m) => (
          <Row key={`${m.topic}-${m.seq}`} m={m} now={now} old={deployedAt !== undefined && consensusMs(m.consensus) < deployedAt} />
        ))}
      </ol>
      {msgs.length > shown ? (
        <button type="button" className="btn ghost" onClick={() => setShown((s) => s + PAGE)}>
          Show older
        </button>
      ) : null}
    </section>
  );
}

export function Row({ m, now, old = false }: { m: TopicMsg; now: number; old?: boolean }) {
  const g = m.msg;
  const type = g?.type ?? "raw";
  const typeKey = /^[a-z]+$/.test(type) ? type : "raw";
  const at = consensusMs(m.consensus);
  const detail = g?.detail ? splitLogText(g.detail) : undefined;
  const reasoning = g?.reasoning ? splitLogText(g.reasoning) : undefined;
  return (
    <li className={`msg t-${typeKey}${old ? " old" : ""}${m.live ? " msg-flash" : ""}`}>
      <div className="msg-head">
        <span className="badge">{LOG_TYPE_LABEL[typeKey] ?? type}</span>
        {old ? (
          <span className="tag" title="Logged before the current wallet was deployed">
            previous wallet
          </span>
        ) : null}
        {detail?.tag ? <span className="tag">{detail.tag}</span> : null}
        {g?.action ? <strong className="msg-action">{g.action}</strong> : null}
        {g?.amount && g.amount !== "0" ? (
          <span>
            {g.amount} {tokenSymbol(g.asset)}
          </span>
        ) : null}
        {g?.hf !== undefined ? <span className="muted">HF {fmtHf(g.hf)}</span> : null}
        {g?.confidence !== undefined ? <span className="muted">conf {g.confidence.toFixed(2)}</span> : null}
        <time className="muted small push" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>
          {ago(now - at)}
        </time>
      </div>
      {detail ? <LogBody parts={detail} kind="detail" /> : null}
      {reasoning ? <LogBody parts={reasoning} kind="reason" /> : null}
      {!g ? <p className="detail small">{m.raw || "(undecodable message)"}</p> : null}
      {g?.signals?.length ? (
        <ul className="signals" aria-label="Signals">
          {g.signals.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ul>
      ) : null}
      <div className="msg-links small">
        <a href={`${HASHSCAN}/transaction/${m.consensus}`} target="_blank" rel="noreferrer">
          HCS #{m.seq}
        </a>
        {isTxHash(g?.tx) ? (
          <a href={`${HASHSCAN}/transaction/${g.tx}`} target="_blank" rel="noreferrer">
            Wallet tx {g.tx.slice(0, 10)}...
          </a>
        ) : null}
      </div>
    </li>
  );
}

function LogBody({ parts, kind }: { parts: { title?: string; body: string }; kind: "detail" | "reason" }) {
  if (!parts.title && !parts.body) return null;
  return (
    <div className={`msg-body ${kind}`}>
      {parts.title ? <p className="msg-title">{parts.title}</p> : null}
      {parts.body ? <p className={kind === "reason" ? "reason" : "detail small"}>{parts.body}</p> : null}
    </div>
  );
}
