import { useState, type FormEvent } from "react";
import { ENS_APP, ENS_NAME, HASHSCAN } from "./chain.ts";
import { useIdentity } from "./ens.ts";
import { checkIdentity, parseLastAction, type Facts, type Row, type RowState } from "./identity.ts";
import { ago } from "./lib.ts";

const STATE_TEXT: Record<RowState, string> = { ok: "Match", bad: "Mismatch", warn: "Note", wait: "Checking", info: "Info" };
const PENDING: Facts = { wallet: undefined, account: undefined, topic: undefined, tokens: {}, tx: undefined }; // records read, facts not yet
const STATE_ICON: Record<RowState, string> = { ok: "✓", bad: "✗", warn: "!", wait: "…", info: "\u2022" };

/**
 * F7 policy check: ENS records (the claim, Sepolia) against Hedera (the proof). Starts from the name alone.
 * Record values are attacker-controllable text: rendered as React text only; links are built from validated parts.
 */
export function Identity({ now }: { now: number }) {
  const [name, setName] = useState(ENS_NAME);
  const [draft, setDraft] = useState(ENS_NAME);
  const id = useIdentity(name);
  const loaded = id.name === name;
  const rows = loaded && id.records ? checkIdentity(id.records, id.facts ?? PENDING, now) : [];
  const verified = rows.filter((r) => r.state === "ok" || r.state === "bad" || r.state === "wait");
  const bad = verified.filter((r) => r.state === "bad").length;
  const ok = verified.filter((r) => r.state === "ok").length;
  const checking = verified.some((r) => r.state === "wait");
  const warn = rows.some((r) => r.state === "warn");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setName(draft.trim());
  };
  return (
    <section className="card" aria-labelledby="id-h">
      <div className="card-head">
        <h2 id="id-h">Agent identity</h2>
        {loaded && id.records ? (
          <a className="small" href={`${ENS_APP}/${encodeURIComponent(id.name)}`} target="_blank" rel="noreferrer">
            ENS app
          </a>
        ) : null}
      </div>
      <form className="id-form" onSubmit={submit}>
        <label htmlFor="ens-name" className="small">
          ENS name (Sepolia)
        </label>
        <div className="id-input">
          <input
            id="ens-name"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="guardian.airbag.eth"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            inputMode="url"
          />
          <button type="submit" className="btn ghost" disabled={!draft.trim()}>
            Check
          </button>
        </div>
      </form>
      <div role="status" aria-live="polite">
        {!name ? (
          <p className="muted small">Enter the agent's ENS name to check its records against Hedera.</p>
        ) : loaded && id.error && !id.records ? (
          <p className="error small">{id.error}</p>
        ) : !loaded || !id.records ? (
          <p className="muted small">Reading ENS records...</p>
        ) : (
          <p className={`id-summary small ${bad ? "error" : checking ? "muted" : "ok-text"}`}>
            {bad ? `${bad} of ${verified.length} checks fail` : checking ? "Checking against Hedera..." : `All ${ok} checks match Hedera`}
            {warn && !bad ? <span className="warn"> - not this panel's wallet</span> : null}
            {id.at ? <span className="muted"> - checked {ago(now - id.at)}</span> : null}
            {id.error ? <span className="warn"> - refresh failed: {id.error}</span> : null}
          </p>
        )}
      </div>
      {rows.length ? (
        <ul className="id-rows">
          {rows.map((r) => (
            <IdRow key={r.key} r={r} />
          ))}
        </ul>
      ) : null}
      <p className="muted small">ENS is the claim, Hedera the proof. Values come only from the records, not from this app.</p>
    </section>
  );
}

function IdRow({ r }: { r: Row }) {
  return (
    <li className={`id-row s-${r.state}`}>
      <div className="id-head">
        <code className="id-key">{r.key}</code>
        <span className="id-state">
          <span aria-hidden="true">{STATE_ICON[r.state]}</span> {STATE_TEXT[r.state]}
        </span>
      </div>
      {r.value ? <Value r={r} /> : null}
      <p className="id-reason small">{r.reason}</p>
    </li>
  );
}

/** Record text as text. Explorer links only for values that passed the format checks. */
function Value({ r }: { r: Row }) {
  const link = (href: string) => (
    <a href={href} target="_blank" rel="noreferrer" className="id-value">
      {r.value}
    </a>
  );
  if (r.key === "hedera.wallet" && /^0x[0-9a-fA-F]{40}$/.test(r.value)) return link(`${HASHSCAN}/contract/${r.value}`);
  if (r.key === "hedera.account" && /^0\.0\.\d+$/.test(r.value)) return link(`${HASHSCAN}/account/${r.value}`);
  if (r.key === "hedera.hcsTopic" && /^0\.0\.\d+$/.test(r.value)) return link(`${HASHSCAN}/topic/${r.value}`);
  const la = r.key === "lastAction" ? parseLastAction(r.value) : null;
  if (la) return link(`${HASHSCAN}/transaction/${la.tx}`);
  return <p className="id-value">{r.value}</p>;
}
