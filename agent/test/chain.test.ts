import assert from "node:assert/strict";
import { test } from "node:test";
import { riskProfile } from "../src/chain.ts";

test("risk profile: onchain values, or the Balanced default when the wallet has no getters", () => {
  assert.deepEqual(riskProfile(1_800_000_000_000_000_000n, 2_000_000_000_000_000_000n), { triggerHf: 1.8, targetHf: 2, profileOnchain: true });
  assert.deepEqual(riskProfile(undefined, undefined), { triggerHf: 1.5, targetHf: 1.7, profileOnchain: false });
  assert.equal(riskProfile(1_300_000_000_000_000_000n, undefined).profileOnchain, false, "half a profile is no profile");
});
