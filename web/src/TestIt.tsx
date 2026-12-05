import { useState, type ReactNode } from "react";
import { HASHSCAN, type Snapshot } from "./chain.ts";
import { SEED_PRICE, demoGates, type AgentResult, type DemoAction, type DemoResponse } from "./demo.ts";
import { fmtHf, fmtUsd } from "./lib.ts";

type Step = "reset" | "price" | "twin" | "airbag";
type StepState = { action: DemoAction; label: string; startedAt: number; res?: DemoResponse };
type Props = { snap?: Snapshot; now: number; onDone: () => void; /** Twin liquidated since its last rebuild (crash card history). */ twinLiquidated: boolean };

const LABEL: Record<DemoAction, string> = {
  reset: "Reset both sides",
  crash_step: "Crash price -40%",
  wick: "Wick -15%",
  recover: "Recover $3k",
  agent_tick: "Agent tick",
  liquidate_twin: "Liquidate Without Airbag",
  liquidate_airbag: "Try liquidate With Airbag",
};

async function callDemo(action: DemoAction): Promise<DemoResponse> {
  try {
    const r = await fetch("/api/demo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
    return await r.json().catch(() => ({ ok: false, action, txs: [], error: `Demo server error (HTTP ${r.status}).` }));
  } catch {
    return { ok: false, action, txs: [], error: "Could not reach the demo server." };
  }
}

/** Public, wallet-free demo dock: four steps so Crash test HF stays visible while you click. */
export function TestIt({ snap, now, onDone, twinLiquidated }: Props) {
  const [busy, setBusy] = useState<DemoAction>();
  const [steps, setSteps] = useState<Partial<Record<Step, StepState>>>({});
  const [agent, setAgent] = useState<{ res: DemoResponse; via: string }>();
  const [agentReset, setAgentReset] = useState(false); // a reset succeeded since the last tick shown
  const gates = snap ? demoGates({ wethPrice: snap.wethPrice, twinHf: snap.twin.hf, twinLiquidated }) : undefined;
  const loading = "Loading...";

  const run = async (step: Step, action: DemoAction) => {
    if (busy) return;
    setBusy(action);
    setSteps((s) => ({ ...s, [step]: { action, label: LABEL[action], startedAt: Date.now() } }));
    const res = await callDemo(action);
    setSteps((s) => ({ ...s, [step]: { ...s[step]!, res } }));
    if (res.agent || res.agentError) {
      setAgent({ res, via: LABEL[action] });
      setAgentReset(false);
    } else if (action === "reset" && res.ok) {
      setAgent(undefined); // the old tick describes the position before the reset
      setAgentReset(true);
      // Results of other steps describe the previous take too: keep only the reset's own result.
      setSteps((s) => ({ reset: s.reset }));
    }
    setBusy(undefined);
    onDone();
  };

  /** A row of buttons, then why any of them is disabled (below the row, so the buttons stay together). */
  const actions = (step: Step, items: [DemoAction, string | undefined, string][]) => {
    const rows = items.map(([action, gate, cls]) => {
      const waiting = !snap && action !== "reset";
      return { action, cls, reason: waiting ? loading : gate, id: waiting ? `demo-${step}-loading` : `demo-${action}-why` };
    });
    const reasons = [...new Map(rows.filter((r) => r.reason).map((r) => [r.id, r])).values()];
    return (
      <>
        <div className="demo-actions">
          {rows.map((r) => (
            <button key={r.action} type="button" className={r.cls} onClick={() => void run(step, r.action)} disabled={!!busy || !!r.reason} aria-describedby={r.reason ? r.id : undefined}>
              {busy === r.action ? `${LABEL[r.action]}...` : LABEL[r.action]}
            </button>
          ))}
        </div>
        {reasons.length ? (
          <ul className="gate-reasons muted small">
            {reasons.map((r) => (
              <li key={r.id} id={r.id}>
                {r.reason === loading || rows.length === 1 ? r.reason : `${LABEL[r.action]}: ${r.reason}`}
              </li>
            ))}
          </ul>
        ) : null}
      </>
    );
  };

  const price = snap ? fmtUsd(snap.wethPrice) : "…";
  const twinHf = snap ? (Number.isFinite(snap.twin.hf) ? fmtHf(snap.twin.hf) : "—") : "";

  return (
    <aside className="demo-dock" aria-labelledby="demo-h">
      <div className="demo-dock-head">
        <h2 id="demo-h">Test it here</h2>
        <p className="muted small">No wallet. Watch the two columns above: With Airbag vs Without Airbag.</p>
      </div>
      <ol className="steps">
        <li className="step">
          <h3>1. Start fresh</h3>
          <p className="muted small">Oracle $3,000. Both columns back to HF 1.6 (same loan, one guarded, one not).</p>
          {actions("reset", [["reset", undefined, "btn"]])}
          <StepStatus s={steps.reset} now={now} />
        </li>
        <li className="step">
          <h3>2. Crash the market · {price}</h3>
          <p className="muted small">Oracle drops to $1,800 (-40%). Without Airbag becomes liquidatable. With Airbag: the agent rescues automatically.</p>
          {actions("price", [["crash_step", gates?.crash, "btn danger"]])}
          <StepStatus s={steps.price} now={now} />
          <AgentView latest={agent} afterReset={agentReset} />
        </li>
        <li className="step">
          <h3>3. Kill Without Airbag{twinHf ? ` · HF ${twinHf}` : ""}</h3>
          <p className="muted small">Liquidate the unguarded column (no agent). It should die. That is the control side of the demo.</p>
          {actions("twin", [["liquidate_twin", gates?.liquidateTwin, "btn danger"]])}
          <StepStatus s={steps.twin} now={now} />
        </li>
        <li className="step">
          <h3>4. Attack With Airbag</h3>
          <p className="muted small">Same liquidation attempt on the guarded column. Simulated only. Expect the pool to refuse if HF stayed above 1.</p>
          {actions("airbag", [["liquidate_airbag", undefined, "btn danger"]])}
          <StepStatus s={steps.airbag} now={now} />
        </li>
      </ol>
    </aside>
  );
}

/** One persistent live region per step: only its children change, so screen readers announce every update. */
function StepStatus({ s, now }: { s?: StepState; now: number }) {
  return (
    <div role="status" className="step-status">
      {s ? <StatusBody s={s} now={now} /> : null}
    </div>
  );
}

function StatusBody({ s, now }: { s: StepState; now: number }) {
  const r = s.res;
  if (!r) {
    const secs = Math.max(0, Math.round((now - s.startedAt) / 1000));
    return (
      <p className="small">
        {s.label}: {secs}s…
      </p>
    );
  }
  let head: ReactNode;
  if (r.refused && s.action === "liquidate_airbag") {
    head = (
      <div className="refused">
        <strong>{r.refused}</strong>
        {r.refused.includes("HealthFactorNotBelowOne") ? <span className="small">With Airbag stayed above HF 1 - nothing sent.</span> : null}
      </div>
    );
  } else if (r.refused) head = <p className="warn small">Refused: {r.refused}</p>;
  else if (r.error) head = <p className="error small">{s.label} failed: {r.error}</p>;
  else head = <p className="small ok-text">{r.note ?? `${s.label}: done.`}</p>;
  return (
    <>
      {head}
      {r.agentError ? <p className="error small">{r.agentError}</p> : null}
      {r.txs.length ? (
        <ul className="tx-list small">
          {r.txs.map((t) => (
            <li key={t.hash}>
              {t.label}:{" "}
              <a href={`${HASHSCAN}/transaction/${t.hash}`} target="_blank" rel="noreferrer">
                {t.hash.slice(0, 10)}...
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function AgentView({ latest, afterReset }: { latest?: { res: DemoResponse; via: string }; afterReset: boolean }) {
  const a: AgentResult | undefined = latest?.res.agent;
  if (!latest || !a) return <p className="muted small">{afterReset ? "No rescue yet since reset." : "After Crash, the With Airbag rescue shows here."}</p>;
  const d = a.decision;
  const move = (a.priceUsd / (Number(SEED_PRICE) / 1e8) - 1) * 100;
  const oracleMove = `${move >= 0 ? "+" : ""}${move.toFixed(1)}%`;
  const hfAfter = a.tx?.hfAfter;
  return (
    <div className="agent-view">
      <p className="reason">{a.reason}</p>
      <dl className="stats">
        <div>
          <dt>HF</dt>
          <dd>
            <span className="nowrap">
              {fmtHf(a.hf)}
              {hfAfter !== undefined ? ` -> ${fmtHf(hfAfter)}` : ""}
            </span>
          </dd>
        </div>
        <div>
          <dt>Oracle</dt>
          <dd>
            {oracleMove}
            <span className={`sub ${a.oracleDivergence ? "warn" : ""}`}>{a.oracleDivergence ? "divergence" : "ok"}</span>
          </dd>
        </div>
        {d ? (
          <div>
            <dt>Decision</dt>
            <dd>
              {d.action}
              {d.action !== "hold" ? ` ${d.amount}` : ""}
              <span className="sub">{d.verdict}</span>
            </dd>
          </div>
        ) : null}
        {a.tx?.hash ? (
          <div>
            <dt>Tx</dt>
            <dd>
              <a href={`${HASHSCAN}/transaction/${a.tx.hash}`} target="_blank" rel="noreferrer">
                HashScan
              </a>
            </dd>
          </div>
        ) : null}
      </dl>
      {d?.reasoning ? <p className="detail small">{d.reasoning}</p> : null}
    </div>
  );
}
