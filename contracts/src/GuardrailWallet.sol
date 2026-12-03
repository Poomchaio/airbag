// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ILendingPool} from "./interfaces/ILendingPool.sol";
import {ISwapper} from "./interfaces/ISwapper.sol";

/// @title GuardrailWallet (F1)
/// @notice Holds the funds and is itself the borrower on the lending pool. The agent key can only call
/// four typed rescue actions, each capped per token (max per tx, max per UTC day) and limited to
/// allowlisted targets and tokens. Every action keeps funds inside this wallet or the pool position.
/// There is deliberately no generic execute(). Owner: policy, withdraw, pause, unpause.
/// Watchdog: pause only.
contract GuardrailWallet is Ownable, Pausable {
    using SafeERC20 for IERC20;

    bytes32 public constant REPAY = "REPAY";
    bytes32 public constant SUPPLY = "SUPPLY";
    bytes32 public constant WITHDRAW = "WITHDRAW";
    bytes32 public constant SWAP = "SWAP";
    uint256 private constant VARIABLE_RATE = 2;

    struct Policy {
        uint256 maxPerTx;
        uint256 dailyCap;
    }

    address public immutable agent;
    address public immutable watchdog;

    mapping(address token => Policy) public policy;
    mapping(address target => bool) public allowedTargets;
    mapping(address token => bool) public allowedTokens;
    mapping(address token => uint256) private _spentDay; // UTC day index of the last recorded spend
    mapping(address token => uint256) private _spent; // total spent on _spentDay

    error InvalidRoles();
    error NotAgent();
    error NotOwnerOrWatchdog();
    error ZeroAmount();
    error TargetNotAllowed(address target);
    error TokenNotAllowed(address token);
    error ExceedsMaxPerTx(address token, uint256 amount, uint256 maxPerTx);
    error ExceedsDailyCap(address token, uint256 spentAfter, uint256 dailyCap);
    error SlippageExceeded(uint256 received, uint256 minOut);

    event ActionExecuted(bytes32 indexed kind, address indexed target, address indexed token, uint256 amount);
    event PolicySet(address indexed token, uint256 maxPerTx, uint256 dailyCap);
    event TargetSet(address indexed target, bool allowed);
    event TokenSet(address indexed token, bool allowed);
    event Withdrawn(address indexed token, uint256 amount, address indexed to);
    // Paused(address account) / Unpaused(address account) come from OpenZeppelin Pausable.

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    constructor(address owner_, address agent_, address watchdog_) Ownable(owner_) {
        if (agent_ == address(0) || watchdog_ == address(0) || agent_ == owner_ || agent_ == watchdog_) {
            revert InvalidRoles();
        }
        agent = agent_;
        watchdog = watchdog_;
    }

    // ---------------------------------------------------------------- agent actions

    /// @notice Repay this wallet's debt from idle funds in the wallet.
    function repay(address pool, address asset, uint256 amount) external onlyAgent whenNotPaused {
        _spend(pool, asset, amount);
        IERC20(asset).forceApprove(pool, amount);
        ILendingPool(pool).repay(asset, amount, VARIABLE_RATE, address(this));
        IERC20(asset).forceApprove(pool, 0); // pool may take less than amount (debt cap)
        emit ActionExecuted(REPAY, pool, asset, amount);
    }

    /// @notice Add idle collateral from the wallet to this wallet's position.
    function supplyCollateral(address pool, address asset, uint256 amount) external onlyAgent whenNotPaused {
        _spend(pool, asset, amount);
        IERC20(asset).forceApprove(pool, amount);
        ILendingPool(pool).deposit(asset, amount, address(this), 0);
        IERC20(asset).forceApprove(pool, 0);
        emit ActionExecuted(SUPPLY, pool, asset, amount);
    }

    /// @notice Pull collateral back into this wallet (first step of a deleverage). Recipient is fixed.
    function withdrawCollateral(address pool, address asset, uint256 amount) external onlyAgent whenNotPaused {
        _spend(pool, asset, amount);
        ILendingPool(pool).withdraw(asset, amount, address(this));
        emit ActionExecuted(WITHDRAW, pool, asset, amount);
    }

    /// @notice Swap wallet funds; output must arrive in this wallet and be >= minOut.
    function swap(address swapper, address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut)
        external
        onlyAgent
        whenNotPaused
    {
        _spend(swapper, tokenIn, amountIn);
        if (!allowedTokens[tokenOut]) revert TokenNotAllowed(tokenOut);
        uint256 before = IERC20(tokenOut).balanceOf(address(this));
        IERC20(tokenIn).forceApprove(swapper, amountIn);
        ISwapper(swapper).swap(tokenIn, tokenOut, amountIn, minOut);
        IERC20(tokenIn).forceApprove(swapper, 0);
        uint256 received = IERC20(tokenOut).balanceOf(address(this)) - before;
        if (received < minOut) revert SlippageExceeded(received, minOut);
        emit ActionExecuted(SWAP, swapper, tokenIn, amountIn);
    }

    // ---------------------------------------------------------------- owner

    function setPolicy(address token, uint256 maxPerTx, uint256 dailyCap) external onlyOwner {
        policy[token] = Policy(maxPerTx, dailyCap);
        emit PolicySet(token, maxPerTx, dailyCap);
    }

    function setTarget(address target, bool allowed) external onlyOwner {
        allowedTargets[target] = allowed;
        emit TargetSet(target, allowed);
    }

    function setToken(address token, bool allowed) external onlyOwner {
        allowedTokens[token] = allowed;
        emit TokenSet(token, allowed);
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
        }
        if (borrowAmount > 0) {
            ILendingPool(pool).borrow(debtAsset, borrowAmount, VARIABLE_RATE, 0, address(this));
        }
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
    function spentToday(address token) public view returns (uint256) {
        return _spentDay[token] == block.timestamp / 1 days ? _spent[token] : 0;
    }

    // ---------------------------------------------------------------- internal

    function _spend(address target, address token, uint256 amount) private {
        if (!allowedTargets[target]) revert TargetNotAllowed(target);
        if (!allowedTokens[token]) revert TokenNotAllowed(token);
        if (amount == 0) revert ZeroAmount();
        Policy memory p = policy[token];
        if (amount > p.maxPerTx) revert ExceedsMaxPerTx(token, amount, p.maxPerTx);
        uint256 spentAfter = spentToday(token) + amount;
        if (spentAfter > p.dailyCap) revert ExceedsDailyCap(token, spentAfter, p.dailyCap);
        _spentDay[token] = block.timestamp / 1 days;
        _spent[token] = spentAfter;
    }
}
