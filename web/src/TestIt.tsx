import { useState, type ReactNode } from "react";
import { HASHSCAN, type Snapshot } from "./chain.ts";
import { SEED_PRICE, demoGates, type AgentResult, type DemoAction, type DemoResponse } from "./demo.ts";
import { fmtHf, fmtUsd } from "./lib.ts";

type Step = "reset" | "price" | "agent" | "twin" | "airbag";
type StepState = { action: DemoAction; label: string; startedAt: number; res?: DemoResponse };
type Props = { snap?: Snapshot; now: number; onDone: () => void; /** Twin liquidated since its last rebuild (crash card history). */ twinLiquidated: boolean };

const LABEL: Record<DemoAction, string> = {
  reset: "Reset demo",
  crash_step: "Crash -10%",
  wick: "Wick -15%",
  recover: "Recover to $3,000",
  agent_tick: "Run agent tick",
  liquidate_twin: "Liquidate the twin",
  liquidate_airbag: "Try to liquidate the Airbag wallet",
};

async function callDemo(action: DemoAction): Promise<DemoResponse> {
  try {
    const r = await fetch("/api/demo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
    return await r.json().catch(() => ({ ok: false, action, txs: [], error: `Demo server error (HTTP ${r.status}).` }));
  } catch {
    return { ok: false, action, txs: [], error: "Could not reach the demo server." };
  }
}

/** Public, wallet-free demo: numbered steps, each a fixed server-side action on the shared testnet deployment. */
export function TestIt({ snap, now, onDone, twinLiquidated }: Props) {
  const [busy, setBusy] = useState<DemoAction>();
  const [steps, setSteps] = useState<Partial<Record<Step, StepState>>>({});
  const [agent, setAgent] = useState<{ res: DemoResponse; via: string }>();
  const [agentReset, setAgentReset] = useState(false); // a reset succeeded since the last tick shown
  const gates = snap ? demoGates({ wethPrice: snap.wethPrice, twinHf: snap.twin.hf, twinLiquidated }) : undefined;
  const loading = "Loading onchain data...";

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
  const actions = (step: Step, items: [DemoAction, string | undefined, string][], extra?: ReactNode) => {
    const rows = items.map(([action, gate, cls]) => {
      const waiting = !snap && action !== "reset" && action !== "agent_tick";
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
          {extra}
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

  return (
    <section className="card demo" aria-labelledby="demo-h">
      <h2 id="demo-h">Test it here</h2>
      <p className="small">
        No wallet needed. Each button runs one fixed operation on Hedera testnet, signed on the server with the demo's own keys. This is a shared live demo:
        other people may be pressing too. Actions take about 5-60s (Hedera consensus, plus the LLM when the agent plans).
      </p>
      <ol className="steps">
        <li className="step">
          <h3>Reset the demo</h3>
          <p className="muted small">Price back to $3,000; the Airbag wallet and the unguarded twin both back to 10 mWETH / 15,000 mUSDC (HF 1.6); agent caps reset.</p>
          {actions("reset", [["reset", undefined, "btn"]])}
          <StepStatus s={steps.reset} now={now} />
        </li>
        <li className="step">
          <h3>Crash the price</h3>
          <p className="muted small">
            mWETH now <strong>{snap ? fmtUsd(snap.wethPrice) : "loading"}</strong>. Press Crash a few times for a gradual crash (down to $1,800, -40%), or try a quick
            wick and recover. The agent reacts after each price change.
          </p>
          {actions("price", [
            ["crash_step", gates?.crash, "btn danger"],
            ["wick", gates?.wick, "btn ghost"],
            ["recover", gates?.recover, "btn ghost"],
          ])}
          <StepStatus s={steps.price} now={now} />
          {steps.price?.res?.ok && steps.price.action === "wick" ? <p className="small">Now press Recover to see the price bounce back.</p> : null}
        </li>
        <li className="step">
          <h3>Watch the agent</h3>
          <p className="muted small">
            The agent has no always-on server in this demo: it runs one tick after each price change, or when you press Run agent tick. It acts at most once per
            60s, so a second tick soon after a rescue answers "cooldown". Its decisions also land in the decision log below.
          </p>
          {actions("agent", [["agent_tick", undefined, "btn"]])}
          <StepStatus s={steps.agent} now={now} />
          <AgentView latest={agent} afterReset={agentReset} />
        </li>
        <li className="step">
          <h3>Liquidate the unguarded twin</h3>
          <p className="muted small">Same position, nobody defending it. Below HF 1 anyone can liquidate it; the demo liquidator does it for you.</p>
          {actions(
            "twin",
            [["liquidate_twin", gates?.liquidateTwin, "btn danger"]],
            snap ? <span className="muted small">Twin HF {Number.isFinite(snap.twin.hf) ? fmtHf(snap.twin.hf) : "no debt"}</span> : null,
          )}
          <StepStatus s={steps.twin} now={now} />
        </li>
        <li className="step">
          <h3>Try to liquidate the Airbag wallet</h3>
          <p className="muted small">Simulated only, nothing is sent. If the agent kept it above HF 1, the lending pool refuses.</p>
          {actions("airbag", [["liquidate_airbag", undefined, "btn danger"]])}
          <StepStatus s={steps.airbag} now={now} />
        </li>
      </ol>
    </section>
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
        {s.label}: working... {secs}s (usually 5-60s)
      </p>
    );
  }
  let head: ReactNode;
  if (r.refused && s.action === "liquidate_airbag") {
    head = (
      <div className="refused">
        <strong>{r.refused}</strong>
        {r.refused.includes("HealthFactorNotBelowOne") ? <span className="small">Airbag kept this position above HF 1, so nobody can liquidate it.</span> : null}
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
  if (!latest || !a) return <p className="muted small">{afterReset ? "No agent tick since the reset." : "No agent tick yet in this session."}</p>;
  const d = a.decision;
  const move = (a.priceUsd / (Number(SEED_PRICE) / 1e8) - 1) * 100;
  const oracleMove = `${move >= 0 ? "+" : ""}${move.toFixed(1)}%`;
  const hfAfter = a.tx?.hfAfter;
  return (
    <div className="agent-view">
      <p className="small muted">Latest tick (after {latest.via})</p>
      <p className="reason">{a.reason}</p>
      {a.reason.startsWith("cooldown") ? <p className="muted small">The agent's 60s rule: one wallet action per minute. Wait, then run a tick again.</p> : null}
      <dl className="stats">
        <div>
          <dt>Health factor</dt>
          <dd>
            <span className="nowrap">
              {fmtHf(a.hf)}
              {hfAfter !== undefined ? ` -> ${fmtHf(hfAfter)}` : ""}
            </span>
          </dd>
        </div>
        <div>
          <dt>Uniswap cross-check</dt>
          <dd>
            Oracle {oracleMove} since the $3,000 seed
            <span className="sub">
              Real Uniswap ETH {a.uniswapPrice !== undefined ? fmtUsd(a.uniswapPrice) : "unavailable"}: a different price level, so only % moves are compared.
            </span>
            <span className={`sub ${a.oracleDivergence ? "warn" : ""}`}>{a.oracleDivergence ? "oracle_divergence flagged: the oracle moved, Uniswap did not. Deleverage refused." : "Moves agree: no divergence."}</span>
          </dd>
        </div>
        {d ? (
          <div>
            <dt>Decision ({d.source})</dt>
            <dd>
              {d.action}
              {d.action !== "hold" ? ` ${d.amount}` : ""}
              <span className="sub">{d.verdict}</span>
            </dd>
          </div>
        ) : null}
        {a.tx?.hash ? (
          <div>
            <dt>Wallet tx</dt>
            <dd>
              <a href={`${HASHSCAN}/transaction/${a.tx.hash}`} target="_blank" rel="noreferrer">
                {a.tx.status}, view on HashScan
              </a>
            </dd>
          </div>
        ) : null}
      </dl>
      {d?.reasoning ? <p className="detail small">{d.reasoning}</p> : null}
      <p className="muted small">
        {a.triggers.length ? `Triggers: ${a.triggers.join(", ")}. ` : ""}
        {a.agentLog === "hcs" ? `Logged to HCS (${a.hcsSeqs.length} message${a.hcsSeqs.length === 1 ? "" : "s"}${a.hcsPending ? `, ${a.hcsPending} pending` : ""}).` : "Logged to the local file sink."}
      </p>
    </div>
  );
}
