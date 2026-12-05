import { test } from "node:test";
import assert from "node:assert/strict";
import { COLL, CRASH_FLOOR, DEBT, IDLE_USDC, IDLE_WETH, LIQUIDATOR_USDC, MIN_SIGNER_HBAR, SEED_PRICE, USDC_PRICE, budgetOk, crashTarget, requestGate, demoGates, isDemoAction, planReset, type ResetState } from "../src/demo.ts";

const A = {
  wallet: "0x0000000000000000000000000000000000000001",
  pool: "0x0000000000000000000000000000000000000002",
  owner: "0x0000000000000000000000000000000000000003",
  liquidator: "0x0000000000000000000000000000000000000004",
  mWETH: "0x0000000000000000000000000000000000000005",
  mUSDC: "0x0000000000000000000000000000000000000006",
} as const;
const fresh = (): ResetState => ({
  wethPrice: SEED_PRICE,
  usdcPrice: USDC_PRICE,
  wallet: { coll: COLL, debt: DEBT, idleWeth: IDLE_WETH, idleUsdc: IDLE_USDC, paused: false, spentWeth: 0n, spentUsdc: 0n },
  twin: { coll: COLL, debt: DEBT },
  liquidatorUsdc: LIQUIDATOR_USDC,
});
const fns = (s: ResetState) => planReset(s, A).map((c) => `${c.to}.${c.fn}`);

test("crashTarget: -10% steps, clamped at the $1800 floor, refused at the floor", () => {
  const steps: bigint[] = [];
  for (let p: bigint | null = SEED_PRICE; p !== null; p = crashTarget(p)) steps.push(p);
  assert.deepEqual(steps.map((p) => Number(p) / 1e8), [3000, 2700, 2430, 2187, 1968.3, 1800]);
  assert.equal(crashTarget(CRASH_FLOOR), null);
  assert.equal(crashTarget(CRASH_FLOOR - 1n), null);
});

test("planReset: fresh state is a no-op (the API refuses)", () => {
  assert.deepEqual(planReset(fresh(), A), []);
});

test("planReset after a crash + agent repay + twin liquidation follows Seed.s.sol order", () => {
  const s = fresh();
  s.wethPrice = CRASH_FLOOR;
  // agent repaid 2000 mUSDC from idle and spent caps; wallet paused by the watchdog
  s.wallet = { ...s.wallet, debt: DEBT - 2_000n * 10n ** 6n, idleUsdc: 0n, spentUsdc: 2_000n * 10n ** 6n, paused: true };
  // twin liquidated: 7500 debt covered, 4.58 mWETH taken
  s.twin = { coll: 5_416_666_666_666_666_667n, debt: 7_500n * 10n ** 6n };
  s.liquidatorUsdc = LIQUIDATOR_USDC - 7_500n * 10n ** 6n;
  assert.deepEqual(fns(s), [
    "oracle.setPrice",
    "wallet.openPosition", // borrow 2000 back: lands in the wallet
    // idle mUSDC projected 0 + 2000 = 2000: nothing to mint
    "wallet.unpause",
    "wallet.resetSpent",
    "mUSDC.mint", // liquidator top-up
    "mWETH.mint",
    "mWETH.approve",
    "pool.deposit",
    "pool.borrow",
  ]);
  const borrow = planReset(s, A)[1];
  assert.deepEqual(borrow.args, [A.pool, A.mWETH, 0n, A.mUSDC, 2_000n * 10n ** 6n]);
});

test("planReset: extra collateral and idle go back to the owner (projected through the withdraw)", () => {
  const s = fresh();
  s.wallet = { ...s.wallet, coll: COLL + 10n ** 18n, debt: DEBT + 500n * 10n ** 6n, idleWeth: 0n };
  s.twin = undefined; // twin is not the owner's account: untouched
  const plan = planReset(s, A);
  assert.deepEqual(plan.map((c) => `${c.to}.${c.fn}`), ["mUSDC.mint", "wallet.ownerRepay", "wallet.ownerWithdrawCollateral", "mWETH.mint"]);
  assert.deepEqual(plan[3].args, [A.wallet, 10n ** 18n]); // 0 idle + 1 pulled -> mint 1 to reach 2
});

test("demoGates: buttons follow the snapshot", () => {
  const seed = demoGates({ wethPrice: 3000, twinHf: 1.6 });
  assert.equal(seed.crash, undefined);
  assert.equal(seed.wick, undefined);
  assert.ok(seed.recover && seed.liquidateTwin);
  const low = demoGates({ wethPrice: 1800, twinHf: 0.96 });
  assert.ok(low.crash && low.wick);
  assert.equal(low.recover, undefined);
  assert.equal(low.liquidateTwin, undefined);
  assert.ok(demoGates({ wethPrice: 2550, twinHf: 1.36 }).liquidateTwin);
});

test("isDemoAction validates the enum only", () => {
  assert.ok(isDemoAction("crash_step"));
  for (const v of ["CRASH_STEP", "", null, 1, { action: "reset" }, "__proto__"]) assert.equal(isDemoAction(v), false);
});

test("requestGate: JSON only, same-origin only, curl-style requests pass", () => {
  const ok = { contentType: "application/json", host: "airbag-two.vercel.app" };
  assert.equal(requestGate(ok), undefined);
  assert.equal(requestGate({ ...ok, contentType: "application/json; charset=utf-8", secFetchSite: "same-origin", origin: "https://airbag-two.vercel.app" }), undefined);
  assert.ok(requestGate({ ...ok, contentType: "text/plain" }));
  assert.ok(requestGate({ host: ok.host }));
  assert.ok(requestGate({ ...ok, secFetchSite: "cross-site" }));
  assert.ok(requestGate({ ...ok, secFetchSite: "same-site" }));
  assert.ok(requestGate({ ...ok, origin: "https://evil.example" }));
  assert.ok(requestGate({ ...ok, origin: "null" }));
});

test("budgetOk: refuses below the 30 HBAR floor", () => {
  assert.equal(budgetOk(MIN_SIGNER_HBAR), true);
  assert.equal(budgetOk(MIN_SIGNER_HBAR - 1n), false);
  assert.equal(budgetOk(0n), false);
});

test("planReset labels use at most 4 decimals", () => {
  const s = fresh();
  s.twin = { coll: 5_416_666_666_666_666_667n, debt: DEBT };
  assert.equal(planReset(s, A)[0].label, "Mint 4.5833 mWETH to the twin");
});

test("demoGates: a twin liquidated in this take says reset, not crash", () => {
  assert.equal(demoGates({ wethPrice: 1800, twinHf: 1.04, twinLiquidated: true }).liquidateTwin, "Twin already liquidated. Reset to run again.");
  assert.equal(demoGates({ wethPrice: 2430, twinHf: 1.296 }).liquidateTwin, "Twin HF is 1 or above: crash the price first.");
});
