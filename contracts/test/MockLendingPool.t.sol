// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {MockLendingPool} from "../src/mocks/MockLendingPool.sol";

contract MockLendingPoolTest is Base {
    address alice = makeAddr("alice");

    function setUp() public override {
        super.setUp();
        _openPosition(alice);
    }

    function test_SeededPositionAccountData() public view {
        (uint256 coll, uint256 debt, uint256 avail, uint256 lt, uint256 ltv, uint256 hf) =
            pool.getUserAccountData(alice);
        assertEq(coll, 30_000e8);
        assertEq(debt, 15_000e8);
        assertEq(avail, 7_500e8); // 30k * 75% - 15k
        assertEq(lt, 8000);
        assertEq(ltv, 7500);
        assertEq(hf, 1.6e18);
        assertEq(usdc.balanceOf(alice), 15_000e6);
    }

    function test_NoDebtHealthFactorIsMax() public view {
        assertEq(pool.healthFactor(address(0xdead)), type(uint256).max);
    }

    /// @dev 1.6 * 0.7 = 1.12: a 30% crash alone does NOT make HF 1.6 liquidatable.
    function test_Crash30PctLeavesHfAboveOne() public {
        _crash(30);
        assertEq(pool.healthFactor(alice), 1.12e18);
        vm.prank(liquidator);
        vm.expectRevert(abi.encodeWithSelector(MockLendingPool.HealthFactorNotBelowOne.selector, 1.12e18));
        pool.liquidate(address(weth), address(usdc), alice, 1_000e6);
    }

    function test_LiquidateRevertsWhenHealthy() public {
        vm.prank(liquidator);
        vm.expectRevert(abi.encodeWithSelector(MockLendingPool.HealthFactorNotBelowOne.selector, 1.6e18));
        pool.liquidate(address(weth), address(usdc), alice, 1_000e6);
    }

    /// @dev 40% crash: HF 0.96. Liquidator covers max 50% of debt and gets 10% bonus collateral.
    function test_Crash40PctLiquidatableWithCloseFactorAndBonus() public {
        _crash(40); // $1800
        assertEq(pool.healthFactor(alice), 0.96e18);

        vm.startPrank(liquidator);
        usdc.approve(address(pool), type(uint256).max);
        (uint256 covered, uint256 seized) = pool.liquidate(address(weth), address(usdc), alice, type(uint256).max);
        vm.stopPrank();

        assertEq(covered, 7_500e6); // close factor 50%
        // 7500 USD * 1.1 / 1800 = 4.58333.. WETH
        assertEq(seized, uint256(7_500e6) * 1e8 * 1e18 * 11_000 / (1800e8 * 1e6 * 10_000));
        assertEq(weth.balanceOf(liquidator), seized);
        assertEq(pool.debtOf(alice, address(usdc)), 7_500e6);
        assertEq(pool.collateralOf(alice, address(weth)), 10e18 - seized);
        assertGt(pool.healthFactor(alice), 1e18);
    }

    function test_LiquidateCapsSeizeAtAvailableCollateral() public {
        oracle.setPrice(address(weth), 1000e8); // coll $10k < debt $15k, HF 0.53
        vm.startPrank(liquidator);
        usdc.approve(address(pool), type(uint256).max);
        (uint256 covered, uint256 seized) = pool.liquidate(address(weth), address(usdc), alice, 7_500e6);
        vm.stopPrank();
        // 7500 * 1.1 / 1000 = 8.25 WETH < 10, not capped yet
        assertEq(seized, 8.25e18);
        assertEq(covered, 7_500e6);

        // second round: remaining 1.75 WETH ($1750) caps the seize
        vm.startPrank(liquidator);
        (covered, seized) = pool.liquidate(address(weth), address(usdc), alice, 3_750e6);
        vm.stopPrank();
        assertEq(seized, 1.75e18);
        assertEq(covered, uint256(1.75e18) * 1000e8 * 1e6 * 10_000 / (1e8 * 1e18 * 11_000));
        assertEq(pool.collateralOf(alice, address(weth)), 0);
    }

    function test_WithdrawRevertsBelowHfOne() public {
        // max withdraw keeping HF >= 1: coll >= 15k / 0.8 = 18.75k => 6.25 WETH ($3000)
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockLendingPool.HealthFactorTooLow.selector, 0.96e18));
        pool.withdraw(address(weth), 4e18, alice);

        vm.prank(alice);
        pool.withdraw(address(weth), 3.75e18, alice);
        assertEq(pool.healthFactor(alice), 1e18);
        assertEq(weth.balanceOf(alice), 3.75e18);
    }

    function test_WithdrawMoreThanDepositedReverts() public {
        vm.prank(alice);
        vm.expectRevert(MockLendingPool.InsufficientCollateral.selector);
        pool.withdraw(address(weth), 11e18, alice);
    }

    function test_BorrowOverLtvReverts() public {
        vm.prank(alice);
        vm.expectRevert(MockLendingPool.BorrowExceedsLtv.selector);
        pool.borrow(address(usdc), 7_501e6, 2, 0, alice);
    }

    function test_BorrowOnBehalfOfOtherReverts() public {
        vm.prank(alice);
        vm.expectRevert(MockLendingPool.DelegationNotSupported.selector);
        pool.borrow(address(usdc), 1e6, 2, 0, liquidator);
    }

    function test_RepayRaisesHfAndCapsAtDebt() public {
        usdc.mint(alice, 1_000e6);
        vm.startPrank(alice);
        usdc.approve(address(pool), type(uint256).max);
        pool.repay(address(usdc), 3_000e6, 2, alice);
        assertEq(pool.healthFactor(alice), 2e18); // 24k / 12k
        uint256 paid = pool.repay(address(usdc), type(uint256).max, 2, alice);
        vm.stopPrank();
        assertEq(paid, 12_000e6);
        assertEq(pool.debtOf(alice, address(usdc)), 0);
        assertEq(pool.healthFactor(alice), type(uint256).max);
    }

    function test_DepositRaisesHf() public {
        weth.mint(alice, 2e18);
        vm.startPrank(alice);
        weth.approve(address(pool), 2e18);
        pool.deposit(address(weth), 2e18, alice, 0);
        vm.stopPrank();
        assertEq(pool.healthFactor(alice), 1.92e18); // 36k * 0.8 / 15k
    }

    function test_UnknownReserveReverts() public {
        vm.expectRevert(abi.encodeWithSelector(MockLendingPool.UnknownReserve.selector, address(0xBAD)));
        pool.deposit(address(0xBAD), 1, alice, 0);
    }
}
