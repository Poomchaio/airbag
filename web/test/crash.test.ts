import { test } from "node:test";
import assert from "node:assert/strict";
import { BORROW_TOPIC0, LIQUIDATION_TOPIC0, MIRROR_LOG_WINDOW_S, decodePoolLog, eventKey, liquidateOutcome, liquidationsFor, logWindows, type Borrow, type Liquidation } from "../src/lib.ts";

// Real mirror-node log of the twin's testnet liquidation (tx 0xc90f...a01a).
const realLog = {
  address: "0xbcfd023cf32ca705dfee2aa62bc7d8c5a8ac1f57",
  topics: [
    LIQUIDATION_TOPIC0,
    "0x00000000000000000000000063c6cc67be04054dfbfdb39680b8fee25a1579be",
    "0x0000000000000000000000009091f4aaf0f162f73fc155af263d2f7faf017eec",
    "0x0000000000000000000000005de86640248ffd7f48ff5859ab7970ced832cf5e",
  ],
  data: "0x00000000000000000000000000000000000000000000000000000001bf08eb000000000000000000000000000000000000000000000000003f9b4562148a555500000000000000000000000049d5931c88d3c3bdb3cbb2e15c5a631cc989dc7b",
  transaction_hash: "0xc90f45d48ad9d04bdd43a81af2738d56d021cd3dfa6fc56fbc69037ae7e9a01a",
  timestamp: "1796397815.467328934",
  index: 6,
};
// Borrow log shaped like the mirror's (the twin's seed borrow; tx hash and data are placeholders).
const realBorrow = {
  topics: [BORROW_TOPIC0, "0x0000000000000000000000009091f4aaf0f162f73fc155af263d2f7faf017eec", "0x0000000000000000000000005de86640248ffd7f48ff5859ab7970ced832cf5e"],
  data: "0x" + "00".repeat(32),
  transaction_hash: "0x841a45dd" + "00".repeat(28),
  timestamp: "1796350216.328268154",
  index: 1,
};
const liq = (over: Partial<Liquidation> = {}): Liquidation => ({ ...(decodePoolLog(realLog) as Liquidation), ...over });
const borrow = (over: Partial<Borrow> = {}): Borrow => ({ ...(decodePoolLog(realBorrow) as Borrow), ...over });
const TWIN = "0x5de86640248ffD7f48fF5859Ab7970CED832cf5e";
const WALLET = "0x67e956c35BfF597ADf7964a40f44E38e5eFd81AD";

test("decodePoolLog decodes the real testnet LiquidationCall and Borrow", () => {
  const l = decodePoolLog(realLog);
  assert.ok(l && l.kind === "liquidation");
  assert.equal(l.user, TWIN.toLowerCase());
  assert.equal(l.collateralAsset, "0x63c6cc67be04054dfbfdb39680b8fee25a1579be");
  assert.equal(l.debtAsset, "0x9091f4aaf0f162f73fc155af263d2f7faf017eec");
  assert.equal(l.debtCovered, 7_500_000_000n); // 7,500 mUSDC (6 decimals)
  assert.equal(l.collateralSeized, 0x3f9b4562148a5555n);
  assert.equal(l.liquidator, "0x49d5931c88d3c3bdb3cbb2e15c5a631cc989dc7b");
  assert.equal(l.tx, realLog.transaction_hash);
  assert.equal(eventKey(l), `${realLog.transaction_hash}:6`);
  assert.deepEqual(decodePoolLog(realBorrow), { kind: "borrow", user: TWIN.toLowerCase(), tx: realBorrow.transaction_hash, index: 1, consensus: realBorrow.timestamp });
});

test("decodePoolLog rejects other events and malformed logs", () => {
  assert.equal(decodePoolLog({ ...realLog, topics: ["0x" + "11".repeat(32), ...realLog.topics.slice(1)] }), null);
  assert.equal(decodePoolLog({ ...realLog, data: realLog.data.slice(0, -2) }), null);
  assert.equal(decodePoolLog({ ...realLog, transaction_hash: "javascript:alert(1)" }), null);
  assert.equal(decodePoolLog({ ...realLog, timestamp: "soon" }), null);
  assert.equal(decodePoolLog({ ...realLog, topics: realLog.topics.slice(0, 3) }), null);
  assert.equal(decodePoolLog({ ...realLog, index: "6" }), null);
  assert.equal(decodePoolLog({ ...realBorrow, topics: realBorrow.topics.slice(0, 2) }), null);
  assert.equal(decodePoolLog(null), null);
});

test("liquidationsFor: badge only on the liquidated user, totals and newest tx", () => {
  const a = liq();
  const b = liq({ debtCovered: 1n, collateralSeized: 2n, tx: "0x" + "ab".repeat(32), consensus: "1796397815.5" });
  assert.deepEqual(liquidationsFor([a], WALLET), { count: 0, debtCovered: 0n, collateralSeized: 0n, latest: undefined, previous: 0 });
  const s = liquidationsFor([b, a], TWIN);
  assert.equal(s.count, 2);
  assert.equal(s.debtCovered, a.debtCovered + 1n);
  assert.equal(s.latest?.tx, b.tx); // .5 s > .467328934 s, same second
});

test("liquidationsFor: a seed rebuild (later Borrow) clears the badge; older liquidations become 'previous'", () => {
  const seed1 = borrow(); // 1796350216: first seed
  const crash1 = liq(); // 1796397815: liquidated
  assert.equal(liquidationsFor([seed1, crash1], TWIN).count, 1); // the live testnet state today
  const seed2 = borrow({ consensus: "1796400000.000000001", tx: "0x" + "cd".repeat(32) });
  const s = liquidationsFor([seed1, crash1, seed2], TWIN);
  assert.equal(s.count, 0);
  assert.equal(s.previous, 1);
  assert.equal(s.latest, undefined);
  const crash2 = liq({ consensus: "1796400500.0", tx: "0x" + "ef".repeat(32), index: 3 });
  const t = liquidationsFor([crash2, seed2, crash1, seed1], TWIN);
  assert.deepEqual([t.count, t.previous, t.latest?.tx], [1, 1, crash2.tx]);
  // Same tx, same timestamp: log index orders them (borrow at index 2 before liquidation at index 3 -> current).
  assert.equal(liquidationsFor([borrow({ consensus: crash2.consensus, tx: crash2.tx, index: 2 }), crash2], TWIN).count, 1);
  // Another user's Borrow does not clear the twin's badge.
  assert.equal(liquidationsFor([seed1, crash1, borrow({ user: WALLET.toLowerCase(), consensus: "1796400000.0" })], TWIN).count, 1);
});

test("logWindows: mirror-sized 7-day windows that share their boundary second", () => {
  assert.deepEqual(logWindows(100, 200), [[100, 200]]);
  assert.deepEqual(logWindows(100.7, 200.2), [[100, 201]]); // whole seconds, covering both ends
  assert.deepEqual(logWindows(200, 100), []); // client clock behind the deploy block
  const w = logWindows(0, 3 * MIRROR_LOG_WINDOW_S);
  assert.equal(w.length, 3);
  assert.equal(w[0][0], 0);
  assert.equal(w[2][1], 3 * MIRROR_LOG_WINDOW_S);
  for (const [a, b] of w) assert.ok(b - a <= MIRROR_LOG_WINDOW_S);
  // lte:X is X.000000000 on the mirror: the next window must start at gte:X, not X+1, or a log at X.5 is lost.
  for (let i = 1; i < w.length; i++) assert.equal(w[i][0], w[i - 1][1]);
});

test("liquidateOutcome: pool refusal is a friendly 'refused', not an error", () => {
  // Exact revert data of eth_call liquidate(wallet) from the demo liquidator on testnet: HF 1.304150943396226415.
  assert.deepEqual(liquidateOutcome("HealthFactorNotBelowOne", [0x1219465f929f656fn], 6), {
    kind: "refused",
    text: "Refused by the lending pool: HealthFactorNotBelowOne (HF 1.30 >= 1)",
  });
  assert.match(liquidateOutcome("HealthFactorNotBelowOne", [10n ** 18n + 999n * 10n ** 13n], 6).text, /HF 1\.00 >= 1/); // 1.00999 floors, never "1.01"
  assert.match(liquidateOutcome("HealthFactorNotBelowOne", [2n ** 256n - 1n], 6).text, /no debt/);
  assert.equal(liquidateOutcome("ERC20InsufficientAllowance", [TWIN, 0n, 5n], 6).kind, "allowance");
  assert.deepEqual(liquidateOutcome("ERC20InsufficientBalance", [TWIN, 1_000_000n, 7_500_000_000n], 6), {
    kind: "error",
    text: "Not enough mUSDC: the connected account holds 1, this liquidation needs 7,500.",
  });
  assert.equal(liquidateOutcome("ZeroAmount", [], 6).kind, "refused");
  assert.equal(liquidateOutcome("Weird", [1n], 6).text, "Weird(1)");
});
