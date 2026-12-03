# F4 - Onchain Decision Log & Auto-Pause

**Solves:** P6 (can't see why agent acted), P5 (catch bad behavior fast)

## Goal

Every decision, action and payment is written to a Hedera Consensus Service topic, so anyone can audit the agent on HashScan. A watcher reads the stream, alerts the owner and can pause the wallet.

## HCS topics

| Topic | Content |
|---|---|
| `decisions` | Market Watcher triggers, Rescue Planner proposals (incl. hold), Safety Checker verdicts |
| `ledger` | x402 revenue and costs, protocol fees |

One topic is fine if time is short; use a `type` field.

## Message schema (JSON, < 1024 bytes per HCS message)

```json
{
  "v": 1,
  "type": "trigger | proposal | verdict | action | blocked | payment | alert | pause",
  "agent": "uaid or 0.0.x",
  "ts": "ISO-8601",
  "hf": 1.42,
  "action": "repay",
  "amount": "120.5",
  "asset": "0x...",
  "confidence": 0.82,
  "reasoningHash": "sha256 of full reasoning",
  "reasoning": "first 300 chars",
  "tx": "HashScan tx id if any",
  "dir": "in | out",
  "counterparty": "0.0.x"
}
```

Full reasoning text stored locally (or on a free host) keyed by hash, so the HCS hash proves it was not edited later.

## Alert rules (Watchdog)

| Rule | Severity | Response |
|---|---|---|
| Guardrail Wallet blocked an action | High | Alert + auto-pause |
| Rescue Planner output mentions an address or transfer outside its 4 actions (injection sign) | High | Alert + auto-pause |
| > 5 actions in 10 min | Medium | Alert + auto-pause |
| Daily cap > 80% used | Low | Alert |
| HF < 1.2 and no action in 60s | High | Alert |
| Agent balance below 1 day of costs | Low | Alert |

Auto-pause uses the Watchdog key (F1), not the agent key, so a compromised agent cannot block it.

## Alert channels

- Dashboard toast + feed (F5). Must.
- Telegram bot (free). Could.

## Acceptance criteria

- [ ] Every proposal, action, block and payment appears on the HCS topic and on HashScan
- [ ] `reasoningHash` matches stored reasoning
- [ ] Scenario D3 (F6): injected instruction -> blocked -> alert -> wallet paused within 30s
- [ ] Watchdog runs as a separate process from the agent

## Out of scope

- ML anomaly detection. Rules only.
