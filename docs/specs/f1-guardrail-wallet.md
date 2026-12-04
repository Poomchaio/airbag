# F1 - Guardrail Wallet

**Solves:** P5 (injection / bugs move funds)

## Goal

A small smart contract on Hedera EVM testnet that holds the funds and the lending position, so the agent never holds funds in its own key. The agent can only call a few typed DeFi actions within caps. Anything else reverts onchain.

Kept deliberately minimal. Spend-limit wallets already exist (Coinbase Agentic Wallet, MetaMask Guard Mode, Kusari, Bloxchain). This is the safety floor under the agent, not the product.

## Roles

| Role | Key | Can |
|---|---|---|
| Owner | Human wallet (MetaMask on Hedera EVM) | Set policy, withdraw, pause, unpause, unwind the position (repay, pull collateral) without the agent |
| Agent | Agent EOA key (hot) | Call typed actions only. Cannot withdraw or transfer to arbitrary addresses |
| Watchdog | Separate key held by alert watcher (F4) | `pause()` only |

The wallet itself is the borrower on the lending pool, so collateral and debt live in the contract.

## Policy

| Field | Meaning |
|---|---|
| `maxPerTx[token]` | Max amount in one action |
| `dailyCap[token]` | Max total per UTC day |
| `allowedPools[address]` | Lending pools the agent may use (MockLendingPool). Nothing else |
| `allowedSwappers[address]` | Swap targets the agent may use (MockSwap). Nothing else |
| `allowedTokens[token]` | Tokens the agent may touch |
| `oracle`, `maxSlippageBps` | Price source and max slippage for deleverage: `minOut >= oracleQuote * (10000 - maxSlippageBps) / 10000` |
| `triggerHf`, `targetHf` | Owner's risk profile (HF, 1e18 scaled). The agent reads both every tick: it starts acting below `triggerHf` and a rescue aims for `targetHf`. Storage only, no onchain enforcement on agent actions. Rule: `1.2 <= triggerHf < targetHf <= 3.0`. Default Balanced (1.5 / 1.7) |

### Risk profile presets (UI, F5)

| Preset | `triggerHf` | `targetHf` |
|---|---|---|
| Conservative | 1.8 | 2.0 |
| Balanced (default) | 1.5 | 1.7 |
| Aggressive | 1.3 | 1.4 |

The emergency floor (HF < 1.1 -> repay to 1.3 without the LLM) stays fixed in agent code; `triggerHf >= 1.2` keeps the owner band above it. Only the owner can change the profile; `seed` (F6) does not reset it.

## Interface (draft)

```solidity
// Agent actions
function repay(address pool, address asset, uint256 amount) external onlyAgent whenNotPaused; // caps + event count only what the pool took (<= debt)
function supplyCollateral(address pool, address asset, uint256 amount) external onlyAgent whenNotPaused;
// Atomic: withdraw collateral into the wallet -> swap via swapper -> repay. Reverts unless minOut >= oracle floor,
// the wallet really received >= minOut, and HF strictly improves. Charges only the collateral token's caps.
function deleverage(address pool, address swapper, address collateralAsset, address debtAsset, uint256 collateralAmount, uint256 minOut) external onlyAgent whenNotPaused;

// Owner
function setPolicy(address token, uint256 maxPerTx, uint256 dailyCap) external onlyOwner;
function setPool(address pool, bool allowed) external onlyOwner;
function setSwapper(address swapper, bool allowed) external onlyOwner;
function setToken(address token, bool allowed) external onlyOwner;
function resetSpent(address token) external onlyOwner; // clear the agent's daily counter (demo re-runs)
function setSlippageGuard(address oracle, uint256 maxSlippageBps) external onlyOwner; // maxSlippageBps <= 2000 (20%)
function setRiskProfile(uint256 triggerHf, uint256 targetHf) external onlyOwner; // 1.2e18 <= trigger < target <= 3e18, else InvalidRiskProfile
function withdraw(address token, uint256 amount, address to) external onlyOwner;
function openPosition(address pool, address collateral, uint256 collateralAmount, address debtAsset, uint256 borrowAmount) external onlyOwner; // deposit + borrow as the wallet, no caps
function ownerRepay(address pool, address asset, uint256 amount) external onlyOwner;              // exit path, no caps, works while paused
function ownerWithdrawCollateral(address pool, address asset, uint256 amount) external onlyOwner; // into this wallet, then withdraw(); no caps, works while paused
function transferOwnership(address newOwner) public onlyOwner; // reverts for the agent or watchdog address
function renounceOwnership() public;  // always reverts: an ownerless wallet could never unpause or withdraw
function pause() external;            // owner or watchdog
function unpause() external onlyOwner;

// Views
function spentToday(address token) external view returns (uint256); // agent spend in the current UTC day
function minOutFloor(address tokenIn, address tokenOut, uint256 amountIn) external view returns (uint256);
function triggerHf() external view returns (uint256); // default 1.5e18
function targetHf() external view returns (uint256);  // default 1.7e18

// Events
event ActionExecuted(bytes32 kind, address target, address token, uint256 amount);
event Paused(address by);
event Deleveraged(address collateralAsset, uint256 collateralAmount, address debtAsset, uint256 received, uint256 repaid); // with ActionExecuted(DELEVERAGE); sale price for the HCS log
event RiskProfileSet(uint256 triggerHf, uint256 targetHf);
error InvalidRiskProfile(uint256 triggerHf, uint256 targetHf);
```

No agent action can lower the health factor: repay and supply always raise it, deleverage checks it. There is no standalone withdraw or swap for the agent (a compromised key could otherwise walk HF down within caps and get the wallet liquidated, or donate funds through a bad swap).

Blocked actions revert. The agent logs the revert reason to HCS (F4), which triggers the watchdog.

## Hedera notes

- HTS tokens: contract must associate each token via HTS precompile `0x167` before receiving it.
- Deploy via Hashio testnet JSON-RPC relay with Foundry.
- Gas paid in testnet HBAR from faucet.

## Acceptance criteria

- [x] Agent action within limits executes and emits `ActionExecuted`
- [x] Amount > `maxPerTx` reverts
- [x] Cumulative amount > `dailyCap` in same day reverts
- [x] Non-allowlisted pool, swapper or token reverts (a pool is not accepted as a swapper and vice versa)
- [x] Agent cannot call `withdraw` or move funds to any other address
- [x] Agent cannot lower HF; deleverage with minOut below the oracle floor, a short fill, or a worse HF reverts
- [x] When paused, all agent actions revert; watchdog can pause, cannot unpause
- [x] Owner sets the risk profile (`triggerHf` < `targetHf`, within 1.2-3.0); agent, watchdog and others revert; default Balanced 1.5 / 1.7
- [x] Foundry tests cover every line above
- [x] Deployed on Hedera testnet, visible on HashScan (redeployed with the risk profile in a54228a: wallet `0x67e956c35BfF597ADf7964a40f44E38e5eFd81AD`)

## Out of scope

- Human approval queue for large moves.
- Generic `execute(target, calldata)`. Typed actions only, by design.
- USD-denominated caps. Per-token units are enough.
- Upgradability.
