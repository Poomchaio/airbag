import assert from "node:assert/strict";
import { test } from "node:test";
import { changed, dnsName, lastActionText } from "../src/ens.ts";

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
