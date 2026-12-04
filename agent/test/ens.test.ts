import assert from "node:assert/strict";
import { test } from "node:test";
import { changed, dnsName, lastActionText, makeEnsUpdater } from "../src/ens.ts";

const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // anvil public test key 1

test("changed: only agent keys whose wanted value differs from the known onchain value", () => {
  assert.deepEqual(changed({ status: "active" }, { status: "active", lastAction: "none" }), {});
  assert.deepEqual(changed({ status: "paused" }, { status: "active" }), { status: "paused" });
  assert.deepEqual(changed({ status: "active", lastAction: "repay 1 mUSDC @ 0x1" }, {}), { status: "active", lastAction: "repay 1 mUSDC @ 0x1" });
  assert.deepEqual(changed({ description: "x" } as never, {}), {}); // owner keys are never written by the agent
});

test("lastAction text names the action, amount, spent asset and tx", () => {
  assert.equal(lastActionText("repay", "120", "0xabc"), "repay 120 mUSDC @ 0xabc");
  assert.equal(lastActionText("supply_collateral", "0.5", "0xdef"), "supply_collateral 0.5 mWETH @ 0xdef");
  assert.equal(lastActionText("swap_to_stable", "1", "0x1"), "swap_to_stable 1 mWETH @ 0x1");
});

test("dnsName: DNS wire format of the normalized name", () => {
  assert.equal(dnsName("Guardian.Airbag.eth"), "0x08677561726469616e0661697262616703657468" + "00");
});

test("updater never throws: a bad name disables it with one report", async () => {
  const errs: unknown[] = [];
  const u = makeEnsUpdater({ name: "bad..name", rpcUrl: "http://127.0.0.1:1", key: KEY, onError: (e) => errs.push(e) });
  u.update({ status: "paused" });
  await u.flush();
  assert.equal(errs.length, 1);
  assert.match(String(errs[0]), /ENS updates disabled/);
});

test("updater: one report per failure streak, queued updates coalesce, a throwing onError does not poison the queue", async () => {
  let calls = 0;
  const u = makeEnsUpdater({ name: "guardian.airbag.eth", rpcUrl: "http://127.0.0.1:1", key: KEY, onError: () => { calls++; throw new Error("boom"); } });
  for (let i = 0; i < 5; i++) u.update({ status: i % 2 ? "paused" : "active" }); // 1 running + 1 waiting, not 5
  assert.equal(await u.flush(10_000), true); // resolves (no unhandled rejection) and reports the queue drained
  assert.equal(calls, 1);
});
