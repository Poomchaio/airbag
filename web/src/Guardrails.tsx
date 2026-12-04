import { useState, type FormEvent } from "react";
import type { Address } from "viem";
import { HASHSCAN, type Snapshot } from "./chain.ts";
import { PRESETS, fmtNum, parseProfile, presetFor } from "./lib.ts";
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
  // null = untouched: the form follows the onchain profile (also after a script or another tab changes it).
  const [edit, setEdit] = useState<{ preset: string; trigger: string; target: string } | null>(null);
  const preset = edit?.preset ?? presetFor(snap.trigger, snap.target);
  const trigger = edit?.trigger ?? String(snap.trigger);
  const target = edit?.target ?? String(snap.target);
  const busy = tx.status === "pending" || tx.status === "sent";
  const parsed = parseProfile(trigger, target);
  const err = "error" in parsed ? parsed.error : null;
  const unchanged = !edit || (Number(trigger) === snap.trigger && Number(target) === snap.target);

  const run = (call: Parameters<typeof sendOwnerTx>[1], label: string) =>
    sendOwnerTx(account, call, label, (s) => {
      setTx(s);
      if (s.status === "confirmed" && call.functionName === "setRiskProfile") setEdit(null);
      if (s.status === "confirmed" || s.status === "reverted") onTx();
    });

  const pick = (id: string) => {
    const p = PRESETS.find((x) => x.id === id);
    setEdit({ preset: id, trigger: p ? String(p.trigger) : trigger, target: p ? String(p.target) : target });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if ("error" in parsed || busy) return;
    run({ functionName: "setRiskProfile", args: parsed.args }, "Set risk profile");
  };

  return (
    <section className="owner" aria-labelledby="owner-h">
      <h3 id="owner-h">Owner controls</h3>
      <button
        type="button"
        className={snap.paused ? "btn" : "btn danger"}
        disabled={busy}
        onClick={() => run({ functionName: snap.paused ? "unpause" : "pause" }, snap.paused ? "Unpause" : "Pause")}
      >
        {snap.paused ? "Unpause agent" : "Pause agent"}
      </button>

      <form onSubmit={submit} className="profile-form" noValidate>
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
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={trigger}
                onChange={(e) => setEdit({ preset: "custom", trigger: e.target.value, target })}
                aria-invalid={!!err}
                aria-describedby="profile-err"
              />
            </label>
            <label>
              Target HF
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={target}
                onChange={(e) => setEdit({ preset: "custom", trigger, target: e.target.value })}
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
    </section>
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
