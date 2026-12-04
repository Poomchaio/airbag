import { test } from "node:test";
import assert from "node:assert/strict";
import { canonDecimal, checkIdentity, parseLastAction, parsePolicy, readPlan, sameWalletCode, type Facts, type Records } from "../src/identity.ts";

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
  wallet: { ok: true, agent: AGENT.toLowerCase(), paused: false, code: "match" },
  account: { ok: true, evm: AGENT.toLowerCase() },
  topic: { ok: true, payers: ["0.0.11693533", "0.0.11693533"], newestMs: 0 },
  tokens: {
    [USDC.toLowerCase()]: { ok: true, symbol: "mUSDC", maxPerTx: "500", dailyCap: "2000" },
    [WETH.toLowerCase()]: { ok: true, symbol: "mWETH", maxPerTx: "1", dailyCap: "3" },
  },
  tx: { ok: true, success: true, from: AGENT, to: WALLET.toLowerCase(), events: [{ kind: "REPAY", token: USDC.toLowerCase() }] },
  panelWallet: WALLET,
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
  assert.equal(byKey(checkIdentity(records({ status: "paused" }), facts({ wallet: { ok: true, agent: AGENT, paused: true, code: "match" } })))["status"].state, "ok");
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
  const wrongKind = facts({ tx: { ok: true, success: true, from: AGENT, to: WALLET, events: [{ kind: "SUPPLY", token: USDC }] } });
  assert.equal(byKey(checkIdentity(records(), wrongKind))["lastAction"].reason, "No REPAY event for mUSDC from the wallet in this tx.");
  const wrongToken = facts({ tx: { ok: true, success: true, from: AGENT, to: WALLET, events: [{ kind: "REPAY", token: WETH }] } });
  assert.equal(byKey(checkIdentity(records(), wrongToken))["lastAction"].state, "bad");
  assert.equal(byKey(checkIdentity(records({ lastAction: `repay 1 mDAI @ ${TX}` }), facts()))["lastAction"].reason, "mDAI is not a token in policy.*.");
  const otherSender = facts({ tx: { ok: true, success: true, from: WALLET, to: WALLET, events: [{ kind: "REPAY", token: USDC }] } });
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
  // A missing / invalid wallet never leaves the wallet-derived rows stuck on "checking".
  const noWallet = checkIdentity(records({ "hedera.wallet": "" }), { wallet: undefined, account: undefined, topic: undefined, tokens: {}, tx: undefined });
  for (const r of noWallet.filter((r) => ["hedera.account", "policy.maxPerTx", "status", "lastAction"].includes(r.key))) assert.equal(r.state, "bad", r.key);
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

test("a stub that answers the same getters is not a Guardrail Wallet: wallet and every wallet-derived row are red", () => {
  const rows = byKey(checkIdentity(records(), facts({ wallet: { ok: true, agent: AGENT, paused: false, code: "mismatch" } })));
  assert.equal(rows["hedera.wallet"].reason, "Contract code differs from GuardrailWallet: not an authentic Guardrail Wallet.");
  for (const k of ["hedera.account", "policy.maxPerTx", "policy.dailyCap", "status", "lastAction"]) assert.equal(rows[k].state, "bad", k);
});

test("an authentic wallet that is not this panel's deployment is flagged", () => {
  const rows = byKey(checkIdentity(records(), facts({ panelWallet: "0x0000000000000000000000000000000000000001" })));
  assert.equal(rows.deployment.state, "warn");
  assert.equal(rows["hedera.wallet"].state, "ok");
  assert.equal(byKey(checkIdentity(records(), facts())).deployment, undefined);
});

test("sameWalletCode compares the immutable slots by position", () => {
  const w = (a: string) => `000000000000000000000000${a.slice(2).toLowerCase()}`;
  const A1 = "0x00000000000000000000000000000000000000a1", D1 = "0x00000000000000000000000000000000000000d1";
  const A2 = "0x00000000000000000000000000000000000000a2", D2 = "0x00000000000000000000000000000000000000d2";
  const ZERO = "0x0000000000000000000000000000000000000000";
  // agent slots at 1 and 3, watchdog slot at 2 (like the real 5 + 3 layout, smaller)
  const build = (s1: string, s2: string, s3: string, body = "6080") => `0x${body}7f${w(s1)}5b7f${w(s2)}7f${w(s3)}00`;
  const ref = { code: build(A1, D1, A1), agent: A1, watchdog: D1 };
  assert.ok(sameWalletCode(ref, { code: build(A2, D2, A2), agent: A2, watchdog: D2 })); // another deploy of the same build
  assert.ok(!sameWalletCode(ref, { code: build(A2, D2, A2, "6081"), agent: A2, watchdog: D2 })); // other code
  assert.ok(!sameWalletCode(ref, { code: build(A2, D2, A2), agent: A1, watchdog: D2 })); // getter lies about the slot
  // swapped slots: agent() reports A2 but an agent-permission slot holds the watchdog key D2
  assert.ok(!sameWalletCode(ref, { code: build(A2, D2, D2), agent: A2, watchdog: D2 }));
  assert.ok(!sameWalletCode(ref, { code: build(D2, A2, A2), agent: A2, watchdog: D2 }));
  // zeroed slots: zero is never accepted, in a slot or from a getter
  assert.ok(!sameWalletCode(ref, { code: build(A2, ZERO, A2), agent: A2, watchdog: D2 }));
  assert.ok(!sameWalletCode(ref, { code: build(A2, ZERO, A2), agent: A2, watchdog: ZERO }));
  assert.ok(!sameWalletCode(ref, { code: build(ZERO, D2, ZERO), agent: ZERO, watchdog: D2 }));
  assert.ok(!sameWalletCode({ code: "0x", agent: A1, watchdog: D1 }, { code: "0x", agent: A1, watchdog: D1 })); // no code
});

test("caps compare as canonical decimals; policy records are capped at 10 entries", () => {
  assert.equal(canonDecimal("0500.10"), "500.1");
  assert.equal(canonDecimal("1.0"), "1");
  assert.equal(canonDecimal("0.000000000000000001"), "0.000000000000000001");
  assert.equal(canonDecimal("1e3"), null);
  assert.equal(byKey(checkIdentity(records({ "policy.maxPerTx": `500.000000000000000001 mUSDC@${USDC}` }), facts()))["policy.maxPerTx"].state, "bad"); // Number() would round this to 500
  assert.equal(parsePolicy(Array.from({ length: 11 }, () => `1 mUSDC@${USDC}`).join(", ")), null);
});
