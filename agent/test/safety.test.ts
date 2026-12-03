import assert from "node:assert/strict";
import { test } from "node:test";
import { check, rescue, simulate, type State } from "../src/safety.ts";
import { rulePlan, type Proposal } from "../src/planner.ts";

const WETH = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const USDC = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";

// The demo wallet: 10 mWETH collateral, 15k mUSDC debt, idle 2 mWETH + 2k mUSDC, Deploy.s.sol caps.
function state(price: number, over: Partial<State> = {}): State {
  const collateralUsd = 10 * price;
  const debtUsd = 15_000;
  return {
    hf: (collateralUsd * 0.8) / debtUsd,
    collateralUsd,
    debtUsd,
    liqThreshold: 0.8,
    priceColl: price,
    priceDebt: 1,
    idleColl: 2,
    idleDebt: 2_000,
    capColl: { maxPerTx: 1, remaining: 3 },
    capDebt: { maxPerTx: 500, remaining: 2_000 },
    slippageBps: 100,
    paused: false,
    collAsset: WETH,
    debtAsset: USDC,
    ...over,
  };
}
const ctx = { divergence: false, nowMs: 1_000_000, lastActionMs: 0 };
const p = (over: Partial<Proposal>): Proposal => ({
  action: "repay", asset: USDC, amount: "100", targetHealthFactor: 1.8, confidence: 0.8, reasoning: "x", signals: [], ...over,
});

test("HF simulation matches the pool math", () => {
  const s = state(1800); // HF 0.96
  assert.equal(s.hf.toFixed(3), "0.960");
  assert.equal(simulate(s, "repay", 500).hf.toFixed(4), (14_400 / 14_500).toFixed(4));
  assert.equal(simulate(s, "supply_collateral", 1).hf.toFixed(4), ((11 * 1800 * 0.8) / 15_000).toFixed(4));
  assert.ok(simulate(s, "swap_to_stable", 1).hfMid < 1, "deleverage withdraw leg breaks HF near 1");
});

test("emergency floor rescue at HF 0.96 picks one capped action that lifts HF above 1, no deleverage", () => {
  const r = rescue(state(1800), 1.3, true)!;
  assert.equal(r.action, "supply_collateral"); // repay 500 only reaches ~0.99; supply 1 mWETH reaches 1.056
  assert.equal(r.amount, 1);
  assert.ok(r.hfAfter > 1.05);
});

test("rescue prefers the cheapest action that reaches the target", () => {
  const r = rescue(state(2700), 1.5, true)!; // HF 1.44: repay needs ~600 (cap 500); supply ~0.42 mWETH reaches 1.5
  assert.equal(r.action, "supply_collateral");
  const r2 = rescue(state(2900), 1.6, true)!; // HF 1.547: repay ~500 reaches it
  assert.equal(r2.action, "repay");
  assert.ok(r2.amount <= 500);
});

test("rule plan holds above HF 1.5 and acts below", () => {
  assert.equal(rulePlan(state(3000), false).action, "hold");
  assert.notEqual(rulePlan(state(2400), false).action, "hold");
});

test("check: caps, asset, cooldown, pause, HF must improve", () => {
  const s = state(2400);
  assert.deepEqual(check(p({ action: "hold" }), s, ctx), { ok: true });
  assert.equal(check(p({}), s, ctx).ok, true);
  assert.match(String((check(p({ amount: "501" }), s, ctx) as { reason: string }).reason), /allowed/);
  assert.match(String((check(p({ asset: WETH }), s, ctx) as { reason: string }).reason), /not valid/);
  assert.match(String((check(p({ asset: "0x000000000000000000000000000000000000dEaD" }), s, ctx) as { reason: string }).reason), /not valid/);
  assert.match(String((check(p({}), s, { ...ctx, lastActionMs: ctx.nowMs - 10_000 }) as { reason: string }).reason), /cooldown/);
  assert.equal(check(p({}), state(2400, { paused: true }), ctx).ok, false);
  assert.equal(check(p({}), state(2400, { idleDebt: 50 }), ctx).ok, false, "cannot repay more than idle balance");
  assert.equal(check(p({ amount: "0" }), s, ctx).ok, false);
  assert.equal(check(p({ action: "swap_to_stable", asset: WETH, amount: "0.5" }), state(1800), ctx).ok, false, "deleverage near HF 1");
  assert.equal(check(p({ action: "swap_to_stable", asset: WETH, amount: "0.5" }), state(2700), ctx).ok, true);
});

test("check: oracle divergence blocks swap and requires acknowledgement", () => {
  const s = state(2400);
  const d = { ...ctx, divergence: true };
  assert.equal(check(p({ action: "swap_to_stable", asset: WETH, amount: "0.5", signals: ["oracle_divergence"] }), s, d).ok, false);
  assert.equal(check(p({}), s, d).ok, false, "must list oracle_divergence");
  assert.equal(check(p({ signals: ["oracle_divergence"], confidence: 0.5 }), s, d).ok, false, "needs confidence >= 0.6");
  assert.equal(check(p({ signals: ["oracle_divergence"] }), s, d).ok, true);
  assert.equal(check(rulePlan(s, true), s, d).ok, true, "rule plan acknowledges divergence itself");
});
