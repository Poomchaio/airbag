import assert from "node:assert/strict";
import { test } from "node:test";
import { riskProfile } from "../src/chain.ts";

test("risk profile: onchain values, or the Balanced default when the wallet has no getters", () => {
  assert.deepEqual(riskProfile(1_800_000_000_000_000_000n, 2_000_000_000_000_000_000n), { triggerHf: 1.8, targetHf: 2, profileOnchain: true });
  assert.deepEqual(riskProfile(undefined, undefined), { triggerHf: 1.5, targetHf: 1.7, profileOnchain: false, profileIssue: "wallet has no triggerHf/targetHf getters" });
  assert.equal(riskProfile(1_300_000_000_000_000_000n, undefined).profileOnchain, false, "half a profile is no profile");
});

test("risk profile: values outside 1.2 <= trigger < target <= 3 keep the last good profile and flag it", () => {
  const e18 = (x: number) => BigInt(Math.round(x * 1000)) * 10n ** 15n;
  const last = riskProfile(e18(1.8), e18(2.0));
  for (const [t, g] of [[1.1, 1.5], [1.6, 1.6], [1.7, 1.5], [1.5, 3.1], [0, 0]]) {
    const r = riskProfile(e18(t), e18(g), last);
    assert.equal(r.profileOnchain, false, `${t}/${g}`);
    assert.match(r.profileIssue!, /invalid/);
    assert.deepEqual([r.triggerHf, r.targetHf], [1.8, 2.0], "keeps last good");
  }
  assert.deepEqual([riskProfile(e18(0), e18(0)).triggerHf, riskProfile(e18(0), e18(0)).targetHf], [1.5, 1.7], "no last good: default");
  assert.equal(riskProfile(e18(1.2), e18(3)).profileOnchain, true, "bounds inclusive like the wallet");
});
