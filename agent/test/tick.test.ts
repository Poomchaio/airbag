// One-shot (stateless) tick: cooldown derived from chain data, cross-check baseline = seed price vs Uniswap now.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

process.env.PLANNER = "rules"; // no LLM in tests
process.env.DATA_DIR = mkdtempSync(`${tmpdir()}/airbag-tick-`); // reasoning files + local log
const { cooldownStartMs } = await import("../src/safety.ts");
const { freshState, tick, SEED_ORACLE_USD } = await import("../src/tick.ts");
type State = import("../src/safety.ts").State;

const WETH = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const USDC = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";
// The demo wallet at mWETH = price: 10 mWETH collateral, 15k mUSDC debt, idle 2 mWETH + 2k mUSDC, Deploy.s.sol caps.
const state = (price: number): State => ({
  hf: (10 * price * 0.8) / 15_000, collateralUsd: 10 * price, debtUsd: 15_000, liqThreshold: 0.8, priceColl: price, priceDebt: 1,
  idleColl: 2, idleDebt: 2_000, capColl: { maxPerTx: 1, remaining: 3 }, capDebt: { maxPerTx: 500, remaining: 2_000 },
  slippageBps: 100, triggerHf: 1.5, targetHf: 1.7, profileOnchain: true, paused: false, collAsset: WETH, debtAsset: USDC,
});

function fakeChain(price: number) {
  const sent: string[] = [];
  const chain = {
    chainId: 296,
    dep: {},
    agentAddress: "0x0",
    readState: async () => ({ ...state(price), hf: state(price).hf + sent.length * 0.05 }), // each landed tx lifts HF
    execute: async (action: string, amount: string) => (sent.push(`${action} ${amount}`), { hash: "0xabc" as const, status: "success" as const }),
    lastActionMs: async () => 0,
  };
  const logged: string[] = [];
  const log = Object.assign(
    (type: string, f: { detail?: string } = {}, o: { localOnly?: boolean } = {}) => void logged.push(`${type}${o.localOnly ? " (local)" : ""} ${f.detail ?? ""}`),
    { flush: async () => ({ seqs: [], pending: 0 }) },
  );
  // Real ETH flat at $1500 during the demo.
  return { sent, logged, deps: { chain: chain as never, log: log as never, uniswap: async () => 1500, oneShot: true } };
}

test("cooldown start from chain: newest action block time, else the scanned range's first block", () => {
  const now = 1_000_000_000;
  assert.equal(cooldownStartMs({ lastEventMs: now - 30_000, rangeStartMs: now - 2e6 }), now - 30_000);
  // No action in range: the last one is older than the first block (33 min of Hedera blocks -> cooled; a few fast
  // anvil blocks -> still cooling, fail closed).
  assert.equal(cooldownStartMs({ rangeStartMs: now - 2_000_000 }), now - 2_000_000);
  assert.equal(cooldownStartMs({ rangeStartMs: now - 5_000 }), now - 5_000);
});

test("one-shot crash below triggerHf: seed baseline flags oracle_divergence, rules plan a capped rescue (never deleverage), tx sent", async () => {
  const { sent, logged, deps } = fakeChain(2250); // -25%: HF 1.2, under trigger 1.5, above the 1.1 floor
  const st = freshState({ lastActionMs: 0, baseOracle: SEED_ORACLE_USD });
  const r = await tick(deps, st);
  assert.equal(r.oracleDivergence, true);
  assert.ok(r.triggers.includes("oracle_divergence") && r.triggers.includes("hf<1.5"), r.triggers.join());
  assert.equal(r.decision?.kind, "planner");
  assert.equal(r.decision?.action, "supply_collateral"); // 1 mWETH lifts HF most within caps; deleverage is off the table
  assert.deepEqual(sent, ["supply_collateral 1"]);
  assert.equal(r.tx?.status, "success");
  assert.equal(r.tx?.hfSource, "onchain");
  assert.equal(r.tx?.hfAfter, 1.25);
  assert.match(r.reason, /HF now 1\.250$/);
  // Fresh state re-detects the episode on every call: its alerts stay local so button presses do not flood HCS.
  assert.ok(logged.some((l) => l.startsWith("alert (local) oracle_divergence")));
  assert.ok(logged.some((l) => l.startsWith("alert (local) target_unreachable")));
  assert.ok(logged.some((l) => l.startsWith("action")) && !logged.some((l) => /^(trigger|proposal|verdict|action) \(local\)/.test(l)));
  assert.ok(st.lastActionMs > 0);
});

test("one-shot at seed price: no divergence, no trigger, no tx", async () => {
  const { sent, deps } = fakeChain(SEED_ORACLE_USD); // HF 1.6 >= 1.5
  const r = await tick(deps, freshState({ baseOracle: SEED_ORACLE_USD }));
  assert.equal(r.oracleDivergence, false);
  assert.deepEqual(r.triggers, []);
  assert.equal(r.decision, undefined);
  assert.deepEqual(sent, []);
});

test("one-shot below the emergency floor: floor acts unless the chain-derived cooldown is still running", async () => {
  const a = fakeChain(1968.75); // HF 1.05
  const r = await tick(a.deps, freshState({ baseOracle: SEED_ORACLE_USD }));
  assert.equal(r.decision?.kind, "emergency");
  assert.equal(a.sent.length, 1);

  const b = fakeChain(1968.75);
  const cooling = await tick(b.deps, freshState({ baseOracle: SEED_ORACLE_USD, lastActionMs: Date.now() - 30_000 }));
  assert.equal(cooling.decision, undefined);
  assert.match(cooling.reason, /^cooldown/);
  assert.deepEqual(b.sent, []);
});

test("HF after a tx: re-reads while the RPC still shows the pre-tx HF, else falls back to the simulated HF (labelled)", async () => {
  const { hfAfterTx } = await import("../src/tick.ts");
  const reads = [1.26, 1.26, 1.303];
  const lagged = await hfAfterTx(async () => reads.shift()!, 1.26, 1.303, Date.now() + 1_000, 1);
  assert.deepEqual(lagged, { hf: 1.303, source: "onchain" });
  const stuck = await hfAfterTx(async () => 1.26, 1.26, 1.303, Date.now() + 20, 5); // never catches up within the budget
  assert.deepEqual(stuck, { hf: 1.303, source: "simulated" });
  const erroring = await hfAfterTx(async () => Promise.reject(new Error("Missing or invalid parameters")), 1.26, 1.303, Date.now() + 20, 5);
  assert.equal(erroring.source, "simulated");
});
