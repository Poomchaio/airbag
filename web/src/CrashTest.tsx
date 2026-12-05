import { useState } from "react";
import type { Address } from "viem";
import { HASHSCAN, dep, tokenSymbol, type PositionNumbers, type Snapshot } from "./chain.ts";
import type { HfPoint, PoolEventsState } from "./hooks.ts";
import { EMERGENCY_HF, LEVEL_LABEL, fmtHf, fmtNum, fmtUsd, hfLevel, liquidationsFor, units } from "./lib.ts";
import { Skeleton, Sparkline } from "./Position.tsx";
import { sendLiquidate, type LiquidateState } from "./wallet.ts";

type Props = {
  snap?: Snapshot;
  history: HfPoint[];
  liquidations: PoolEventsState;
  wallet: { available: boolean; account?: Address };
  onTx: () => void;
};

const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

/** Demo screen: same crash, the Airbag wallet survives, the unguarded twin gets liquidated. Airbag column also carries position detail (sparkline, oracle, liq price). */
export function CrashTest({ snap, history, liquidations, wallet, onTx }: Props) {
  const [busy, setBusy] = useState(false);
  if (!snap)
    return (
      <div className="crash">
        <Skeleton title="Crash test: with vs without Airbag" />
      </div>
    );
  const cols = [
    { id: "airbag", title: "With Airbag", who: "Guarded by the agent", user: dep.wallet, pos: snap },
    { id: "twin", title: "Without Airbag", who: "No agent (control)", user: dep.unguarded, pos: snap.twin },
  ] as const;
  return (
    <section className="card crash" aria-labelledby="crash-h">
      <h2 id="crash-h">Same crash, two outcomes</h2>
      <p className="muted small">
        Left is <strong>With Airbag</strong> (agent + Guardrail Wallet). Right is <strong>Without Airbag</strong> (identical loan, nobody defending it). Same
        oracle. Trigger {snap.trigger.toFixed(2)}, target {snap.target.toFixed(2)}, emergency floor {EMERGENCY_HF}. Liquidation at HF 1.
      </p>
      <div className="crash-cols">
        {cols.map((c) => (
          <Column key={c.id} {...c} snap={snap} history={history} liquidations={liquidations} wallet={wallet} busy={busy} setBusy={setBusy} onTx={onTx} />
        ))}
      </div>
      {liquidations.error ? (
        <p className="warn small">Liquidation history unavailable: {liquidations.error}</p>
      ) : liquidations.at === undefined ? (
        <p className="muted small">Loading liquidation history...</p>
      ) : liquidations.truncated ? (
        <p className="warn small">Liquidation history truncated: over 1000 pool events in a 7-day window, older ones not shown.</p>
      ) : null}
      <p className="muted small">Liquidation is permissionless: any account holding mUSDC can call it. Each press is simulated first; a refusal sends nothing.</p>
    </section>
  );
}

type ColumnProps = {
  id: string;
  title: string;
  who: string;
  user: Address;
  pos: PositionNumbers;
  snap: Snapshot;
  history: HfPoint[];
  liquidations: Props["liquidations"];
  wallet: Props["wallet"];
  busy: boolean;
  setBusy: (b: boolean) => void;
  onTx: () => void;
};

function Column({ id, title, who, user, pos, snap, history, liquidations, wallet, busy, setBusy, onTx }: ColumnProps) {
  const [tx, setTx] = useState<LiquidateState>({ status: "idle" });
  const level = hfLevel(pos.hf, snap.trigger, snap.target);
  const sum = liquidationsFor(liquidations.events, user);
  const last = sum.latest;
  const usdc = (v: bigint) => fmtNum(units(v, snap.decimals.usdc), 2);
  const weth = (v: bigint) => fmtNum(units(v, snap.decimals.weth));
  const hId = `crash-${id}-h`;
  const hintId = `crash-${id}-hint`;
  const airbag = id === "airbag";
  const drop = airbag && snap.liqPrice ? 1 - snap.liqPrice / snap.wethPrice : null;

  const press = () => {
    if (!wallet.account || busy) return;
    setBusy(true);
    void sendLiquidate(wallet.account, user, `Liquidate ${title.toLowerCase()}`, (s) => {
      setTx(s);
      if (s.status === "pending" || s.status === "sent") return;
      setBusy(false);
      if (s.status === "confirmed" || s.status === "reverted") onTx();
    });
  };

  return (
    <article className="crash-col" aria-labelledby={hId}>
      <div className="crash-head">
        <h3 id={hId}>{title}</h3>
        {sum.count > 0 ? (
          <span className="badge-liq">LIQUIDATED{sum.count > 1 ? ` x${sum.count}` : ""}</span>
        ) : liquidations.at !== undefined ? (
          <span className="chip chip-ok">{sum.previous > 0 ? "Not liquidated" : "Never liquidated"}</span>
        ) : null}
      </div>
      <p className="muted small">
        {who}{" "}
        <a href={`${HASHSCAN}/${airbag ? "contract" : "account"}/${user}`} target="_blank" rel="noreferrer">
          {short(user)}
        </a>
      </p>
      <div className={airbag ? "hf-row" : undefined}>
        <div className={`hf lvl-${sum.count > 0 ? "none" : level}`}>
          <span className="label">Health factor</span>
          <span className="hf-value crash-hf" aria-describedby={`${hId}-lvl`}>
            {Number.isFinite(pos.hf) ? fmtHf(pos.hf) : "∞"}
          </span>
          <span id={`${hId}-lvl`} className="pill">
            {sum.count > 0 ? "Liquidated" : pos.hf < 1 ? "Liquidatable" : LEVEL_LABEL[level]}
          </span>
        </div>
        {airbag ? <Sparkline points={history} trigger={snap.trigger} target={snap.target} /> : null}
      </div>
      <dl className="stats">
        <div>
          <dt>Collateral</dt>
          <dd>
            {fmtUsd(pos.collateralUsd)}
            <span className="sub">
              {fmtNum(pos.collateral.weth)} mWETH{pos.collateral.usdc > 0 ? ` + ${fmtNum(pos.collateral.usdc, 2)} mUSDC` : ""}
            </span>
          </dd>
        </div>
        <div>
          <dt>Debt</dt>
          <dd>
            {fmtUsd(pos.debtUsd)}
            <span className="sub">
              {fmtNum(pos.debt.usdc, 2)} mUSDC{pos.debt.weth > 0 ? ` + ${fmtNum(pos.debt.weth)} mWETH` : ""}
            </span>
          </dd>
        </div>
        {airbag ? (
          <>
            <div>
              <dt>mWETH price (oracle)</dt>
              <dd>{fmtUsd(snap.wethPrice)}</dd>
            </div>
            <div>
              <dt>Liquidation price</dt>
              <dd>
                {snap.liqPrice ? fmtUsd(snap.liqPrice) : "-"}
                <span className="sub">{drop !== null ? `${(drop * 100).toFixed(1)}% below now, LT ${snap.ltBps / 100}%` : "no liquidation risk"}</span>
              </dd>
            </div>
          </>
        ) : null}
      </dl>
      {last ? (
        <p className="liq-detail small">
          {sum.count > 1 ? `${sum.count} liquidations: ` : "Liquidated: "}
          {usdc(sum.debtCovered)} {tokenSymbol(last.debtAsset)} debt covered, {weth(sum.collateralSeized)} {tokenSymbol(last.collateralAsset)} collateral taken
          (incl. 10% liquidator bonus).{" "}
          <a href={`${HASHSCAN}/transaction/${last.tx}`} target="_blank" rel="noreferrer">
            {sum.count > 1 ? "Latest tx on HashScan" : "View tx on HashScan"}
          </a>
        </p>
      ) : null}
      {sum.previous > 0 ? (
        <p className="muted small">
          Earlier takes only (before the last reset): liquidated {sum.previous === 1 ? "once" : `${sum.previous} times`}, then rebuilt.
        </p>
      ) : null}
      <div className="crash-action">
        <button type="button" className="btn danger" onClick={press} disabled={!wallet.account || busy} aria-describedby={!wallet.account ? hintId : undefined}>
          {airbag ? "Liquidate With Airbag" : "Liquidate Without Airbag"}
        </button>
        {!wallet.account ? (
          <span id={hintId} className="muted small">
            {wallet.available ? "Connect a wallet holding mUSDC to try" : "Needs a browser wallet holding mUSDC"}
          </span>
        ) : null}
      </div>
      <LiquidateStatus tx={tx} guarded={airbag} />
    </article>
  );
}

/** One persistent live region per column: only its children change, so screen readers announce every update. */
function LiquidateStatus({ tx, guarded }: { tx: LiquidateState; guarded: boolean }) {
  return (
    <div role="status">
      <StatusBody tx={tx} guarded={guarded} />
    </div>
  );
}

function StatusBody({ tx, guarded }: { tx: LiquidateState; guarded: boolean }) {
  if (tx.status === "idle") return null;
  if (tx.status === "refused") {
    return (
      <div className="refused">
        <strong>{tx.text}</strong>
        <span className="small">
          {guarded ? "Airbag kept this position above HF 1, so nobody can liquidate it." : "This position is above HF 1 right now, so it cannot be liquidated."} Simulated
          only, nothing was sent.
        </span>
      </div>
    );
  }
  const text =
    tx.status === "pending"
      ? tx.label.endsWith("simulating")
        ? `${tx.label}...`
        : `${tx.label}: confirm in your wallet...`
      : tx.status === "sent"
        ? `${tx.label}: sent, waiting for consensus...`
        : tx.status === "confirmed"
          ? `${tx.label}: confirmed.`
          : tx.status === "error"
            ? `${tx.label} failed: ${tx.error}`
            : `${tx.label}: reverted onchain.`;
  const hash = "hash" in tx ? tx.hash : undefined;
  return (
    <p className={tx.status === "error" || tx.status === "reverted" ? "error small" : "small"}>
      {text}{" "}
      {hash ? (
        <a href={`${HASHSCAN}/transaction/${hash}`} target="_blank" rel="noreferrer">
          View on HashScan
        </a>
      ) : null}
    </p>
  );
}
