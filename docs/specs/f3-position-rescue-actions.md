# F3 - Position Rescue Actions

**Solves:** P1 (liquidation), P4 (no protection tool on Hedera)

## Goal

The DeFi calls the Guardrail Wallet (F1) makes to rescue a lending position on Hedera testnet. Satisfies the Hedera requirement: "decides on and executes at least one DeFi action on Hedera".

The LLM never calls these directly. Flow: Rescue Planner (LLM) proposes JSON -> Safety Checker validates and simulates -> agent key calls Guardrail Wallet -> wallet calls the pool / swap.

## Rescue options

| # | Action | When it fits | Call |
|---|---|---|---|
| 1 | Repay | Wallet holds idle stablecoin | `MockLendingPool.repay(asset, amount, rateMode=2, onBehalfOf=wallet)` |
| 2 | Supply collateral | Wallet holds idle collateral token | `MockLendingPool.deposit(asset, amount, onBehalfOf=wallet, referralCode=0)` |
| 3 | Deleverage (swap + repay) | No idle funds. Sell part of collateral for stablecoin, then repay | One atomic wallet call `deleverage(pool, swapper, collateral, debt, amount, minOut)`: `withdraw` collateral -> `MockSwap.swap` -> `repay`. Reverts if minOut < oracle quote - `maxSlippageBps`, the fill is short, or HF does not improve. Only works while the withdrawn slice keeps HF >= 1 (pool checks after the withdraw leg); below that use 1 or 2 |
| - | Read position | Every Market Watcher tick | `MockLendingPool.getUserAccountData(wallet)` -> HF, collateral, debt |

Choosing between 1, 2 and 3 is part of the Rescue Planner's decision: cheapest fix that reaches the target HF.

## Protocol targets

All our own contracts on Hedera testnet (see F6 Crash Simulator):

| Contract | Interface | Why ours |
|---|---|---|
| MockLendingPool | Aave v2 subset: `deposit`, `withdraw`, `borrow`, `repay`, `getUserAccountData`, `liquidate` | We must crash the price on demand for the demo. Real testnet prices can't be moved |
| MockSwap | `swap(tokenIn, tokenOut, amountIn, minOut)` at MockOracle price minus a small fee | Mock tokens only exist in our pool, so a real DEX can't trade them |

The pool follows the Aave v2 interface, so pointing the agent at a real Aave v2 style pool later is a config change.

## Priority

- Repay: Must
- Supply collateral: Must
- Deleverage via MockSwap: Should (skip if Day 1 runs late; demo still works with idle stablecoin seeded in the wallet)

## Hedera notes

- Mock tokens are plain ERC20 on Hedera EVM: no HTS association needed.
- Approve pool / MockSwap before transfers.
- Use EVM addresses (from mirror node / HashScan) for contract calls, not `0.0.x` IDs.

## Acceptance criteria

- [ ] Repay via Guardrail Wallet raises HF, tx on HashScan (HF raise proven in tests; testnet tx pending Day 2 agent)
- [x] Supply collateral via Guardrail Wallet raises HF
- [x] (Should) Deleverage via Guardrail Wallet: atomic withdraw + swap + repay raises HF, with oracle-floored `minOut` check
- [x] Pool and swap addresses come from config

## Out of scope

- Real third-party lending or DEX protocols on Hedera.
- Flash-loan based deleveraging.
