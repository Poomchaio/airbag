import { test } from "node:test";
import assert from "node:assert/strict";
import { checkIdentity, parseLastAction, parsePolicy, readPlan, type Facts, type Records } from "../src/identity.ts";

const USDC = "0x9091F4Aaf0f162f73fC155Af263d2F7Faf017Eec";
const WETH = "0x63c6cC67be04054DfBfdB39680B8fEe25a1579BE";
const AGENT = "0xbcfb201e43089b5f2eD28124027C7535135f0AEe";
const WALLET = "0x67e956c35BfF597ADf7964a40f44E38e5eFd81AD";
const TX = `0x${"ab".repeat(32)}`;

const records = (over: Records = {}): Records => ({
  "hedera.account": "0.0.11693533",
  "hedera.wallet": WALLET,
  "hedera.hcsTopic": "0.0.11713404",
  "policy.maxPerTx": `500 mUSDC@${USDC}, 1 mWETH@${WETH}`,
  "policy.dailyCap": `2000 mUSDC@${USDC}, 3 mWETH@${WETH}`,
  status: "active",
  lastAction: `repay 120 mUSDC @ ${TX}`,
  description: "Airbag guardian",
  ...over,
});
const facts = (over: Partial<Facts> = {}): Facts => ({
  wallet: { ok: true, agent: AGENT.toLowerCase(), paused: false },
  account: { ok: true, evm: AGENT.toLowerCase() },
  topic: { ok: true, payers: ["0.0.11693533", "0.0.11693533"], newestMs: 0 },
  tokens: {
    [USDC.toLowerCase()]: { ok: true, symbol: "mUSDC", maxPerTx: "500", dailyCap: "2000" },
    [WETH.toLowerCase()]: { ok: true, symbol: "mWETH", maxPerTx: "1", dailyCap: "3" },
  },
  tx: { ok: true, success: true, from: AGENT, to: WALLET.toLowerCase(), kinds: ["REPAY"] },
  ...over,
});
const byKey = (rows: ReturnType<typeof checkIdentity>) => Object.fromEntries(rows.map((r) => [r.key, r]));

test("records that match Hedera: every verified row is green, description is info", () => {
  const rows = byKey(checkIdentity(records(), facts(), 60_000));
  for (const k of ["hedera.account", "hedera.wallet", "hedera.hcsTopic", "policy.maxPerTx", "policy.dailyCap", "status", "lastAction"]) assert.equal(rows[k].state, "ok", `${k}: ${rows[k].reason}`);
  assert.equal(rows.description.state, "info");
  assert.match(rows["hedera.hcsTopic"].reason, /1m ago/);
});

test("an edited record turns its row red with the reason", () => {
  const rows = byKey(checkIdentity(records({ "policy.maxPerTx": `600 mUSDC@${USDC}, 1 mWETH@${WETH}` }), facts()));
  assert.equal(rows["policy.maxPerTx"].state, "bad");
  assert.equal(rows["policy.maxPerTx"].reason, "mUSDC: record 600, wallet 500");
  assert.equal(rows["policy.dailyCap"].state, "ok");
  assert.equal(byKey(checkIdentity(records({ "policy.dailyCap": `2000 mWETH@${USDC}` }), facts()))["policy.dailyCap"].state, "bad"); // wrong symbol
});

test("status follows wallet.paused()", () => {
  assert.equal(byKey(checkIdentity(records({ status: "paused" }), facts()))["status"].reason, "Record says paused, the wallet is active.");
  assert.equal(byKey(checkIdentity(records({ status: "paused" }), facts({ wallet: { ok: true, agent: AGENT, paused: true } })))["status"].state, "ok");
  assert.equal(byKey(checkIdentity(records({ status: "sleeping" }), facts()))["status"].state, "bad");
});

test("hedera.account must be the wallet's agent; topic messages must be paid by it", () => {
  const rows = byKey(checkIdentity(records(), facts({ account: { ok: true, evm: "0x0000000000000000000000000000000000000001" } })));
  assert.equal(rows["hedera.account"].state, "bad");
  const t = byKey(checkIdentity(records(), facts({ topic: { ok: true, payers: ["0.0.11693533", "0.0.666"] } })));
  assert.match(t["hedera.hcsTopic"].reason, /0\.0\.666/);
  assert.equal(byKey(checkIdentity(records(), facts({ topic: { ok: true, payers: [] } })))["hedera.hcsTopic"].state, "bad");
});

test("lastAction: tx by the agent to the wallet with the matching event", () => {
  assert.equal(byKey(checkIdentity(records({ lastAction: "none" }), facts()))["lastAction"].state, "info");
  const wrongKind = facts({ tx: { ok: true, success: true, from: AGENT, to: WALLET, kinds: ["SUPPLY"] } });
  assert.equal(byKey(checkIdentity(records(), wrongKind))["lastAction"].reason, "No REPAY event from the wallet in this tx.");
  const otherSender = facts({ tx: { ok: true, success: true, from: WALLET, to: WALLET, kinds: ["REPAY"] } });
  assert.equal(byKey(checkIdentity(records(), otherSender))["lastAction"].state, "bad");
  assert.equal(byKey(checkIdentity(records(), facts({ tx: { ok: false, error: "tx not found on Hedera testnet" } })))["lastAction"].reason, "tx not found on Hedera testnet");
});

test("missing / malformed records and unreadable wallet are red, unread facts are 'checking'", () => {
  const rows = byKey(checkIdentity({}, facts()));
  assert.equal(rows["hedera.wallet"].reason, "Record not set.");
  assert.equal(byKey(checkIdentity(records({ "hedera.wallet": "<img src=x>" }), facts()))["hedera.wallet"].state, "bad");
  assert.equal(byKey(checkIdentity(records(), facts({ wallet: { ok: false, error: "RPC unreachable" } })))["hedera.wallet"].state, "bad");
  const waiting = checkIdentity(records(), { wallet: undefined, account: undefined, topic: undefined, tokens: {}, tx: undefined });
  assert.ok(waiting.filter((r) => r.key !== "description").every((r) => r.state === "wait"));
});

test("parsers and the read plan take everything from the records", () => {
  assert.deepEqual(parsePolicy(`500 mUSDC@${USDC}`), [{ amount: "500", symbol: "mUSDC", token: USDC }]);
  assert.equal(parsePolicy("500 mUSDC"), null);
  assert.equal(parsePolicy(""), null);
  assert.equal(parseLastAction(`repay 1 mUSDC @ 0x12`), null);
  assert.equal(parseLastAction(`swap_to_stable 0.25 mWETH @ ${TX}`)?.action, "swap_to_stable");
  const plan = readPlan(records());
  assert.deepEqual(plan, { wallet: WALLET, account: "0.0.11693533", topic: "0.0.11713404", tokens: [USDC.toLowerCase(), WETH.toLowerCase()], tx: TX });
  assert.deepEqual(readPlan({ "hedera.wallet": "nope" }).wallet, undefined);
});
