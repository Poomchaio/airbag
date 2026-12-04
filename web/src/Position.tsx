import type { Snapshot } from "./chain.ts";
import type { HfPoint } from "./hooks.ts";
import { EMERGENCY_HF, LEVEL_LABEL, fmtHf, fmtNum, fmtUsd, hfLevel } from "./lib.ts";

export function Position({ snap, history }: { snap?: Snapshot; history: HfPoint[] }) {
  if (!snap) return <Skeleton title="Position" />;
  const level = hfLevel(snap.hf, snap.trigger, snap.target);
  const drop = snap.liqPrice ? 1 - snap.liqPrice / snap.wethPrice : null;
  return (
    <section className="card" aria-labelledby="pos-h">
      <h2 id="pos-h">Position</h2>
      <div className="hf-row">
        <div className={`hf lvl-${level}`}>
          <span className="label">Health factor</span>
          <span className="hf-value" aria-describedby="hf-level">
            {Number.isFinite(snap.hf) ? fmtHf(snap.hf) : "∞"}
          </span>
          <span id="hf-level" className="pill">
            {LEVEL_LABEL[level]}
          </span>
        </div>
        <Sparkline points={history} trigger={snap.trigger} target={snap.target} />
      </div>
      <p className="muted small">
        Trigger {snap.trigger.toFixed(2)}, target {snap.target.toFixed(2)}, emergency floor {EMERGENCY_HF}. Liquidation at HF 1.
      </p>
      <dl className="stats">
        <div>
          <dt>Collateral</dt>
          <dd>
            {fmtUsd(snap.collateralUsd)}
            <span className="sub">
              {fmtNum(snap.collateral.weth)} mWETH{snap.collateral.usdc > 0 ? ` + ${fmtNum(snap.collateral.usdc, 2)} mUSDC` : ""}
            </span>
          </dd>
        </div>
        <div>
          <dt>Debt</dt>
          <dd>
            {fmtUsd(snap.debtUsd)}
            <span className="sub">
              {fmtNum(snap.debt.usdc, 2)} mUSDC{snap.debt.weth > 0 ? ` + ${fmtNum(snap.debt.weth)} mWETH` : ""}
            </span>
          </dd>
        </div>
        <div>
          <dt>mWETH price (oracle)</dt>
          <dd>{fmtUsd(snap.wethPrice)}</dd>
        </div>
        <div>
          <dt>Liquidation price</dt>
          <dd>
            {snap.liqPrice ? fmtUsd(snap.liqPrice) : "-"}
            <span className="sub">
              {drop !== null ? `${(drop * 100).toFixed(1)}% below now, LT ${snap.ltBps / 100}%` : "no liquidation risk"}
            </span>
          </dd>
        </div>
      </dl>
    </section>
  );
}

/** Inline SVG HF history with trigger / target / 1.0 guide lines. No chart library. */
function Sparkline({ points, trigger, target }: { points: HfPoint[]; trigger: number; target: number }) {
  const finite = points.filter((p) => Number.isFinite(p.hf));
  const W = 240;
  const H = 72;
  if (finite.length < 2) {
    return (
      <div className="spark spark-empty muted small" role="img" aria-label="HF history: collecting data">
        HF history builds while this page is open
      </div>
    );
  }
  const hs = finite.map((p) => p.hf);
  const lo = Math.min(1, ...hs) - 0.05;
  const hi = Math.max(target + 0.1, ...hs) + 0.05;
  const t0 = finite[0].t;
  const span = Math.max(1, finite[finite.length - 1].t - t0);
  const x = (t: number) => ((t - t0) / span) * W;
  const y = (hf: number) => H - ((hf - lo) / (hi - lo)) * H;
  const d = finite.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.hf).toFixed(1)}`).join("");
  const guide = (v: number, cls: string) => <line className={cls} x1={0} x2={W} y1={y(v)} y2={y(v)} />;
  const minHf = Math.min(...hs);
  const lastHf = hs[hs.length - 1];
  return (
    <svg
      className="spark"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`HF history, ${finite.length} samples: low ${minHf.toFixed(3)}, now ${lastHf.toFixed(3)}`}
    >
      {guide(target, "g-target")}
      {guide(trigger, "g-trigger")}
      {guide(1, "g-liq")}
      <path d={d} className="spark-line" />
    </svg>
  );
}

export function Skeleton({ title }: { title: string }) {
  return (
    <section className="card" aria-busy="true" aria-label={`${title}, loading`}>
      <h2>{title}</h2>
      <div className="skeleton" />
      <div className="skeleton short" />
    </section>
  );
}
