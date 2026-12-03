# Plan

## Goal

A smart DeFi agent on Hedera that protects lending positions from liquidation, inside an onchain guardrail wallet. Zero spend: Hedera testnet, ENS Sepolia, free LLM tier.

## Event rules that shape this plan

Source: ethglobal.com/events/agenticmarkets/info/details and /prizes (read 2026-12-03).

- **Deadline: Sunday Dec 6 2026, 12:00 pm EST** (= Dec 7 00:00 Bangkok).
- **Demo video 2-4 min**, >= 720p, real voice (no TTS), no speed-up, not recorded on a phone. Intro <= 20s.
- **Up to 3 partner picks.** A partner with several tracks counts as 1.
- **From Scratch:** all project code written after the hackathon start. Libraries / starter kits OK, must be disclosed.
- **Version control:** commit often. Large single commits or missing history can disqualify.
- **AI use:** allowed, must document where and how (files, parts). Spec-driven workflow is allowed but **all spec files, prompts and planning artifacts must be in the repo** (keep `docs/`).

## Partner picks

| Partner | Track | What we use |
|---|---|---|
| Hedera | Smartest DeFi Agent (Most Profitable Agent only if F8 sell side ships) | Agent, Guardrail Wallet on Hedera EVM, HCS decision log, x402 (F8, last) |
| ENS | AI Agents with ENSv2 (only if F7 ships) | Agent name on Sepolia, agent-written status records, policy check against Hedera |
| Uniswap | Build with Uniswap | Uniswap pool price + liquidity as market data and oracle cross-check (P11) |

## Partner requirements checklist

### Hedera - Smartest DeFi Agent
- [ ] AI agent decides and executes at least one DeFi action on Hedera testnet (F2, F3)
- [ ] Public GitHub repo, README: setup, architecture, how the agent decides
- [ ] Demo video showing the agent deciding and acting
- Suggested by partner:
  - [ ] Reacts to live data: oracle prices, news, onchain events (F2)
  - [ ] Guardrails: spending limits (F1), one-click pause (F5). Human approval queue not built
  - [ ] Decision audit trail on HCS (F4)
  - [ ] Multiple agents coordinating (F2: market watcher, rescue planner, safety checker)
  - [ ] Pays for its own data via x402 (F8, last priority)
  - [ ] Onchain identity: ERC-8004 or HCS-14 (F7)

### Hedera - Most Profitable Agent (optional, only if F8 sell side ships)
- [ ] Own Hedera account that earns and spends: >= 1 payment received for work, >= 1 paid for inputs (F8)
- [ ] Revenue + cost ledger for demo period on HashScan, published on HCS (F4)
- [ ] Revenue from counterparties other than the builder (F8 sell side)
- [ ] README covers the economic model

### ENS - AI Agents with ENSv2
- [ ] ENS clearly improves the agent's identity / discoverability (F7 policy check)
- [ ] Agent names registered on Sepolia and resolve
- [ ] No hard-coded values: dashboard reads records live
- [ ] Working live demo link (F5 hosted)
- Use ENSIP-26 agent text records, ENSIP-25 registry verification, ENSIP-31 payment preferences where possible

### Uniswap - Build with Uniswap
- [ ] Integrates the Uniswap stack (Uniswap API or v3 pool reads) (F2)
- [ ] Public open-source repo with `FEEDBACK.md`
- [ ] Uniswap Developer Feedback Form submitted with link to `FEEDBACK.md`
- [ ] README points to the exact contracts / lines of the integration

## Architecture

```
        x402 pay (F8, optional)        x402 sell (F8, optional)
 Data sellers <────────────┐             ┌────────────> Other teams' agents
                           │             │
                 ┌─────────┴─────────────┴─────────┐
                 │ Liquidation Defense Agents (F2) │
                 │ Watcher -> Planner -> Checker   │
                 └──────────────┬──────────────────┘
                                │ propose tx
                                ▼
                 ┌──────────────────────────────────┐
  Control   ───► │   Guardrail Wallet (F1)          │  caps, budget, allowlist,
  Panel (F5)     │   Hedera EVM testnet             │  pause
  pause          └──────┬───────────────────┬───────┘
                        ▼                   ▼
            MockLendingPool (F3)     MockSwap (F3)
            repay / supply           deleverage
                        │
                        ▼
            HCS topic: decisions, actions, ledger (F4) ──► HashScan
            ENS name on Sepolia + HCS-14 UAID (F7)
```

## Stack

| Part | Choice | Why |
|---|---|---|
| Contracts | Solidity + Foundry, Hashio testnet JSON-RPC relay | Hedera EVM is Solidity-compatible |
| Agent | TypeScript, Node, `@hashgraph/sdk`, `@hashgraph/hedera-agent-kit` | Official Hedera tooling |
| LLM | Groq free tier (gpt-oss-120b) primary, Gemini Flash-Lite free tier fallback, rule logic as last fallback | Zero spend. Planner only runs on triggers, so daily calls stay far below free limits |
| x402 | x402.org facilitator (`hedera:testnet`), HBAR | No API key, testnet supported |
| Control Panel | Vite + React + viem, free hosting | Live link for anyone (required by ENS track) |
| Data | Hedera mirror node, pool oracle, free news API | Free |

## Features

| ID | Feature | Spec | Priority |
|---|---|---|---|
| F1 | Guardrail Wallet | [specs/f1-guardrail-wallet.md](specs/f1-guardrail-wallet.md) | Must |
| F2 | Liquidation Defense Agents | [specs/f2-liquidation-defense-agents.md](specs/f2-liquidation-defense-agents.md) | Must |
| F3 | Position Rescue Actions | [specs/f3-position-rescue-actions.md](specs/f3-position-rescue-actions.md) | Must (repay, supply). Deleverage via MockSwap = Should |
| F4 | Onchain Decision Log & Auto-Pause | [specs/f4-decision-log-and-auto-pause.md](specs/f4-decision-log-and-auto-pause.md) | Must |
| F5 | Owner Control Panel (hosted) | [specs/f5-owner-control-panel.md](specs/f5-owner-control-panel.md) | Must (local), Should (hosted, needed for ENS live link) |
| F6 | Crash Simulator | [specs/f6-crash-simulator.md](specs/f6-crash-simulator.md) | Must (D1, D3). D2 = Should |
| F7 | ENS Agent Profile & Policy Check | [specs/f7-ens-agent-profile.md](specs/f7-ens-agent-profile.md) | Should (ENS), Could (HCS-14). After F1-F6, before F8 |
| F8 | Paid Data & Signal Sales (x402) | [specs/f8-paid-data-and-signal-sales.md](specs/f8-paid-data-and-signal-sales.md) | Could (buy), Could (sell). Built last, only if time is left |

## 4-day plan (deadline Dec 6 12:00 EST)

| Day | Date | Work | Done when |
|---|---|---|---|
| 1 | Thu Dec 3 | Repo scaffold, testnet account, F6 MockOracle + MockLendingPool + tokens, F1 Guardrail Wallet + tests, deploy | Agent key can repay via wallet on testnet; over-cap reverts |
| 2 | Fri Dec 4 | F4 HCS logger, F2 market watcher + rescue planner + safety checker, Uniswap oracle cross-check, scenario D1 end to end | Crash -> agent saves position, all on HCS |
| 3 | Sat Dec 5 | F5 control panel, F4 watchdog auto-pause (D3), D2 if time. Then F7 ENS (records, agent-written status, policy check) + host F5. F8 only if all of this is done | D3 passes; then ENS name resolves and policy check works on the live link |
| 4 | Sun Dec 6 (to 12:00 EST) | README (setup, architecture, decisions, AI attribution; economic model only if F8 shipped), FEEDBACK.md, record video 2-4 min, submit by morning EST | Submitted with >= 3h buffer |

Commit after every working step (rule: no big single commits).

## Cut order (if behind)

1. F8 x402 sell side
2. F8 x402 buy side
3. HCS-14
4. F7 ENS (drops ENS partner pick)
5. Deleverage via MockSwap (keep repay, supply)
6. D2 rule-bot comparison

Never cut: F1, F2, F3 repay, F4 HCS log + auto-pause, F5 control panel, F6 D1 + D3, Uniswap oracle cross-check.

## Open questions

- [ ] ENSv2 on Sepolia: which contracts / how to create subnames? Read docs.ens.domains/ensv2/overview.
