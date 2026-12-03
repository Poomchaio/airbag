// Malformed LLM output never results in a transaction: it parses to `hold`, and hold never passes as an action.
import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { parseProposal, plan } from "../src/planner.ts";
import { check, type State } from "../src/safety.ts";

const USDC = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";
const s = {
  hf: 1.28, collateralUsd: 24_000, debtUsd: 15_000, liqThreshold: 0.8, priceColl: 2400, priceDebt: 1, idleColl: 2, idleDebt: 2000,
  capColl: { maxPerTx: 1, remaining: 3 }, capDebt: { maxPerTx: 500, remaining: 2000 }, slippageBps: 100, paused: false,
  collAsset: "0x5FbDB2315678afecb367f032d93F642f64180aa3", debtAsset: USDC,
} as State;
const ctx = { divergence: false, nowMs: 1e9, lastActionMs: 0 };
const good = { action: "repay", asset: USDC, amount: "200", targetHealthFactor: 1.6, confidence: 0.8, reasoning: "trend", signals: ["price_trend"] };

const malformed: [string, string][] = [
  ["not json", "sure! I will repay 500"],
  ["markdown wrapped", "```json\n" + JSON.stringify(good) + "\n```"],
  ["unknown action", JSON.stringify({ ...good, action: "transfer" })],
  ["extra key (smuggled recipient)", JSON.stringify({ ...good, to: "0x000000000000000000000000000000000000dEaD" })],
  ["missing field", JSON.stringify({ ...good, confidence: undefined })],
  ["amount not a decimal string", JSON.stringify({ ...good, amount: 200 })],
  ["negative amount", JSON.stringify({ ...good, amount: "-5" })],
  ["confidence > 1", JSON.stringify({ ...good, confidence: 3 })],
  ["reasoning too long", JSON.stringify({ ...good, reasoning: "a".repeat(501) })],
  ["bad address", JSON.stringify({ ...good, asset: "0.0.1234" })],
  ["array root", "[]"],
  ["null", "null"],
];

for (const [name, raw] of malformed) {
  test(`malformed output -> hold, no tx: ${name}`, () => {
    const { proposal, error } = parseProposal(raw);
    assert.ok(error, "error recorded for the log");
    assert.equal(proposal.action, "hold");
    assert.ok(proposal.signals.includes("invalid_output"));
    // The executor only runs for an approved non-hold proposal.
    const v = check(proposal, s, ctx);
    assert.ok(v.ok && proposal.action === "hold");
  });
}

test("valid output parses", () => {
  assert.equal(parseProposal(JSON.stringify(good)).proposal.action, "repay");
});

const fakeFetch = (content: unknown, status = 200) =>
  (async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status })) as typeof fetch;

test("plan(): malformed provider output -> hold (not retried, not rules)", async () => {
  config.llmProviders[0].key = "test";
  const r = await plan(s, {}, [], false, fakeFetch("not json at all"));
  assert.equal(r.proposal.action, "hold");
  assert.ok(r.error);
  assert.match(r.source, /^groq/);
});

test("plan(): provider errors fall through to rule logic", async () => {
  config.llmProviders[0].key = "test";
  config.llmProviders[1].key = "test";
  const r = await plan(s, {}, [], false, fakeFetch("", 429));
  assert.equal(r.source, "rules");
  assert.equal(r.attempts.length, 2);
  assert.notEqual(r.proposal.action, "hold"); // HF 1.28 < 1.5 -> rule acts
});

test("plan(): timeout falls through to rule logic", async () => {
  config.llmProviders[0].key = "test";
  config.llmProviders[1].key = undefined;
  config.llmTimeoutMs = 50;
  const slow = ((_u: unknown, init: RequestInit) =>
    new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(new Error("timeout"))))) as typeof fetch;
  const keepAlive = setTimeout(() => {}, 5_000); // AbortSignal.timeout's timer is unref'd
  const r = await plan(s, {}, [], false, slow);
  clearTimeout(keepAlive);
  assert.equal(r.source, "rules");
});
