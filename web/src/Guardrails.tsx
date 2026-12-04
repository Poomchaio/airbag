import { useState, type FormEvent } from "react";
import { parseUnits, type Address } from "viem";
import { HASHSCAN, type Snapshot } from "./chain.ts";
import { PRESETS, fmtNum, presetFor, profileError } from "./lib.ts";
import { Skeleton } from "./Position.tsx";
import { sendOwnerTx, type TxState } from "./wallet.ts";

export function Guardrails({ snap, account, onTx }: { snap?: Snapshot; account?: Address; onTx: () => void }) {
  if (!snap) return <Skeleton title="Guardrails" />;
  const isOwner = !!account && account.toLowerCase() === snap.owner.toLowerCase();
  return (
    <section className="card" aria-labelledby="guard-h">
      <h2 id="guard-h">Guardrails</h2>
      <p className={`status-line ${snap.paused ? "is-paused" : "is-active"}`}>
        <span className="dot" aria-hidden="true" />
        {snap.paused ? "Paused: the agent cannot act" : "Active: the agent can act within these limits"}
      </p>
      <ul className="caps">
        {snap.caps.map((c) => {
          const pct = c.dailyCap > 0 ? Math.min(100, (c.spent / c.dailyCap) * 100) : 0;
          return (
            <li key={c.symbol}>
              <div className="cap-head">
                <span className="cap-token">{c.symbol}</span>
                <span className="muted small">max {fmtNum(c.maxPerTx)} per tx</span>
              </div>
              <progress max={100} value={pct} aria-label={`${c.symbol} spent today`} className={pct > 80 ? "hot" : ""} />
              <div className="small">
                Spent today {fmtNum(c.spent)} of {fmtNum(c.dailyCap)} ({pct.toFixed(0)}%)
              </div>
            </li>
          );
        })}
      </ul>
      <dl className="stats compact">
        <div>
          <dt>Risk profile</dt>
          <dd>
            {snap.trigger.toFixed(2)} / {snap.target.toFixed(2)}
            <span className="sub">trigger / target, {PRESETS.find((p) => p.id === presetFor(snap.trigger, snap.target))?.label ?? "Custom"}</span>
          </dd>
        </div>
        <div>
          <dt>Max slippage</dt>
          <dd>{(snap.slippageBps / 100).toFixed(2)}%</dd>
        </div>
      </dl>
      <p className="muted small">Caps reset at 00:00 UTC. Caps and allowlists change via the owner script.</p>
      {isOwner ? <OwnerControls snap={snap} onTx={onTx} account={account} /> : null}
    </section>
  );
}

function OwnerControls({ snap, account, onTx }: { snap: Snapshot; account: Address; onTx: () => void }) {
  const [tx, setTx] = useState<TxState>({ status: "idle" });
  const [preset, setPreset] = useState(() => presetFor(snap.trigger, snap.target));
  const [trigger, setTrigger] = useState(String(snap.trigger));
  const [target, setTarget] = useState(String(snap.target));
  const busy = tx.status === "pending" || tx.status === "sent";
  const err = profileError(Number(trigger), Number(target));
  const unchanged = Number(trigger) === snap.trigger && Number(target) === snap.target;

  const run = (call: Parameters<typeof sendOwnerTx>[1], label: string) =>
    sendOwnerTx(account, call, label, (s) => {
      setTx(s);
      if (s.status === "confirmed" || s.status === "reverted") onTx();
    });

  const pick = (id: string) => {
    setPreset(id);
    const p = PRESETS.find((x) => x.id === id);
    if (p) {
      setTrigger(String(p.trigger));
      setTarget(String(p.target));
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (err || busy) return;
    // String -> 1e18 fixed point without float error (parseUnits takes the decimal text).
    run({ functionName: "setRiskProfile", args: [parseUnits(trigger, 18), parseUnits(target, 18)] }, "Set risk profile");
  };

  return (
    <div className="owner" aria-labelledby="owner-h">
      <h3 id="owner-h">Owner controls</h3>
      <button
        type="button"
        className={snap.paused ? "btn" : "btn danger"}
        disabled={busy}
        onClick={() => run({ functionName: snap.paused ? "unpause" : "pause" }, snap.paused ? "Unpause" : "Pause")}
      >
        {snap.paused ? "Unpause agent" : "Pause agent"}
      </button>

      <form onSubmit={submit} className="profile-form">
        <fieldset>
          <legend>Risk profile</legend>
          <div className="presets">
            {[...PRESETS, { id: "custom", label: "Custom", trigger: NaN, target: NaN }].map((p) => (
              <label key={p.id} className="preset">
                <input type="radio" name="preset" value={p.id} checked={preset === p.id} onChange={() => pick(p.id)} />
                <span>
                  {p.label}
                  {Number.isFinite(p.trigger) ? <span className="sub">{`${p.trigger} / ${p.target}`}</span> : null}
                </span>
              </label>
            ))}
          </div>
          <div className="inputs">
            <label>
              Trigger HF
              <input
                type="number"
                inputMode="decimal"
                step="0.05"
                min={1.2}
                max={3}
                value={trigger}
                onChange={(e) => {
                  setPreset("custom");
                  setTrigger(e.target.value);
                }}
                aria-invalid={!!err}
                aria-describedby="profile-err"
              />
            </label>
            <label>
              Target HF
              <input
                type="number"
                inputMode="decimal"
                step="0.05"
                min={1.2}
                max={3}
                value={target}
                onChange={(e) => {
                  setPreset("custom");
                  setTarget(e.target.value);
                }}
                aria-invalid={!!err}
                aria-describedby="profile-err"
              />
            </label>
          </div>
          <p id="profile-err" className={err ? "error small" : "muted small"}>
            {err ?? "Rule: 1.2 <= trigger < target <= 3. The agent acts below trigger and aims for target."}
          </p>
          <button type="submit" className="btn" disabled={!!err || busy || unchanged}>
            Apply risk profile
          </button>
        </fieldset>
      </form>
      <TxStatus tx={tx} />
    </div>
  );
}

function TxStatus({ tx }: { tx: TxState }) {
  if (tx.status === "idle") return null;
  const text =
    tx.status === "pending"
      ? `${tx.label}: confirm in your wallet...`
      : tx.status === "sent"
        ? `${tx.label}: sent, waiting for consensus...`
        : tx.status === "confirmed"
          ? `${tx.label}: confirmed.`
          : tx.status === "reverted"
            ? `${tx.label}: reverted onchain.`
            : tx.status === "error"
              ? `${tx.label} failed: ${tx.error}`
              : "";
  const hash = "hash" in tx ? tx.hash : undefined;
  return (
    <p role="status" className={tx.status === "error" || tx.status === "reverted" ? "error small" : "small"}>
      {text}{" "}
      {hash ? (
        <a href={`${HASHSCAN}/transaction/${hash}`} target="_blank" rel="noreferrer">
          View on HashScan
        </a>
      ) : null}
    </p>
  );
}
