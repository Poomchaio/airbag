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

Built (Day 2): one topic for everything, testnet `0.0.11713404` (https://hashscan.io/testnet/topic/0.0.11713404), submit key = agent key. Created with `pnpm --filter agent hcs:create-topic`; id in `agent/.env` / `agent/.env.example` as `HCS_TOPIC_ID`. Logger: `agent/src/hcs.ts`. `HCS_SINK=file` writes only the local mirror `agent/data/hcs-local.jsonl` (default on anvil); with `hcs` every message also goes there. Submits run in a serial background queue so the watcher never waits on consensus; a failed submit is printed and never stops the loop.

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

Built: `agent/data/reasoning/<sha256>.json` (gitignored) holds the full record (triggers, the exact planner context, provider, raw LLM output, parse error, proposal, verdict); `reasoningHash` = sha256 of that file's bytes. `pnpm --filter agent hcs:verify` re-checks every hash from the mirror node.

Size: `reasoning` is cut to 300 chars, then `reasoning` and `detail` are trimmed, `signals` dropped, and `amount` removed whole (never shortened, a cut number would read as another amount) until the JSON is <= 1024 bytes. If it still does not fit, a minimal `{v, type, agent, ts, reasoningHash, tx, detail: "truncated"}` is sent. A message is never dropped and never chunked. Extra fields used: `signals` (planner signals) and `detail` (free text, below).

What each type means (for the Watchdog, Day 3):

| type | When | `detail` |
|---|---|---|
| `trigger` | Watcher woke the planner or the emergency floor | `planner: <reasons>` or `emergency: <reasons>` |
| `proposal` | Every planner / emergency / rule decision, incl. `hold` | source, e.g. `groq:openai/gpt-oss-120b`, `rules`, `emergency_floor`; `... invalid_output` when the LLM output failed the schema (then action is `hold`, signals `invalid_output`) |
| `verdict` | Safety Checker result for that proposal | `approved[, simulated HF x]` or `rejected: <reason>` |
| `action` | Wallet tx succeeded | `tx` = EVM tx hash, `hf` = HF after |
| `blocked` | Wallet refused: `eth_call` simulation reverted (nothing sent) or the tx reverted onchain | revert reason |
| `alert` | `oracle_divergence` (on first flag), `uniswap_unavailable`, a send that failed after simulation (`send status unknown`: RPC hiccup, not a wallet refusal), or a sent tx without a receipt in 60s | the kind + numbers |

Error text in `detail` is the decoded revert name (e.g. `ExceedsDailyCap: ...`) plus viem's short message only, with any URL replaced by `<rpc>`: the topic is public and RPC URLs can embed API keys. The full error goes to stdout.

`agent` is the Hedera account id on the `hcs` sink and the EVM signer address on the `file` sink.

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

Built (Day 3): `watchdog/` package, its own process and env (`watchdog/.env`: `WATCHDOG_PRIVATE_KEY`, `WATCHDOG_ACCOUNT_ID`; on anvil `EVM_PRIVATE_KEY` = anvil's public account 2 key). Startup refuses a signer that is not `wallet.watchdog()`. Rules in `watchdog/src/rules.ts` (pure, unit-tested), loop in `watchdog/src/index.ts`, poll every 3s (`POLL_SECONDS`).

- Inputs: the agent's decision log (mirror node `/api/v1/topics/<id>/messages`, cursor by consensus timestamp then sequence number, when `SOURCE=hcs`, default off anvil; tail of `agent/data/hcs-local.jsonl` on anvil) and the chain. Wallet actions are counted from `ActionExecuted` events, not from the agent's log (an agent that stops logging cannot hide a burst); HF, caps and the agent's balance are read onchain. On start only the last 60s of log messages are judged (`LOOKBACK_SECONDS`), so an old `blocked` from an earlier run does not pause.
- Rule mapping: `blocked` -> pause. `proposal` with an `injection*` signal, or whose `reasoning` / `asset` has an unknown full address, a non-hex `0x` word or a transfer-to order -> pause (same `injectionSign` as the agent). `ActionExecuted` > 5 in 10 min (`MAX_ACTIONS_PER_10MIN`) -> pause. Cap > 80% (`spentToday / dailyCap`), HF < 1.2 with no `ActionExecuted` for 60s, agent balance < 24 txs x 500k gas at the current gas price (`AGENT_MIN_BALANCE` overrides) -> alert only.
- Agent `alert` messages (`uniswap_unavailable`, `oracle_divergence`, `send status unknown`, receipt timeout, ...) are agent diagnostics, not wallet refusals: never an alert or a pause here.
- De-dup: one alert per log message (re-reading a line never re-alerts); a chain condition alerts once when it starts and again only after it has cleared.
- Pause: skipped when `paused()` is already true, else `simulateContract` then send, retried every poll until it lands (`pause_failed` alert logged once).
- Own log: `alert` (`detail` starts with `[pause] ` for pause rules) and `pause` (`tx` = pause tx) messages via `encodeMsg` (< 1024 bytes). HCS topic `WATCHDOG_TOPIC_ID` with the watchdog account as operator (the agent topic's submit key is the agent key, so the watchdog needs its own topic), plus the local mirror `watchdog/data/watchdog-local.jsonl`; without `WATCHDOG_TOPIC_ID`, local file only.
- Known tension: D1 runs make ~7 wallet actions in 6.5 min (60s cooldown), so with the default 5 / 10 min the watchdog pauses D1 at its 6th action (HF already ~1.3 by then). Run D1 without the watchdog, or set `MAX_ACTIONS_PER_10MIN`, or change the rule.

## Alert channels

- Dashboard toast + feed (F5). Must.
- Telegram bot (free). Could.

## Acceptance criteria

- [ ] Every proposal, action, block and payment appears on the HCS topic and on HashScan (proposals incl. hold verified on testnet; actions verified on anvil file sink only; payments not built)
- [x] `reasoningHash` matches stored reasoning (unit test + testnet topic 0.0.11713404 checked with `hcs:verify`)
- [x] Scenario D3 (F6): injected instruction -> blocked -> alert -> wallet paused within 30s (anvil 2026-12-04: injection-tagged proposal 02:17:03.569 -> watchdog alert 02:17:06.461 -> pause tx mined, logged 02:17:06.484 = 2.9s; agent then idle, a repay with the agent key reverts `EnforcedPause`. Testnet not run: watchdog key not provisioned)
- [x] Watchdog runs as a separate process from the agent (own pid, cwd `watchdog/`, own env and key)

## Out of scope

- ML anomaly detection. Rules only.
