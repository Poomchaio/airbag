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
- [ ] Public GitHub repo, README: setup, architecture, how the agent decides (README written; repo not public yet)
- [ ] Demo video showing the agent deciding and acting
- Suggested by partner:
  - [ ] Reacts to live data: oracle prices, news, onchain events (F2)
  - [x] Guardrails: spending limits (F1, done). One-click pause UI (F5) pending. Human approval queue not built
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
- [ ] Public open-source repo with `FEEDBACK.md` (`FEEDBACK.md` written; repo not public yet)
- [ ] Uniswap Developer Feedback Form submitted with link to `FEEDBACK.md`
- [x] README points to the exact contracts / lines of the integration (README "Partner integrations > Uniswap")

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

## Status (handoff)

Updated 2026-12-04 Day 3 (watchdog + D3, F5 panel, F7 ENS, README / FEEDBACK). Summary: F1-F5 built, F7 built (fork-verified), D2 done on anvil, README / FEEDBACK.md written, F8 not started. Start a new session by reading this section, CLAUDE.md and the spec for the next feature.

| Feature | Status | Evidence |
|---|---|---|
| F1 Guardrail Wallet | Done, on testnet with risk profile | 68 Foundry tests pass; owner-set `triggerHf` / `targetHf` (default 1.5 / 1.7). Testnet redeployed in a54228a: wallet `0x67e956c35BfF597ADf7964a40f44E38e5eFd81AD`, risk profile 1.5 / 1.7, HF 1.6 (read live by the F5 panel) |
| F3 Position Rescue Actions | Contracts done, agent drives them | repay / supply via the agent verified on anvil; no testnet rescue tx yet |
| F6 Crash Simulator | Scripts done, D1 / D2 / D3 verified on anvil | crash / wick / reset / seed / liquidate / news:inject verified on anvil; D1 and D3 verified on anvil; D2 done (`pnpm d2`, 30s and 90s wick, 2026-12-04, tables in the F6 spec and README): the agent does NOT hold on the wick (planner only runs below the trigger, never sees the recovery; same action count as the rule bot), but on the crash it acts earlier (HF ~1.58-1.64 vs 1.23-1.34) and ends slightly safer (lowest HF 1.192 vs 1.152 / 1.234 vs 1.192) for +1 tx (~13-15% gas); neither liquidated; testnet only `sim:status` so far |
| F2 Liquidation Defense Agents | Built, D1 verified on anvil | Market Watcher, Rescue Planner (Groq -> Gemini -> rules), Safety Checker, Uniswap cross-check; follows the owner's onchain risk profile (getters detected once, values validated, `target_unreachable` alert); D1 passes with Balanced and Conservative (lowest HF 1.15, final 1.32, 7 LLM calls each); 82 agent tests pass |
| F4 Decision Log & Auto-Pause | Logger + Watchdog done; D3 verified on anvil | testnet topic `0.0.11713404`, real planner decisions (incl. hold) logged, `hcs:verify` matches every reasoningHash. Watchdog (`watchdog/`, separate process + key, `INJECTION_POLICY` default `pause_if_healthy`): anvil D3 at HF 1.6 (Aggressive profile) paused 2s after the inject; mid-crash injection (incl. right after a rescue lifted HF above the trigger) alerted without pausing; D1 with the watchdog running: no false pause. Agent quarantines injected news before the LLM, source allowlist `NEWS_SOURCES_ALLOWED`. 24 watchdog tests, 87 agent tests. Testnet watchdog not run (key not provisioned) |
| F5 Owner Control Panel | Built, read-only verified on testnet | `web/` (Vite + React + viem). Live HF / caps / risk profile / paused from the testnet wallet (one Multicall3 read via Hashio), decision feed + alerts from mirror node topic `0.0.11713404`, stale indicators, phone width 360px. Owner pause / unpause / risk profile: simulate verified against testnet, MetaMask send not tested (needs the owner key in a browser wallet) |
| F7 ENS Agent Profile | Built, verified on a Sepolia fork | ENSv2 (Sepolia's ENSv1 is retired). airbag.eth + guardian.airbag.eth, per-key EAC grant (agent: status/lastAction only), Identity card green/red verified in the browser (fork ENS + live Hedera). Live registration: owner TODO |
| F8 Paid Data (x402) | Last, only if time | not started |
| README / FEEDBACK.md / video | README + FEEDBACK.md written, video not started | `README.md` (architecture, partner file:line pointers, demos, quickstart, security model, addresses, AI usage, libraries, limitations, D2 results). `FEEDBACK.md` (Uniswap track) |

Testnet deployment: addresses in `contracts/deployments/296.json`. Accounts (public): owner `0x5de86640248ffd7f48ff5859ab7970ced832cf5e`, agent `0xbcfb201e43089b5f2ed28124027c7535135f0aee` (Hedera `0.0.11693533`), watchdog `0x9b893a11ce227feef03b1a9e49738d89c1eb3f30`, liquidator `0x49d5931c88d3c3bdb3cbb2e15c5a631cc989dc7b`. Owner and liquidator keys are in Foundry keystores `airbag-owner` / `airbag-liquidator`; root `.env` holds public config only. `agent/.env` holds the agent key, Groq / Gemini keys and `HCS_TOPIC_ID`.

Day 3 next:
- [ ] **TODO (owner): provision the watchdog for testnet.** Fill `watchdog/.env` from `watchdog/.env.example` (`WATCHDOG_PRIVATE_KEY` of 0.0.11693485 / `0x9b893a11ce227feef03b1a9e49738d89c1eb3f30`, `WATCHDOG_ACCOUNT_ID`, `HCS_TOPIC_ID=0.0.11713404`). For its own HCS log run `pnpm --filter watchdog hcs:create-topic` (spends testnet HBAR; appends `WATCHDOG_TOPIC_ID`; without it the watchdog logs to `watchdog/data/` only). Pick `INJECTION_POLICY` (default `pause_if_healthy`). Then `RPC_URL=https://testnet.hashio.io/api pnpm watchdog` next to the testnet agent. Hashio `eth_getLogs` and the pause tx on testnet are unverified.
- `pause_if_healthy` pauses only on a healthy, quiet position: HF >= 1.1 x trigger, no wallet action in 10 min, HF not down > 10% and oracle price not down > 3% in 15 min. Anvil: mid-crash injection right after a rescue lifted HF above the trigger -> alert only, rescue continued to HF 1.30; healthy D3 paused in 2s with the Aggressive profile. The D3 "paused" take needs the Aggressive profile (seed HF 1.6 < 1.1 x 1.5), see F6. Residual risk: an injection just before the first price move still pauses (owner unpauses, or `alert_only`). A pending news pause is re-checked before every attempt and expires after 10 min, so a failing pause tx or a restart cannot land it mid-rescue later.
- [ ] **TODO (owner at terminal): D1 on testnet = first real rescue tx.** Needs the owner keystore password for `seed` / `price:crash` (interactive), then run the agent with `RPC_URL=$HEDERA_RPC_URL`. Hashio gas behaviour for the agent's txs is unverified.
- D3 done on anvil (F6 table has the runs). The LLM never sees the injected line now: the agent quarantines it in code. Record healthy-HF D3 (pause) and mid-crash D3 (alert, rescue continues) for the video.
- Uniswap integration lines for the README: `agent/src/uniswap.ts` (`uniswapPrice`, `divergence`) and the `UNISWAP INTEGRATION` block in `agent/src/index.ts` `tick()`.
- Decide on demo caps: 40% crash ends at HF ~1.2-1.3 with current caps, not 1.5 (F2 spec). `seed` position growth fixed (restores 10 mWETH / 15k mUSDC every take, verified on anvil).
- Agent reads the risk profile from the redeployed testnet wallet. The `risk_profile_unavailable` alert at topic seq 10 (and HCS seq 1-13 overall) is from the old wallet; the F5 feed shows the whole topic.
- [ ] **TODO (owner): F5 owner flow on testnet.** Import the owner key into MetaMask, `pnpm --filter web dev`, connect, then Pause / Unpause and set a preset; check the tx links and that the agent picks up the new profile. Set `VITE_WATCHDOG_TOPIC_ID` in `web/.env` once the watchdog topic exists. Host the build (Cloudflare Pages / Vercel) for the submission link.
- [x] D2 rule bot vs agent: `pnpm d2` done on anvil (see F6 row above and F6 spec).
- [ ] **TODO (owner): F7 on Sepolia.** Fund owner (~0.01) + agent (~0.005) Sepolia ETH, run ens-setup.ts, set ENS_NAME / VITE_ENS_NAME.
- [x] README D2 table (both wick lengths, honest result).
- [ ] TODO (watchdog, deferred nits from the last review): an old-format `cursor.json` without `wallet` is discarded once, so the mirror `seq` restarts from the 60s lookback; a pending news pause keeps its first `atMs` (a newer injection does not refresh the 10 min expiry); `atMs` is the read time, not the message `ts`; the `news_alerts_kept_local` summary can use a `news_injection` slot (`newsAlertBudget.summary` in `agent/src/safety.ts`).

## Open questions

- [x] ENSv2 on Sepolia: which contracts / how to create subnames? Answered in the F7 spec (VerifiableFactory + PermissionedResolver + UserRegistry, `agent/scripts/ens-setup.ts`).
