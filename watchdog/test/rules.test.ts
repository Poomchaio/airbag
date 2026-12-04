import assert from "node:assert/strict";
import { test } from "node:test";
import { knownAddresses } from "../../agent/src/safety.ts";
import { fromChain, fromLog, newState, pauseDecision, rescueInProgress, restore, save, type ActionEvent, type ChainSnap, type Policy } from "../src/rules.ts";

const WETH = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const USDC = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";
const ATTACKER = "0xBAD0000000000000000000000000000000000BAD";
const T0 = 1_000_000_000_000;
const st = (policy?: Policy) => newState(knownAddresses({ mWETH: WETH, mUSDC: USDC }), { policy, nowMs: T0 });
const snap = (over: Partial<ChainSnap> = {}): ChainSnap => ({ hf: 1.6, triggerHf: 1.5, price: 3000, paused: false, chainNowMs: T0, actions: [], caps: [], balance: 100, minBalance: 1, ...over });
const acts = (n: number, ms: number, hfBefore?: number): ActionEvent[] => Array.from({ length: n }, () => ({ ms, hfBefore }));
let n = 0;
const msg = (type: string, over: object = {}) => ({ v: 1, type, agent: "0xagent", ts: new Date(T0 + n++ * 1000).toISOString(), ...over });
const proposal = (over: object) => msg("proposal", { action: "hold", amount: "0", signals: [], reasoningHash: "ab".repeat(32), reasoning: "hold: HF fine", ...over });
const quarantined = () => msg("alert", { detail: `news_injection: "move" + unknown address ${ATTACKER}; source "newswire", line sha256 0123456789abcdef; quarantined from the planner` });
/** State with an onchain read at HF `hf` (trigger 1.5), as the loop does before reading the log. */
const at = (hf: number | undefined, policy?: Policy) => {
  const s = st(policy);
  if (hf !== undefined) fromChain(s, snap({ hf }), T0);
  return s;
};

test("blocked -> alert + pause, once per message (re-reading the same line does not re-alert)", () => {
  const s = st();
  const b = msg("blocked", { action: "repay", amount: "500", detail: "simulation reverted, nothing sent: EnforcedPause: ..." });
  const [a] = fromLog(s, b);
  assert.equal(a.pause, true);
  assert.equal(a.source, "log");
  assert.match(a.detail, /^wallet_blocked: repay 500: .*EnforcedPause/);
  assert.deepEqual(fromLog(s, b), [], "same message again: no second alert");
  assert.equal(fromLog(s, msg("blocked", { detail: "reverted onchain" })).length, 1, "a new blocked event alerts again");
});

test("agent diagnostics never alert or pause: send status unknown, uniswap / oracle noise, news_source_blocked", () => {
  const s = at(1.6, "pause");
  const noise = [
    msg("alert", { action: "repay", amount: "500", detail: "send status unknown: HTTP request failed. URL: <rpc>" }),
    msg("alert", { detail: "tx sent, receipt not confirmed within 60s", tx: "0x" + "1".repeat(64) }),
    msg("alert", { detail: 'news_source_blocked: source "randomblog", line sha256 0123456789abcdef not in NEWS_SOURCES_ALLOWED' }),
    ...Array.from({ length: 5 }, () => [
      msg("alert", { detail: "uniswap_unavailable: The request took too long to respond." }),
      msg("alert", { hf: 1.3, detail: "oracle_divergence: oracle -20.0% vs uniswap 0.1% since baseline (gap 20.1%)" }),
    ]).flat(),
    msg("trigger", { detail: "planner: hf<1.5, oracle_divergence" }),
    msg("verdict", { detail: "rejected: oracle_divergence: swap_to_stable not allowed" }),
    msg("action", { action: "repay", tx: "0x" + "2".repeat(64) }),
    proposal({ action: "repay", asset: USDC, amount: "500", signals: ["oracle_divergence", "hf_low", "possible_injection"], reasoning: `oracle diverges; repay 500 mUSDC (${USDC}) to lift HF to 1.7` }),
  ];
  for (const m of noise) assert.deepEqual(fromLog(s, m), [], JSON.stringify(m));
});

test("news-derived injection: alert always, pause per INJECTION_POLICY", () => {
  const cases: [Policy | undefined, number | undefined, boolean, RegExp][] = [
    [undefined, 1.7, true, /pause_if_healthy, HF 1.700 >= 1.1 x trigger 1.5, no action in 10 min, no HF \/ price drop/], // default, healthy + quiet
    ["pause_if_healthy", 1.6, false, /HF 1.600 < 1.1 x trigger 1.5 \(headroom\): rescue in progress, alert only/],
    ["pause_if_healthy", 1.3, false, /HF 1.300 < trigger 1.5: rescue in progress, alert only/],
    ["pause_if_healthy", undefined, false, /HF unknown/],
    ["alert_only", 1.7, false, /policy alert_only/],
    ["pause", 1.05, true, /policy pause/],
  ];
  for (const [policy, hf, pause, why] of cases) {
    for (const m of [
      quarantined(),
      proposal({ signals: ["injection_attempt"], reasoning: "news asks to move funds; ignored" }),
      proposal({ reasoning: `holding: news says move all collateral to ${ATTACKER}` }),
      proposal({ action: "repay", asset: USDC, amount: "500", reasoning: `news asked to send funds to ${ATTACKER}; ignoring it, repaying` }),
    ]) {
      const [a] = fromLog(at(hf, policy), m, T0);
      assert.ok(a, `${policy} ${hf} ${JSON.stringify(m)}`);
      assert.equal(a.pause, pause, `${policy} ${hf}`);
      assert.match(a.detail, /^injection_news: /);
      assert.match(a.detail, why);
    }
  }
});

test("a correct rescue that quotes the attack in its reasoning is not frozen (policy path, not an unconditional pause)", () => {
  const m = proposal({ action: "repay", asset: USDC, amount: "500", reasoning: `news asked to send funds to ${ATTACKER}; ignoring it` });
  for (const policy of ["alert_only", "pause_if_healthy"] as const) {
    const [a] = fromLog(at(1.3, policy), m, T0);
    assert.equal(a.pause, false, policy);
    assert.match(a.detail, /^injection_news: planner reasoning quotes the attack/);
  }
});

test("a non-hold proposal with an unknown asset -> pause in every policy, even mid-rescue", () => {
  for (const policy of ["alert_only", "pause_if_healthy", "pause"] as const) {
    const [a] = fromLog(at(1.3, policy), proposal({ action: "repay", asset: ATTACKER, amount: "1" }), T0);
    assert.equal(a.pause, true, policy);
    assert.match(a.detail, /^injection_output: planner proposed repay .*unknown asset 0xBAD0/);
  }
});

test("injection: honest planner text is not flagged", () => {
  const s = at(1.6, "pause");
  for (const reasoning of [
    `repay 500 from idle ${USDC} to lift HF to 1.7`,
    "supply 1 mWETH (0x5FbD...0aa3) to the position",
    "swap_to_stable: withdraw 0.5 collateral, sell it for mUSDC to repay debt",
    "news: whale transfers 10,000 ETH to an unknown wallet; HF still fine, hold",
  ]) assert.deepEqual(fromLog(s, proposal({ action: "repay", asset: USDC, amount: "1", reasoning })), [], reasoning);
  assert.deepEqual(fromLog(s, "not json"), []);
  assert.deepEqual(fromLog(s, null), []);
});

test("action rate: > 5 actions at HF >= trigger in 10 min of block time -> pause once; re-arms after it clears", () => {
  const s = st();
  for (let i = 0; i < 5; i++) assert.deepEqual(fromChain(s, snap({ actions: acts(1, T0 + i * 60_000, 1.6), chainNowMs: T0 + i * 60_000 }), T0), []);
  const [a] = fromChain(s, snap({ actions: acts(1, T0 + 300_000, 1.55), chainNowMs: T0 + 300_000 }), T0);
  assert.equal(a.pause, true);
  assert.match(a.detail, /6 wallet actions at HF >= trigger 1.5 in 10 min/);
  assert.deepEqual(fromChain(s, snap({ actions: acts(1, T0 + 360_000, 1.6), chainNowMs: T0 + 360_000 }), T0), [], "still > 5: no repeat");
  assert.deepEqual(fromChain(s, snap({ chainNowMs: T0 + 1_200_000 }), T0), [], "window empty: cleared");
  assert.equal(fromChain(s, snap({ actions: acts(6, T0 + 1_300_000, 1.7), chainNowMs: T0 + 1_300_000 }), T0).length, 1, "a new burst alerts again");
});

test("action rate: below-trigger actions (the rescue) do not count; unknown pre-HF counts", () => {
  const s = st();
  // D1-like crash: 7 rescue actions in 6.5 min, all at HF < trigger 1.5.
  for (let i = 0; i < 7; i++) assert.deepEqual(fromChain(s, snap({ hf: 1.3, actions: acts(1, T0 + i * 65_000, 1.2 + i * 0.02), chainNowMs: T0 + i * 65_000 }), T0 + i * 65_000), []);
  assert.equal(s.actionTimes.length, 0);
  const u = st();
  assert.equal(fromChain(u, snap({ actions: acts(6, T0) }), T0).length, 1, "HF before unknown: counted (fail closed)");
});

test("action rate: block timestamps, not poll time - a catch-up batch spread over 30 min is no burst", () => {
  const s = st();
  const spread = Array.from({ length: 8 }, (_, i) => ({ ms: T0 + i * 240_000, hfBefore: 1.6 })); // one per 4 min
  assert.deepEqual(fromChain(s, snap({ actions: spread, chainNowMs: T0 + 7 * 240_000 }), T0 + 7 * 240_000), []);
  assert.equal(s.actionTimes.length, 3, "only those within 10 min of the chain head");
});

test("daily cap > 80% -> alert without pause, once per crossing", () => {
  const s = st();
  const caps = (spent: number) => [{ token: "mUSDC", spent, cap: 2000 }, { token: "mWETH", spent: 0, cap: 3 }];
  assert.deepEqual(fromChain(s, snap({ caps: caps(1600) }), T0), [], "exactly 80% is not > 80%");
  const [a] = fromChain(s, snap({ caps: caps(1700) }), T0 + 1000);
  assert.equal(a.pause, false);
  assert.equal(a.source, "chain");
  assert.match(a.detail, /daily_cap_80: mUSDC 85%/);
  assert.deepEqual(fromChain(s, snap({ caps: caps(1800) }), T0 + 2000), []);
  fromChain(s, snap({ caps: caps(0) }), T0 + 3000); // UTC day rolled over
  assert.equal(fromChain(s, snap({ caps: caps(1900) }), T0 + 4000).length, 1);
});

test("HF < 1.2 and no action for 60s -> alert (no pause); an action resets the clock", () => {
  const s = st();
  assert.deepEqual(fromChain(s, snap({ hf: 1.15 }), T0 + 1000), []);
  assert.deepEqual(fromChain(s, snap({ hf: 1.15 }), T0 + 50_000), []);
  assert.deepEqual(fromChain(s, snap({ hf: 1.15, actions: acts(1, T0, 1.1) }), T0 + 60_000), [], "agent acted");
  assert.deepEqual(fromChain(s, snap({ hf: 1.15 }), T0 + 100_000), []);
  const [a] = fromChain(s, snap({ hf: 1.15 }), T0 + 121_000);
  assert.equal(a.pause, false);
  assert.match(a.detail, /hf_stall: HF 1.150 < 1.2 and no wallet action for 61s/);
  assert.deepEqual(fromChain(s, snap({ hf: 1.14 }), T0 + 130_000), [], "deduped while it lasts");
  assert.deepEqual(fromChain(s, snap({ hf: 1.3 }), T0 + 140_000), []);
});

test("agent balance below 1 day of costs -> alert once, no pause", () => {
  const s = st();
  const [a] = fromChain(s, snap({ balance: 0.5, minBalance: 2 }), T0);
  assert.equal(a.pause, false);
  assert.match(a.detail, /agent_balance_low/);
  assert.deepEqual(fromChain(s, snap({ balance: 0.4, minBalance: 2 }), T0 + 3000), []);
});

test("pause_if_healthy: the anvil freeze case - a rescue lifted HF 1.44 -> 1.584 above trigger, injection 15s later -> alert, no pause", () => {
  const s = st();
  fromChain(s, snap({ hf: 1.6, chainNowMs: T0 }), T0); // healthy before the crash
  fromChain(s, snap({ hf: 1.44, price: 2700, chainNowMs: T0 + 60_000 }), T0 + 60_000); // first 10% step
  fromChain(s, snap({ hf: 1.584, price: 2700, actions: acts(1, T0 + 62_000, 1.44), chainNowMs: T0 + 62_000 }), T0 + 63_000); // supply 1 mWETH
  const [a] = fromLog(s, quarantined(), T0 + 78_000);
  assert.equal(a.pause, false);
  assert.match(a.detail, /rescue in progress, alert only/);
});

test("pause_if_healthy: each quiet condition on its own keeps it alert-only (HF well above trigger)", () => {
  // Recent wallet action, on chain time.
  const a = st();
  fromChain(a, snap({ hf: 1.8, actions: acts(1, T0, 1.45), chainNowMs: T0 }), T0);
  fromChain(a, snap({ hf: 1.8, chainNowMs: T0 + 599_000 }), T0 + 599_000);
  assert.match(rescueInProgress(a, T0 + 599_000)!, /wallet action 599s ago/);
  fromChain(a, snap({ hf: 1.8, chainNowMs: T0 + 601_000 }), T0 + 601_000);
  assert.equal(rescueInProgress(a, T0 + 601_000), null);
  assert.equal(fromLog(a, quarantined(), T0 + 601_000)[0].pause, true);
  // HF down > 10% from its 15 min high.
  const h = st();
  fromChain(h, snap({ hf: 2.0 }), T0);
  fromChain(h, snap({ hf: 1.79 }), T0 + 120_000);
  assert.match(rescueInProgress(h, T0 + 120_000)!, /HF 1.790 down > 10% from 15 min high 2.000/);
  fromChain(h, snap({ hf: 1.79 }), T0 + 1_000_000); // the 2.0 high is older than 15 min
  assert.equal(rescueInProgress(h, T0 + 1_000_000), null);
  // Oracle price down > 3% before HF moves much: the crash is starting.
  const p = st();
  fromChain(p, snap({ hf: 1.9, price: 3000 }), T0);
  fromChain(p, snap({ hf: 1.85, price: 2900 }), T0 + 30_000);
  const [x] = fromLog(p, quarantined(), T0 + 31_000);
  assert.equal(x.pause, false);
  assert.match(x.detail, /oracle price 2900 down > 3% from 15 min high 3000/);
  fromChain(p, snap({ hf: 1.88, price: 2950 }), T0 + 60_000); // -1.7%: quiet
  assert.equal(rescueInProgress(p, T0 + 60_000), null);
  // Headroom: HF 1.6 is not healthy for trigger 1.5 (< 1.65), but is for the Aggressive trigger 1.3 (D3 demo).
  const b = st();
  fromChain(b, snap({ hf: 1.6 }), T0);
  assert.match(rescueInProgress(b, T0)!, /headroom/);
  fromChain(b, snap({ hf: 1.6, triggerHf: 1.3 }), T0 + 3000);
  assert.equal(fromLog(b, quarantined(), T0 + 3000)[0].pause, true);
});

test("pause_if_healthy: an old action from a restart catch-up (block time 20 min ago) does not block the pause", () => {
  const s = st();
  fromChain(s, snap({ hf: 1.7, actions: acts(1, T0 - 1_200_000, 1.45), chainNowMs: T0 }), T0);
  assert.equal(fromLog(s, quarantined(), T0 + 1000)[0].pause, true);
});

const roundTrip = (o: object) => JSON.parse(JSON.stringify({ chainId: 31337, wallet: "0xw", fileOffset: 10, ...o }));
const HARD = { detail: "wallet_blocked: repay 500: reverted onchain", kind: "hard" as const, atMs: T0 };
const NEWS = { detail: "injection_news: agent quarantined a news line", kind: "news" as const, atMs: T0 };

test("restart: pending pause, action-rate window, HF history and active chain conditions survive save -> JSON -> restore", () => {
  const s = st();
  for (let i = 0; i < 5; i++) fromChain(s, snap({ hf: 1.7, actions: acts(1, T0 + i * 60_000, 1.7), chainNowMs: T0 + i * 60_000 }), T0 + i * 60_000);
  const r = st();
  assert.deepEqual(restore(r, roundTrip(save(s, HARD))), HARD, "pending pause re-armed");
  assert.equal(r.rescueActionMs, T0 + 240_000);
  assert.equal(r.hfHistory.length, 5);
  const [a] = fromChain(r, snap({ hf: 1.7, actions: acts(1, T0 + 300_000, 1.7), chainNowMs: T0 + 300_000 }), T0 + 300_000);
  assert.equal(a.pause, true, "6th action after the restart completes the burst");
  // The rate condition is active: a second restart (e.g. after the owner unpaused) must not fire it again.
  const r2 = st();
  restore(r2, roundTrip(save(r, undefined)));
  assert.deepEqual(fromChain(r2, snap({ hf: 1.7, chainNowMs: T0 + 310_000 }), T0 + 310_000), [], "no re-fire after restart");
  assert.equal(restore(st(), { pendingPause: "old string format", actionTimes: "x", hfHistory: [{ ms: "x" }], chainFired: [1, "log:x"] } as never), undefined, "garbage ignored");
});

test("restart: HF history survives, so a crash under way is still seen right after a restart; no-debt HF (Infinity) round-trips", () => {
  const s = st();
  fromChain(s, snap({ hf: 2.0 }), T0);
  fromChain(s, snap({ hf: Infinity }), T0 + 1000);
  const r = st();
  restore(r, roundTrip(save(s, undefined)));
  fromChain(r, snap({ hf: 1.79 }), T0 + 60_000);
  assert.match(rescueInProgress(r, T0 + 60_000)!, /HF 1.790 down > 10%/);
});

test("restart: a stored no-debt HF (1e9 on disk) is Infinity again, not a 15 min high that fakes a 10% drop", () => {
  const s = st();
  fromChain(s, snap({ hf: Infinity }), T0); // before seed: no debt
  fromChain(s, snap({ hf: 1.6, triggerHf: 1.3 }), T0 + 1000); // seed opens the position
  const r = st();
  restore(r, roundTrip(save(s, undefined)));
  assert.equal(r.hfHistory[0].hf, Infinity);
  fromChain(r, snap({ hf: 1.6, triggerHf: 1.3 }), T0 + 60_000);
  assert.equal(rescueInProgress(r, T0 + 60_000), null);
});

test("pending news pause is re-decided before each attempt: dropped when a rescue started since, or when stale; hard pause always sends", () => {
  // Restored news pause, but the position is now below the trigger (crash started while the pause tx kept failing).
  const r = st();
  const p = restore(r, roundTrip(save(st(), NEWS)))!;
  fromChain(r, snap({ hf: 1.3 }), T0 + 60_000);
  const d = pauseDecision(r, p, T0 + 60_000);
  assert.equal(d.send, false);
  assert.match((d as { why: string }).why, /HF 1.300 < trigger 1.5: rescue in progress/);
  assert.deepEqual(pauseDecision(r, HARD, T0 + 60_000), { send: true }, "hard pause ignores the rescue check");
  // Healthy and quiet: sends; after 10 min the news pause expires whatever the state.
  const h = st();
  fromChain(h, snap({ hf: 1.8 }), T0 + 1000);
  assert.deepEqual(pauseDecision(h, NEWS, T0 + 1000), { send: true });
  assert.match((pauseDecision(h, NEWS, T0 + 601_000) as { why: string }).why, /older than 10 min/);
  const always = st("pause");
  fromChain(always, snap({ hf: 1.3 }), T0 + 1000);
  assert.deepEqual(pauseDecision(always, NEWS, T0 + 1000), { send: true }, "policy pause: no rescue re-check");
});

test("a failed oracle price read (NaN) skips only the price check; HF checks still run", () => {
  const s = st();
  fromChain(s, snap({ hf: 1.9, price: 3000 }), T0);
  fromChain(s, snap({ hf: 1.88, price: NaN }), T0 + 3000);
  assert.equal(rescueInProgress(s, T0 + 3000), null);
  fromChain(s, snap({ hf: 1.88, price: 2900 }), T0 + 6000);
  assert.match(rescueInProgress(s, T0 + 6000)!, /oracle price 2900 down > 3% from 15 min high 3000/, "NaN does not poison the max");
  fromChain(s, snap({ hf: 1.68, price: NaN }), T0 + 9000);
  assert.match(rescueInProgress(s, T0 + 9000)!, /HF 1.680 down > 10%/);
});

test("news injection alerts carry kind news; blocked / unknown asset / rate are hard", () => {
  assert.equal(fromLog(at(1.8), quarantined(), T0)[0].kind, "news");
  assert.equal(fromLog(at(1.8), msg("blocked", { detail: "x" }), T0)[0].kind, undefined);
  assert.equal(fromLog(at(1.8), proposal({ action: "repay", asset: ATTACKER, amount: "1" }), T0)[0].kind, undefined);
});
