// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ILendingPool} from "./interfaces/ILendingPool.sol";
import {ISwapper} from "./interfaces/ISwapper.sol";
import {IPriceOracle} from "./interfaces/IPriceOracle.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @title GuardrailWallet (F1)
/// @notice Holds the funds and is itself the borrower on the lending pool. The agent key can only call
/// three typed rescue actions (repay, supplyCollateral, deleverage), none of which can lower the health
/// factor. Each is capped per token (max per tx, max per UTC day) and limited to allowlisted pools,
/// swappers and tokens. Every action keeps funds inside this wallet or the pool position.
/// There is deliberately no generic execute(). Owner: policy, risk profile, withdraw, pause, unpause.
/// Watchdog: pause only.
contract GuardrailWallet is Ownable, Pausable {
    using SafeERC20 for IERC20;

    bytes32 public constant REPAY = "REPAY";
    bytes32 public constant SUPPLY = "SUPPLY";
    bytes32 public constant DELEVERAGE = "DELEVERAGE";
    uint256 private constant BPS = 10_000;
    uint256 public constant MAX_SLIPPAGE_BPS = 2_000; // owner can loosen the deleverage floor to 20% at most
    uint256 private constant VARIABLE_RATE = 2;
    uint256 public constant MIN_TRIGGER_HF = 1.2e18; // stays above the agent's fixed emergency floor (HF 1.1)
    uint256 public constant MAX_TARGET_HF = 3e18;

    struct Policy {
        uint256 maxPerTx;
        uint256 dailyCap;
    }

    address public immutable agent;
    address public immutable watchdog;

    /// @notice Price source for the deleverage min-out floor, and the max slippage below the oracle quote.
    IPriceOracle public oracle;
    uint256 public maxSlippageBps;

    /// @notice Owner's risk preference, HF scaled 1e18. Read by the agent every tick; not enforced onchain.
    /// triggerHf: the agent starts acting below it. targetHf: the HF a rescue aims for. Default "Balanced".
    uint256 public triggerHf = 1.5e18;
    uint256 public targetHf = 1.7e18;

    mapping(address token => Policy) public policy;
    mapping(address pool => bool) public allowedPools;
    mapping(address swapper => bool) public allowedSwappers;
    mapping(address token => bool) public allowedTokens;
    mapping(address token => uint256) private _spentDay; // UTC day index of the last recorded spend
    mapping(address token => uint256) private _spent; // total spent on _spentDay

    error InvalidRoles();
    error RenounceDisabled();
    error NotAgent();
    error NotOwnerOrWatchdog();
    error ZeroAmount();
    error PoolNotAllowed(address pool);
    error SwapperNotAllowed(address swapper);
    error TokenNotAllowed(address token);
    error ExceedsMaxPerTx(address token, uint256 amount, uint256 maxPerTx);
    error ExceedsDailyCap(address token, uint256 spentAfter, uint256 dailyCap);
    error SlippageExceeded(uint256 received, uint256 minOut);
    error MinOutTooLow(uint256 minOut, uint256 floor);
    error OracleNotSet();
    error PriceUnavailable(address asset);
    error InvalidSlippage();
    error HealthFactorNotImproved(uint256 before, uint256 after_);
    error InvalidRiskProfile(uint256 triggerHf, uint256 targetHf);

    event ActionExecuted(bytes32 indexed kind, address indexed target, address indexed token, uint256 amount);
    /// @notice Extra detail for deleverage: the sale price is received / collateralAmount.
    event Deleveraged(
        address indexed collateralAsset,
        uint256 collateralAmount,
        address indexed debtAsset,
        uint256 received,
        uint256 repaid
    );
    event PolicySet(address indexed token, uint256 maxPerTx, uint256 dailyCap);
    event PoolSet(address indexed pool, bool allowed);
    event SwapperSet(address indexed swapper, bool allowed);
    event TokenSet(address indexed token, bool allowed);
    event SlippageGuardSet(address indexed oracle, uint256 maxSlippageBps);
    event RiskProfileSet(uint256 triggerHf, uint256 targetHf);
    event SpentReset(address indexed token);
    event Withdrawn(address indexed token, uint256 amount, address indexed to);
    // Paused(address account) / Unpaused(address account) come from OpenZeppelin Pausable.

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    constructor(address owner_, address agent_, address watchdog_) Ownable(owner_) {
        if (
            agent_ == address(0) || watchdog_ == address(0) || agent_ == owner_ || watchdog_ == owner_
                || agent_ == watchdog_
        ) {
            revert InvalidRoles();
        }
        agent = agent_;
        watchdog = watchdog_;
    }

    // ---------------------------------------------------------------- agent actions

    /// @notice Repay this wallet's debt from idle funds in the wallet. Only the amount the pool actually
    /// takes (capped at the debt) counts toward the caps and is emitted; any rest stays in the wallet.
    function repay(address pool, address asset, uint256 amount) external onlyAgent whenNotPaused {
        _requirePool(pool);
        uint256 spentBefore = _checkCaps(asset, amount);
        IERC20(asset).forceApprove(pool, amount);
        uint256 paid = ILendingPool(pool).repay(asset, amount, VARIABLE_RATE, address(this));
        IERC20(asset).forceApprove(pool, 0);
        _recordSpend(asset, spentBefore, paid);
        emit ActionExecuted(REPAY, pool, asset, paid);
    }

    /// @notice Add idle collateral from the wallet to this wallet's position.
    function supplyCollateral(address pool, address asset, uint256 amount) external onlyAgent whenNotPaused {
        _requirePool(pool);
        _spend(asset, amount);
        IERC20(asset).forceApprove(pool, amount);
        ILendingPool(pool).deposit(asset, amount, address(this), 0);
        IERC20(asset).forceApprove(pool, 0);
        emit ActionExecuted(SUPPLY, pool, asset, amount);
    }

    /// @notice Atomic deleverage: withdraw collateral into this wallet, swap it for the debt asset, repay.
    /// Reverts unless minOut clears the oracle floor, the wallet really received >= minOut, and the
    /// position's health factor strictly improves. Only the collateral token's caps are charged.
    /// Note: the pool checks HF after the withdraw step, so this only works while that slice keeps HF >= 1.
    function deleverage(
        address pool,
        address swapper,
        address collateralAsset,
        address debtAsset,
        uint256 collateralAmount,
        uint256 minOut
    ) external onlyAgent whenNotPaused {
        _requirePool(pool);
        if (!allowedSwappers[swapper]) revert SwapperNotAllowed(swapper);
        if (!allowedTokens[debtAsset] || debtAsset == collateralAsset) revert TokenNotAllowed(debtAsset);
        _spend(collateralAsset, collateralAmount);
        uint256 floor = minOutFloor(collateralAsset, debtAsset, collateralAmount);
        if (minOut < floor) revert MinOutTooLow(minOut, floor);
        uint256 hfBefore = _healthFactor(pool);

        ILendingPool(pool).withdraw(collateralAsset, collateralAmount, address(this));

        uint256 balBefore = IERC20(debtAsset).balanceOf(address(this));
        IERC20(collateralAsset).forceApprove(swapper, collateralAmount);
        ISwapper(swapper).swap(collateralAsset, debtAsset, collateralAmount, minOut);
        IERC20(collateralAsset).forceApprove(swapper, 0);
        uint256 received = IERC20(debtAsset).balanceOf(address(this)) - balBefore;
        if (received < minOut) revert SlippageExceeded(received, minOut);

        IERC20(debtAsset).forceApprove(pool, received);
        uint256 repaid = ILendingPool(pool).repay(debtAsset, received, VARIABLE_RATE, address(this));
        IERC20(debtAsset).forceApprove(pool, 0);

        uint256 hfAfter = _healthFactor(pool);
        if (hfAfter <= hfBefore) revert HealthFactorNotImproved(hfBefore, hfAfter);
        emit ActionExecuted(DELEVERAGE, pool, collateralAsset, collateralAmount);
        emit Deleveraged(collateralAsset, collateralAmount, debtAsset, received, repaid);
    }

    // ---------------------------------------------------------------- owner

    function setPolicy(address token, uint256 maxPerTx, uint256 dailyCap) external onlyOwner {
        policy[token] = Policy(maxPerTx, dailyCap);
        emit PolicySet(token, maxPerTx, dailyCap);
    }

    function setPool(address pool, bool allowed) external onlyOwner {
        allowedPools[pool] = allowed;
        emit PoolSet(pool, allowed);
    }

    function setSwapper(address swapper, bool allowed) external onlyOwner {
        allowedSwappers[swapper] = allowed;
        emit SwapperSet(swapper, allowed);
    }

    function setToken(address token, bool allowed) external onlyOwner {
        allowedTokens[token] = allowed;
        emit TokenSet(token, allowed);
    }

    /// @notice Clear the agent's spend counter for `token` (demo re-runs on the same UTC day).
    function resetSpent(address token) external onlyOwner {
        delete _spent[token];
        delete _spentDay[token];
        emit SpentReset(token);
    }

    function setSlippageGuard(address oracle_, uint256 maxSlippageBps_) external onlyOwner {
        if (maxSlippageBps_ > MAX_SLIPPAGE_BPS) revert InvalidSlippage();
        oracle = IPriceOracle(oracle_);
        maxSlippageBps = maxSlippageBps_;
        emit SlippageGuardSet(oracle_, maxSlippageBps_);
    }

    /// @notice Set the HF band the agent works in. Requires MIN_TRIGGER_HF <= trigger < target <= MAX_TARGET_HF.
    function setRiskProfile(uint256 triggerHf_, uint256 targetHf_) external onlyOwner {
        if (triggerHf_ < MIN_TRIGGER_HF || targetHf_ <= triggerHf_ || targetHf_ > MAX_TARGET_HF) {
            revert InvalidRiskProfile(triggerHf_, targetHf_);
        }
        triggerHf = triggerHf_;
        targetHf = targetHf_;
        emit RiskProfileSet(triggerHf_, targetHf_);
    }

    function withdraw(address token, uint256 amount, address to) external onlyOwner {
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, amount, to);
    }

    /// @notice Owner opens or tops up the position: deposit wallet-held collateral and/or borrow into the wallet.
    /// Not subject to agent caps. Either amount may be 0.
    function openPosition(
        address pool,
        address collateral,
        uint256 collateralAmount,
        address debtAsset,
        uint256 borrowAmount
    ) external onlyOwner {
        if (collateralAmount > 0) {
            IERC20(collateral).forceApprove(pool, collateralAmount);
            ILendingPool(pool).deposit(collateral, collateralAmount, address(this), 0);
            IERC20(collateral).forceApprove(pool, 0);
        }
        if (borrowAmount > 0) {
            ILendingPool(pool).borrow(debtAsset, borrowAmount, VARIABLE_RATE, 0, address(this));
        }
    }

    /// @notice Owner exit path: repay the wallet's debt from wallet funds. No caps, works while paused.
    /// @param amount type(uint256).max repays the full debt.
    function ownerRepay(address pool, address asset, uint256 amount) external onlyOwner {
        IERC20(asset).forceApprove(pool, amount);
        ILendingPool(pool).repay(asset, amount, VARIABLE_RATE, address(this));
        IERC20(asset).forceApprove(pool, 0);
    }

    /// @notice Owner exit path: pull collateral from the pool into this wallet (then use `withdraw`).
    /// No caps, works while paused. The pool still enforces HF >= 1.
    function ownerWithdrawCollateral(address pool, address asset, uint256 amount) external onlyOwner {
        ILendingPool(pool).withdraw(asset, amount, address(this));
    }

    /// @notice Ownership can never move to the agent or watchdog key (keeps the three roles separate).
    function transferOwnership(address newOwner) public override onlyOwner {
        if (newOwner == agent || newOwner == watchdog) revert InvalidRoles();
        super.transferOwnership(newOwner);
    }

    /// @notice Disabled: an ownerless wallet could never be unpaused or withdrawn from.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function pause() external {
        if (msg.sender != owner() && msg.sender != watchdog) revert NotOwnerOrWatchdog();
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ---------------------------------------------------------------- views

    /// @return Amount of `token` the agent has used in the current UTC day.
    /// @dev ponytail: fixed UTC-day window (block.timestamp / 1 days). Ceiling: an agent can spend up to
    /// 2x dailyCap across midnight (cap at 23:59, cap again at 00:00). Upgrade path: rolling 24h window
    /// or a token bucket refilling dailyCap / 1 days per second.
    function spentToday(address token) public view returns (uint256) {
        return _spentDay[token] == block.timestamp / 1 days ? _spent[token] : 0;
    }

    /// @notice Lowest minOut deleverage accepts: oracle value of amountIn in tokenOut, minus maxSlippageBps.
    function minOutFloor(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        if (address(oracle) == address(0)) revert OracleNotSet();
        uint256 unitIn = 10 ** IERC20Metadata(tokenIn).decimals();
        uint256 unitOut = 10 ** IERC20Metadata(tokenOut).decimals();
        uint256 priceIn = oracle.getPrice(tokenIn);
        if (priceIn == 0) revert PriceUnavailable(tokenIn);
        uint256 priceOut = oracle.getPrice(tokenOut);
        if (priceOut == 0) revert PriceUnavailable(tokenOut);
        uint256 quote = amountIn * priceIn * unitOut / (priceOut * unitIn);
        return quote * (BPS - maxSlippageBps) / BPS;
    }

    // ---------------------------------------------------------------- internal

    function _healthFactor(address pool) private view returns (uint256 hf) {
        (,,,,, hf) = ILendingPool(pool).getUserAccountData(address(this));
    }

    function _requirePool(address pool) private view {
        if (!allowedPools[pool]) revert PoolNotAllowed(pool);
    }

    function _spend(address token, uint256 amount) private {
        _recordSpend(token, _checkCaps(token, amount), amount);
    }

    /// @return spentBefore Agent spend of `token` so far in the current UTC day.
    function _checkCaps(address token, uint256 amount) private view returns (uint256 spentBefore) {
        if (!allowedTokens[token]) revert TokenNotAllowed(token);
        if (amount == 0) revert ZeroAmount();
        Policy memory p = policy[token];
        if (amount > p.maxPerTx) revert ExceedsMaxPerTx(token, amount, p.maxPerTx);
        spentBefore = spentToday(token);
        if (spentBefore + amount > p.dailyCap) revert ExceedsDailyCap(token, spentBefore + amount, p.dailyCap);
    }

    function _recordSpend(address token, uint256 spentBefore, uint256 amount) private {
        _spentDay[token] = block.timestamp / 1 days;
        _spent[token] = spentBefore + amount;
    }
}
