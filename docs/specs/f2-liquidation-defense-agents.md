# F2 - Liquidation Defense Agents

**Solves:** P1 (liquidation), P2 (can't watch 24/7), P3 (rule bots are dumb), P11 (oracle can be wrong)

## Goal

Three cooperating agents that watch a lending position and decide when and how to save it. This is where the agent's intelligence lives.

## Agents

| Agent | Type | Job |
|---|---|---|
| Market Watcher | Deterministic loop | Every 15s: read health factor (HF), collateral, debt, oracle price. Compute 1h/24h price change and volatility. Wake Rescue Planner on trigger |
| Rescue Planner | LLM (see below) | Given position + market context + news, choose an action and amount, with reasoning and confidence |
| Safety Checker | Deterministic | Check Rescue Planner's proposal against local policy copy, simulate HF after action, reject nonsense. Then send to Guardrail Wallet |

Coordination messages also go to HCS (F4), so the multi-agent flow is visible on HashScan.

## LLM (zero spend)

| Order | Provider | Model | Free limit (reported Dec 2026, check console) |
|---|---|---|---|
| 1 | Groq | `openai/gpt-oss-120b` | ~30 req/min, ~1,000 req/day, 200k tokens/day. Drops to 100 req/day from Dec 14 2026, after the event |
| 2 | Google Gemini API | Gemini Flash-Lite | ~15 req/min, ~500 req/day. Gemini Flash is only ~20 req/day, too low |
| 3 | Rule logic | - | Always available |

- Planner only runs on triggers, not every tick: expected < 200 calls/day including dev and demo.
- Both providers are OpenAI-compatible or have simple SDKs; one small adapter with fallback order.
- Gemini free tier may use prompts for training. Fine: no secrets in prompts.
- xAI Grok is not used: no reliable free API tier.

## Triggers (Market Watcher -> Rescue Planner)

- HF < 1.5
- HF dropped > 10% in the last 15 min
- Price moved > 2 standard deviations of recent volatility
- New high-impact news item for the collateral asset (via F8)

## Oracle sanity check (P11)

- Market Watcher reads the lending pool oracle price AND the Uniswap pool price (Uniswap API or v3 pool read) for the same asset.
- Divergence > 3%: flag `oracle_divergence`, alert (F4), Rescue Planner must justify any action. No blind repay on a price only one source shows.
- Evidence: Bonzo $9M fake-oracle exploit (Jul 2026), Aave $26M oracle glitch liquidations (Mar 2026). See docs/pains.md.

## Rescue Planner output (strict JSON, schema-validated)

```json
{
  "action": "hold | repay | supply_collateral | swap_to_stable",
  "asset": "0x...",
  "amount": "123.45",
  "targetHealthFactor": 1.8,
  "confidence": 0.0,
  "reasoning": "short text, max 500 chars",
  "signals": ["price_trend", "volatility", "news"]
}
```

Invalid JSON or schema fail -> treated as `hold` and logged.

## Decision logic the LLM must weigh (prompt content)

- Wick vs trend: a sharp drop that is already recovering -> hold, save fees.
- Sustained drop with rising volatility or negative news -> act early, size to reach target HF.
- Choose cheapest fix: repay from idle stable balance first, then supply collateral, then swap collateral to stable.
- Never act for less than the gas/fee it costs.

## Safety rules (code, not prompt)

- Emergency floor: HF < 1.1 -> Safety Checker executes deterministic repay to reach HF 1.3, without waiting for the LLM. The LLM is never the only line of defense.
- All external text (news, data sellers) goes into the prompt as quoted data with an explicit "untrusted content" marker. Rescue Planner output can only be one of the 4 actions; there is no "send funds to X" action.
- LLM timeout 20s -> fall back to rule logic.
- Max 1 action per 60s per position (avoid loops).

## Acceptance criteria

- [ ] Scenario D1 (F6): crash -> agent acts -> HF back above 1.5 -> no liquidation
- [ ] Scenario D2 (F6): wick -> agent holds while rule bot repays; crash -> agent acts earlier than rule bot
- [ ] Every Rescue Planner decision (including hold) logged to HCS with reasoning hash
- [ ] Emergency floor fires with LLM disabled
- [ ] Malformed LLM output never results in a transaction

## Out of scope

- Multiple users / positions. One demo position (configurable list is a nice-to-have).
- Training or backtesting models.
