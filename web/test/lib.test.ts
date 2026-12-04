import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeMessage, hfLevel, liquidationPrice, parseProfile, presetFor } from "../src/lib.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");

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

test("parseProfile mirrors setRiskProfile on the exact wei values", () => {
  assert.deepEqual(parseProfile("1.5", "1.7"), { args: [15n * 10n ** 17n, 17n * 10n ** 17n] });
  assert.deepEqual(parseProfile("1.33", "1.4"), { args: [133n * 10n ** 16n, 14n * 10n ** 17n] }); // off the 0.05 grid is fine
  assert.deepEqual(parseProfile("1.2", "3"), { args: [12n * 10n ** 17n, 3n * 10n ** 18n] }); // both bounds inclusive
  assert.ok("error" in parseProfile("1.19999", "1.7"));
  assert.ok("error" in parseProfile("1.7", "1.7"));
  assert.ok("error" in parseProfile("1.5", "3.000000000000000001"));
  assert.ok("error" in parseProfile("1.5e0", "1.7")); // exponent: rejected, never thrown
  assert.ok("error" in parseProfile("", "1.7"));
  assert.ok("error" in parseProfile("-1.5", "1.7"));
  assert.equal(presetFor(1.8, 2.0), "conservative");
  assert.equal(presetFor(1.6, 2.0), "custom");
});

test("decodeMessage keeps only typed known fields", () => {
  const { msg } = decodeMessage(b64(JSON.stringify({ type: "action", hf: 1.4, signals: ["a", 3], evil: "<img>", amount: 5 })));
  assert.deepEqual(msg, { type: "action", hf: 1.4, signals: ["a"] });
  assert.equal(decodeMessage(b64("not json")).msg, null);
  assert.equal(decodeMessage(b64("not json")).raw, "not json");
  assert.deepEqual(decodeMessage("%%% not base64"), { msg: null, raw: "" });
  assert.equal(decodeMessage(b64("[1,2]")).msg, null);
  assert.equal(decodeMessage(b64("42")).msg, null);
  assert.equal(decodeMessage(b64("null")).msg, null);
});
