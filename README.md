# Airbag

**Sleep through the crash.**

A smart DeFi agent on Hedera that protects lending positions from liquidation, running inside an onchain guardrail wallet.

- Event: ETHGlobal Agentic Markets (async), track "Start from Scratch". **Submission deadline: Sun Dec 6 2026, 12:00 pm EST**
- Network: Hedera **testnet only**. Zero spend.

## Docs

| Doc | What |
|---|---|
| [docs/pains.md](docs/pains.md) | Pains we solve, evidence, and which feature solves each |
| [docs/plan.md](docs/plan.md) | Partner picks, event rules, architecture, 4-day plan, cut order, open questions |
| [docs/specs/](docs/specs/) | One spec per feature (F1-F8) |

## Partner picks

| Partner | Track | What we use |
|---|---|---|
| Hedera | Smartest DeFi Agent, Most Profitable Agent | Agent, Guardrail Wallet on Hedera EVM, HCS audit log, x402 |
| ENS | AI Agents with ENSv2 | Agent name on Sepolia, policy + endpoint in text records, live policy check |
| Uniswap | Build with Uniswap | Uniswap pool price + liquidity as market data and oracle cross-check |
