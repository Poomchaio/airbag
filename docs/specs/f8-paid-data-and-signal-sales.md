# F8 - Paid Data & Signal Sales (x402)

**Solves:** P8 (agent decides on free/stale data), P10 (no paid risk feed). Partner: Hedera (Most Profitable Agent track).

**Priority:** last feature. Built only after F1-F6 are done.

## Buy side (Could)

The agent pays per call for inputs it uses in decisions.

| Input | Seller | Price (testnet) |
|---|---|---|
| News / sentiment for collateral asset | Our own small x402 proxy over a free news API, or another team's agent | ~0.01 HBAR |
| Price / volatility feed | Another team's agent if available, else our proxy | ~0.01 HBAR |

Note: paying our own proxy proves the flow but does not count as "revenue from others" for the seller. Prefer buying from other teams where possible.

- Client: x402 fetch wrapper, facilitator `x402.org` with network `hedera:testnet`, asset HBAR (`0.0.0`, tinybars). Facilitator pays network fees.
- Payments are signed by the agent's Hedera account, not the Guardrail Wallet contract. Budget for data is enforced by:
  1. Funding a separate small "data" account (hard cap = its balance), and
  2. A daily data budget check in the Safety Checker.
- Every payment logged to HCS ledger (F4) as `cost`.

## Sell side (Could, needed only for the Most Profitable Agent track)

Endpoint that sells the Market Watcher's risk signals to other agents.

```
GET /v1/risk?asset=<tokenId>
402 -> pay 0.05 HBAR (testnet)
200 -> { "asset", "price", "change1h", "volatility", "riskScore": 0-100, "summary", "ts" }
```

- Every sale logged to HCS ledger as `revenue` with payer account.
- Adaptive pricing: price rises when request volume is high; if the agent's balance falls below its daily cost, it cuts data purchases first (matches "adaptive agent" idea).
- Listed in a directory / UCP if one is available, and posted in the ETHGlobal Discord by Day 6.

## Acceptance criteria

- [ ] Agent pays for at least one input via x402 on Hedera testnet; tx visible on HashScan
- [ ] Data budget exceeded -> agent stops buying and decides with cached data
- [ ] (Sell) Another account (not ours) pays the endpoint at least once
- [ ] All payments in and out appear in HCS ledger

## Out of scope

- Mainnet. Real money.
- USDC payments (HBAR only; testnet USDC needs faucet + association).
