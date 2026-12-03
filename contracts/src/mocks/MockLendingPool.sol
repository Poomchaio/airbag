// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MockOracle} from "./MockOracle.sol";

/// @notice Minimal Aave v2 style lending pool (subset) for the crash demo (F3, F6).
/// Simplifications: no interest, no aTokens / debt tokens, one variable rate mode, no credit delegation
/// (borrow onBehalfOf must be msg.sender). All values in getUserAccountData are USD with 8 decimals
/// where Aave v2 uses ETH; healthFactor is 1e18 scaled like Aave.
contract MockLendingPool is Ownable {
    using SafeERC20 for IERC20;

    uint256 public constant LTV_BPS = 7500; // max borrow vs collateral value
    uint256 public constant LIQ_THRESHOLD_BPS = 8000;
    uint256 public constant LIQ_BONUS_BPS = 1000; // liquidator gets 10% extra collateral (borrower penalty)
    uint256 public constant CLOSE_FACTOR_BPS = 5000; // max 50% of a debt per liquidation
    uint256 public constant HF_ONE = 1e18;
    uint256 private constant BPS = 10_000;

    MockOracle public immutable oracle;

    address[] public reserves;
    mapping(address => bool) public isReserve;
    mapping(address user => mapping(address asset => uint256)) public collateralOf;
    mapping(address user => mapping(address asset => uint256)) public debtOf;

    error UnknownReserve(address asset);
    error ZeroAmount();
    error InsufficientCollateral();
    error HealthFactorTooLow(uint256 healthFactor);
    error HealthFactorNotBelowOne(uint256 healthFactor);
    error BorrowExceedsLtv();
    error NoDebt();
    error DelegationNotSupported();

    event ReserveAdded(address indexed asset);
    event Deposit(address indexed asset, address indexed user, address indexed onBehalfOf, uint256 amount);
    event Withdraw(address indexed asset, address indexed user, address indexed to, uint256 amount);
    event Borrow(address indexed asset, address indexed user, uint256 amount);
    event Repay(address indexed asset, address indexed user, address indexed repayer, uint256 amount);
    event LiquidationCall(
        address indexed collateralAsset,
        address indexed debtAsset,
        address indexed user,
        uint256 debtCovered,
        uint256 collateralSeized,
        address liquidator
    );

    constructor(MockOracle oracle_) Ownable(msg.sender) {
        oracle = oracle_;
    }

    function addReserve(address asset) external onlyOwner {
        if (isReserve[asset]) return;
        isReserve[asset] = true;
        reserves.push(asset);
        emit ReserveAdded(asset);
    }

    function deposit(address asset, uint256 amount, address onBehalfOf, uint16 /* referralCode */ ) external {
        _requireReserve(asset);
        if (amount == 0) revert ZeroAmount();
        collateralOf[onBehalfOf][asset] += amount;
        IERC20(asset).safeTransferFrom(msg.sender, address(this), amount);
        emit Deposit(asset, msg.sender, onBehalfOf, amount);
    }

    /// @param amount type(uint256).max withdraws everything. Reverts if the caller's HF would drop below 1.
    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        _requireReserve(asset);
        uint256 balance = collateralOf[msg.sender][asset];
        if (amount == type(uint256).max) amount = balance;
        if (amount == 0) revert ZeroAmount();
        if (amount > balance) revert InsufficientCollateral();
        collateralOf[msg.sender][asset] = balance - amount;
        uint256 hf = healthFactor(msg.sender);
        if (hf < HF_ONE) revert HealthFactorTooLow(hf);
        IERC20(asset).safeTransfer(to, amount);
        emit Withdraw(asset, msg.sender, to, amount);
        return amount;
    }

    function borrow(
        address asset,
        uint256 amount,
        uint256, /* interestRateMode */
        uint16, /* referralCode */
        address onBehalfOf
    ) external {
        _requireReserve(asset);
        if (onBehalfOf != msg.sender) revert DelegationNotSupported();
        if (amount == 0) revert ZeroAmount();
        debtOf[msg.sender][asset] += amount;
        (uint256 collateralUsd, uint256 debtUsd) = _totals(msg.sender);
        if (debtUsd * BPS > collateralUsd * LTV_BPS) revert BorrowExceedsLtv();
        IERC20(asset).safeTransfer(msg.sender, amount);
        emit Borrow(asset, msg.sender, amount);
    }

    /// @param amount Capped at the outstanding debt (type(uint256).max repays all). Returns the amount repaid.
    function repay(address asset, uint256 amount, uint256, /* rateMode */ address onBehalfOf)
        external
        returns (uint256)
    {
        _requireReserve(asset);
        uint256 debt = debtOf[onBehalfOf][asset];
        if (debt == 0) revert NoDebt();
        uint256 paid = amount < debt ? amount : debt;
        if (paid == 0) revert ZeroAmount();
        debtOf[onBehalfOf][asset] = debt - paid;
        IERC20(asset).safeTransferFrom(msg.sender, address(this), paid);
        emit Repay(asset, onBehalfOf, msg.sender, paid);
        return paid;
    }

    /// @notice Anyone can liquidate a position with HF < 1. Covers at most 50% of the debt and seizes
    /// collateral worth the covered debt plus a 10% bonus.
    function liquidate(address collateralAsset, address debtAsset, address user, uint256 debtToCover)
        external
        returns (uint256 debtCovered, uint256 collateralSeized)
    {
        _requireReserve(collateralAsset);
        _requireReserve(debtAsset);
        uint256 hf = healthFactor(user);
        if (hf >= HF_ONE) revert HealthFactorNotBelowOne(hf);

        uint256 maxCover = debtOf[user][debtAsset] * CLOSE_FACTOR_BPS / BPS;
        debtCovered = debtToCover < maxCover ? debtToCover : maxCover;

        uint256 debtUnit = 10 ** IERC20Metadata(debtAsset).decimals();
        uint256 collUnit = 10 ** IERC20Metadata(collateralAsset).decimals();
        uint256 debtPrice = oracle.getPrice(debtAsset);
        uint256 collPrice = oracle.getPrice(collateralAsset);

        collateralSeized = debtCovered * debtPrice * collUnit * (BPS + LIQ_BONUS_BPS) / (collPrice * debtUnit * BPS);
        uint256 available = collateralOf[user][collateralAsset];
        if (collateralSeized > available) {
            collateralSeized = available;
            debtCovered = available * collPrice * debtUnit * BPS / (debtPrice * collUnit * (BPS + LIQ_BONUS_BPS));
        }
        if (debtCovered == 0) revert ZeroAmount();

        debtOf[user][debtAsset] -= debtCovered;
        collateralOf[user][collateralAsset] = available - collateralSeized;
        IERC20(debtAsset).safeTransferFrom(msg.sender, address(this), debtCovered);
        IERC20(collateralAsset).safeTransfer(msg.sender, collateralSeized);
        emit LiquidationCall(collateralAsset, debtAsset, user, debtCovered, collateralSeized, msg.sender);
    }

    /// @notice Aave v2 tuple. "ETH" fields are USD with 8 decimals here.
    function getUserAccountData(address user)
        external
        view
        returns (
            uint256 totalCollateralETH,
            uint256 totalDebtETH,
            uint256 availableBorrowsETH,
            uint256 currentLiquidationThreshold,
            uint256 ltv,
            uint256 healthFactor_
        )
    {
        (totalCollateralETH, totalDebtETH) = _totals(user);
        uint256 maxDebt = totalCollateralETH * LTV_BPS / BPS;
        availableBorrowsETH = maxDebt > totalDebtETH ? maxDebt - totalDebtETH : 0;
        currentLiquidationThreshold = LIQ_THRESHOLD_BPS;
        ltv = LTV_BPS;
        healthFactor_ = _hf(totalCollateralETH, totalDebtETH);
    }

    /// @return 1e18-scaled health factor; type(uint256).max when there is no debt.
    function healthFactor(address user) public view returns (uint256) {
        (uint256 collateralUsd, uint256 debtUsd) = _totals(user);
        return _hf(collateralUsd, debtUsd);
    }

    function reservesCount() external view returns (uint256) {
        return reserves.length;
    }

    function _hf(uint256 collateralUsd, uint256 debtUsd) private pure returns (uint256) {
        if (debtUsd == 0) return type(uint256).max;
        return collateralUsd * LIQ_THRESHOLD_BPS * HF_ONE / (debtUsd * BPS);
    }

    function _totals(address user) private view returns (uint256 collateralUsd, uint256 debtUsd) {
        uint256 n = reserves.length;
        for (uint256 i; i < n; ++i) {
            address asset = reserves[i];
            uint256 coll = collateralOf[user][asset];
            uint256 debt = debtOf[user][asset];
            if (coll == 0 && debt == 0) continue;
            uint256 price = oracle.getPrice(asset);
            uint256 unit = 10 ** IERC20Metadata(asset).decimals();
            collateralUsd += coll * price / unit;
            debtUsd += debt * price / unit;
        }
    }

    function _requireReserve(address asset) private view {
        if (!isReserve[asset]) revert UnknownReserve(asset);
    }
}
