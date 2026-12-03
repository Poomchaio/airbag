import assert from "node:assert/strict";
import { test } from "node:test";
import { divergence, priceFromSqrt } from "../src/uniswap.ts";

test("slot0 sqrtPriceX96 -> WETH price in USDC (mainnet pool: token0 USDC 6 dec, token1 WETH 18 dec)", () => {
  const p = priceFromSqrt(2033175033125977443443166448451584n, 6, 18, true); // real slot0 read 2026-12-03
  assert.ok(p > 1400 && p < 1600, `got ${p}`);
  assert.ok(Math.abs(priceFromSqrt(2033175033125977443443166448451584n, 6, 18, false) * p - 1) < 1e-9);
});

test("divergence compares percent moves, not absolute prices", () => {
  assert.equal(divergence(3000, 3000, 1517, 1517).flagged, false); // mock $3000 vs real $1517: same move (0%)
  assert.equal(divergence(2700, 3000, 1370, 1517).flagged, false); // both about -10%
  const d = divergence(1800, 3000, 1517, 1517); // mock crash -40%, Uniswap flat
  assert.equal(d.flagged, true);
  assert.equal(Math.round(d.gapPct), 40);
  assert.equal(divergence(2925, 3000, 1517, 1517).flagged, false); // -2.5% gap under the 3% threshold
});

test("divergence threshold: just over 3% gap flags, just under does not; both directions", () => {
  assert.equal(divergence(96.9, 100, 100, 100).flagged, true);
  assert.equal(divergence(97.1, 100, 100, 100).flagged, false);
  assert.equal(divergence(100, 100, 96.9, 100).flagged, true, "uniswap crash, oracle flat");
  assert.equal(divergence(103.1, 100, 100, 100).flagged, true, "oracle pumped");
});
