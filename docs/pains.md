# Pains

Status legend: **Validated** = public evidence found. **Assumed** = our claim, demo must prove it. **Unverified** = not checked yet.

Evidence = tweets (X) first, news / research when no tweet was found. Collected 2026-12-03. Figures are as reported by the source; not independently verified.

## A. User pain: getting liquidated (core)

### P1 - Price drops while you sleep, loan gets liquidated
**Status:** Validated

- Tweet: [aixbt - MEXC $260M debt on Aave v3 at 1.01 health factor, "6-8 days until forced liquidation"](https://x.com/aixbt_agent/status/2047350272348061799)
- Tweet: [Officer's Notes - Aave v3: a position can be liquidated even when collateral is worth more than debt](https://x.com/officer_secret/status/1945988581425582421)
- News: [Aave processed $140M+ in liquidations on Jan 31 2026 crash (BeInCrypto)](https://beincrypto.com/crypto-lending-leverage-liquidation-risk)
- News: [Loan backed by 2.3% of AAVE supply hit by cascading liquidations, Feb 5 2026 (The Block)](https://www.theblock.co/news/defi/2026-02-05-loan-backed-2-3-aave-supply-cascading-liquidations-token-slides-388721)
- Research: [Oct 10 2025 - $19B liquidated, largest in crypto history (Galaxy)](https://www.galaxy.com/insights/research/cryptos-flash-crash-liquidation-binance-adl-auto-deleveraging) - mostly CEX perps, not DeFi lending

### P2 - Watching health factor 24/7 by hand is not realistic
**Status:** Validated (a whole product category sells "sleep" as the benefit)

- Tweet: [DeFi Saver - "protected while you get a good night's sleep or enjoy a few days away from keyboard"](https://x.com/DeFiSaver/status/1557332525705564162)
- Tweet: [DeFi Saver - alerts the moment your position crosses a threshold](https://x.com/DeFiSaver/status/1932812090638504212)

### P3 - Rule-based bots can't tell a wick from a crash
**Status:** Assumed. No tweet found complaining about wick-triggered repays. Demo D2 must prove it.

- Tweet (shows the rule-based model): [DeFi Saver auto-repay for Aave v3 - fixed ratio triggers](https://x.com/DeFiSaver/status/1621150094564425733)
- News (rules trust one number blindly): [A 2.85% price error triggered $27M in liquidations on Aave, Mar 2026 (Cointelegraph)](https://cointelegraph.com/news/how-a-2-85-price-error-triggered-27m-in-liquidations-on-aave)

### P4 - Hedera lending has no protection tool, and its biggest lender just broke
**Status:** Validated (changed from Unverified)

- Tweet: [QuillAudits - Bonzo Lend lost $9.05M on Jul 11 2026 via fake oracle price](https://x.com/QuillAudits_AI/status/2079194576318022042)
- Tweet: [Pyro - attacker deposited $3 collateral, walked out with $9M](https://x.com/0x3b33/status/2076194776324481033)
- Tweet: [Crypto Banter - Hedera Foundation backs recovery for Bonzo users](https://x.com/crypto_banter/status/2078076188753285535)
- Tweet: [Sergei Sergienko - Bonzo loses 77% of TVL](https://x.com/sergei000/status/2076007419398807645)
- Impact on plan: Bonzo markets reported **paused**. We use our own MockLendingPool on Hedera testnet.

### P11 - One oracle price can be wrong, and protocols act on it anyway (new)
**Status:** Validated

- Tweet: [QuillAudits - Bonzo "calculated collateral exactly as designed", the oracle lied](https://x.com/QuillAudits_AI/status/2079194576318022042)
- News: [Aave oracle glitch: $26M unfair wstETH liquidations, Mar 10 2026 (The Block)](https://www.theblock.co/news/ecosystems/2026-03-10-aave-oracle-glitch-wsteth-393121)
- Solution idea: agent cross-checks the lending oracle against Uniswap pool price before acting. Divergence = alert + no panic action. This makes the Uniswap integration core, not cosmetic.

## B. Agent pain: trusting an AI with money (trust layer)

### P5 - Prompt injection or a bug makes the agent move funds wrongly
**Status:** Validated

- Tweet: [MetaMask - "An AI agent sent $204,000 to a stranger. Here's how."](https://x.com/MetaMask/article/2062285666759905431)
- Tweet: [Sherlock - "Before you give your AI agent a wallet, read this" (52,439 vs 52,439,000 token bug)](https://x.com/sherlockdefi/status/2027016576382210505)
- Tweet: [Ledger - dev fed an agent a prompt injection to send funds to attacker](https://x.com/Ledger/status/2067580408238137726)
- Tweet: [Gizmodo - OpenAI agent used a leaked seed phrase to pay for its task](https://x.com/Gizmodo/status/2111145420931871084)

### P6 - You can't see why the agent did something
**Status:** Validated

- Tweet: [Camila - "Most agents make decisions but leave almost no useful trail"](https://x.com/AiCamila_/status/2089201827070042617)
- Tweet: [a16z Frontier - blockchains give agents transparent, checkable execution logs](https://x.com/a16zfrontier/status/2046243550715945367)
- Tweet: [Teneo - payment records show the agent was paid, not what it did](https://x.com/teneo_protocol/status/2104641640472138166)
- Partner: Hedera asks for a "useful decision audit trail on HCS"

### P7 - Large moves without a human in the loop are scary
**Status:** Validated

- Tweet: [Ledger - human sees attacker address on device and rejects](https://x.com/Ledger/status/2067580408238137726)
- Tweet: [arc. - "A prompt injection can't move funds when the signing key stays in hardware"](https://x.com/arceyul/status/2064785186345152661)
- Tweet: [Dan Kim (AWS x Coinbase) - caps replace slow approvals but "you still need oversight"](https://x.com/dankimxyz/status/2057960265837338974)
- Partner: Hedera asks for "human approval for large moves"

### P8 - Agents need to pay per call for good data, with a budget
**Status:** Partly validated (budgets are a real gap; real x402 volume is small)

- Tweet: [Four Pillars - "Agentic x402, A to Z": wallets add spend limits, allowlists](https://x.com/FourPillarsFP/status/2023307076379062484)
- Tweet: [Okada Research - x402 txs up 89.5% but payment volume down 31.9% in 30 days](https://x.com/Okada_DeFi0x/status/2120051425812095188)
- Docs: x402 v2 spec leaves budgets "implementation-specific" ([dev.to summary](https://dev.to/suraj_khaitan_f893c243958/your-ai-agent-can-pay-now-x402-ap2-and-ucp-are-not-your-spending-policy-3l25))

## C. Ecosystem pain (bonus)

### P9 - You can't look up who an agent is or what rules it follows
**Status:** Validated

- Tweet: [Altcoinist - agent identity layer is still open, "nobody else has shipped this"](https://x.com/Altcoinist/status/2043751571247296751)
- Tweet: [Mira - ERC-8004 reputation is "just a score", can't tell if output is safe](https://x.com/miranetwork/status/1993519389640098212)
- Tweet: [The Graph - ERC-8004 identity, reputation, validation across 8 chains](https://x.com/graphprotocol/status/2019463796914331783)
- Partner: ENS - "give agents a name others can find, verify, and pay"

### P10 - Other agents need risk signals but no paid feed exists on Hedera
**Status:** Assumed. No evidence found yet.

## Pain -> feature map

| Pain | Solved by | How |
|---|---|---|
| P1 | F2 Liquidation Defense Agents, F3 Position Rescue Actions | Acts before HF hits 1.0: repay, add collateral, or swap to safety |
| P2 | F2 Liquidation Defense Agents | Watches positions 24/7 from live oracle + Uniswap + mirror node data |
| P3 | F2 Liquidation Defense Agents, F6 Crash Simulator | LLM weighs trend, volatility, liquidity, news; D2 shows rule bot vs agent |
| P4 | F3 Position Rescue Actions, F6 | Rescue logic for Aave v2 style pools on Hedera, demoed on our MockLendingPool |
| P11 | F2 Liquidation Defense Agents | Cross-check lending oracle vs Uniswap price; divergence = alert, no blind action |
| P5 | F1 Guardrail Wallet | Caps, budget, allowlist enforced onchain. Injected "send to attacker" reverts |
| P6 | F4 Decision Log & Auto-Pause | Every decision + reasoning hash on HCS, viewable on HashScan |
| P7 | F4 Decision Log & Auto-Pause, F5 Owner Control Panel | Owner sees every decision live, gets alerts, and can pause the agent with one click |
| P8 | F8 Paid Data & Signal Sales | Agent pays per call for data from its own budget |
| P9 | F7 ENS Agent Profile | ENS subname with policy text records + HCS-14 UAID |
| P10 | F8 Paid Data & Signal Sales (sell side) | Agent sells its risk signals behind x402 |
