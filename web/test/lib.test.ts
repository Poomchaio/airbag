import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeMessage, hfLevel, liquidationPrice, presetFor, profileError } from "../src/lib.ts";

test("hfLevel bands follow the owner profile", () => {
  assert.equal(hfLevel(1.8, 1.5, 1.7), "safe");
  assert.equal(hfLevel(1.7, 1.5, 1.7), "safe");
  assert.equal(hfLevel(1.6, 1.5, 1.7), "watch");
  assert.equal(hfLevel(1.3, 1.5, 1.7), "risk");
  assert.equal(hfLevel(1.05, 1.5, 1.7), "critical");
  assert.equal(hfLevel(Infinity, 1.5, 1.7), "none");
});

test("liquidationPrice: 10 WETH collateral, 15k USDC debt, LT 0.8 -> 1875", () => {
  assert.equal(liquidationPrice({ cV: 10, cS: 0, dV: 0, dS: 15000, pS: 1, lt: 0.8 }), 1875);
  assert.equal(liquidationPrice({ cV: 10, cS: 0, dV: 0, dS: 0, pS: 1, lt: 0.8 }), null);
});

test("profileError mirrors setRiskProfile", () => {
  assert.equal(profileError(1.5, 1.7), null);
  assert.ok(profileError(1.1, 1.7));
  assert.ok(profileError(1.7, 1.7));
  assert.ok(profileError(1.5, 3.1));
  assert.equal(presetFor(1.8, 2.0), "conservative");
  assert.equal(presetFor(1.6, 2.0), "custom");
});

test("decodeMessage keeps only typed known fields", () => {
  const b64 = Buffer.from(JSON.stringify({ type: "action", hf: 1.4, signals: ["a", 3], evil: "<img>", amount: 5 })).toString("base64");
  const { msg } = decodeMessage(b64);
  assert.deepEqual(msg, { type: "action", hf: 1.4, signals: ["a"] });
  assert.equal(decodeMessage(Buffer.from("not json").toString("base64")).msg, null);
});
