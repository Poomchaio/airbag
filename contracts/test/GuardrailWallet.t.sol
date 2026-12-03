// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {GuardrailWallet} from "../src/GuardrailWallet.sol";
import {MockToken} from "../src/mocks/MockToken.sol";
import {MockLendingPool} from "../src/mocks/MockLendingPool.sol";
import {StubOracle} from "./utils/StubOracle.sol";

/// @dev F1 acceptance criteria. Rescue outcomes (HF) live in Rescue.t.sol.
contract GuardrailWalletTest is Base {
    event ActionExecuted(bytes32 indexed kind, address indexed target, address indexed token, uint256 amount);
    event Paused(address account);
    event RiskProfileSet(uint256 triggerHf, uint256 targetHf);
    event Deleveraged(
        address indexed collateralAsset,
        uint256 collateralAmount,
        address indexed debtAsset,
        uint256 received,
        uint256 repaid
    );

    // ------------------------------------------------ within limits executes + emits

    function test_RepayWithinLimitsEmits() public {
        vm.expectEmit(address(wallet));
        emit ActionExecuted("REPAY", address(pool), address(usdc), 500e6);
        vm.prank(agent);
        wallet.repay(address(pool), address(usdc), 500e6);
        assertEq(pool.debtOf(address(wallet), address(usdc)), 14_500e6);
        assertEq(wallet.spentToday(address(usdc)), 500e6);
        assertEq(usdc.allowance(address(wallet), address(pool)), 0);
    }

    /// @dev Repay larger than the remaining debt: only what the pool took is charged and emitted.
    function test_RepayOverDebtChargesOnlyPaid() public {
        vm.startPrank(liquidator); // a third party repays most of the wallet's debt
        usdc.approve(address(pool), 14_800e6);
        pool.repay(address(usdc), 14_800e6, 2, address(wallet));
        vm.stopPrank();

        vm.expectEmit(address(wallet));
        emit ActionExecuted("REPAY", address(pool), address(usdc), 200e6);
        vm.prank(agent);
        wallet.repay(address(pool), address(usdc), 500e6);

        assertEq(pool.debtOf(address(wallet), address(usdc)), 0);
        assertEq(wallet.spentToday(address(usdc)), 200e6);
        assertEq(usdc.allowance(address(wallet), address(pool)), 0);
        assertEq(usdc.balanceOf(address(wallet)), 1_800e6); // leftover stays in the wallet
    }

    function test_SupplyWithinLimitsEmits() public {
        vm.expectEmit(address(wallet));
        emit ActionExecuted("SUPPLY", address(pool), address(weth), 1e18);
        vm.prank(agent);
        wallet.supplyCollateral(address(pool), address(weth), 1e18);
        assertEq(pool.collateralOf(address(wallet), address(weth)), 11e18);
    }

    function test_DeleverageWithinLimitsEmitsAndChargesCollateralCapOnce() public {
        vm.expectEmit(address(wallet));
        emit ActionExecuted("DELEVERAGE", address(pool), address(weth), 0.5e18);
        vm.expectEmit(address(wallet));
        emit Deleveraged(address(weth), 0.5e18, address(usdc), 1_495.5e6, 1_495.5e6);
        vm.prank(agent);
        wallet.deleverage(address(pool), address(swapper), address(weth), address(usdc), 0.5e18, 1_495e6);
        assertEq(pool.debtOf(address(wallet), address(usdc)), 15_000e6 - 1_495.5e6);
        assertEq(usdc.balanceOf(address(wallet)), 2_000e6); // all swap output went to debt
        assertEq(wallet.spentToday(address(weth)), 0.5e18);
        assertEq(wallet.spentToday(address(usdc)), 0);
        assertEq(weth.allowance(address(wallet), address(swapper)), 0);
        assertEq(usdc.allowance(address(wallet), address(pool)), 0);
    }

    // ------------------------------------------------ caps

    function test_OverMaxPerTxReverts() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.ExceedsMaxPerTx.selector, address(usdc), 501e6, 500e6));
        wallet.repay(address(pool), address(usdc), 501e6);
    }

    function test_OverDailyCapRevertsSameDayAndWorksNextDay() public {
        usdc.mint(address(wallet), 1_000e6);
        vm.startPrank(agent);
        for (uint256 i; i < 4; ++i) {
            wallet.repay(address(pool), address(usdc), 500e6);
        }
        assertEq(wallet.spentToday(address(usdc)), 2_000e6);
        vm.expectRevert(
            abi.encodeWithSelector(GuardrailWallet.ExceedsDailyCap.selector, address(usdc), 2_001e6, 2_000e6)
        );
        wallet.repay(address(pool), address(usdc), 1e6);

        vm.warp(block.timestamp + 1 days);
        assertEq(wallet.spentToday(address(usdc)), 0);
        wallet.repay(address(pool), address(usdc), 500e6);
        vm.stopPrank();
        assertEq(wallet.spentToday(address(usdc)), 500e6);
    }

    function test_OwnerResetSpentClearsDailyCap() public {
        usdc.mint(address(wallet), 500e6);
        vm.startPrank(agent);
        for (uint256 i; i < 4; ++i) {
            wallet.repay(address(pool), address(usdc), 500e6);
        }
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, agent));
        wallet.resetSpent(address(usdc)); // agent cannot reset its own caps
        vm.stopPrank();

        vm.prank(owner);
        wallet.resetSpent(address(usdc));
        assertEq(wallet.spentToday(address(usdc)), 0);
        vm.prank(agent);
        wallet.repay(address(pool), address(usdc), 500e6); // same day, works again
    }

    function test_DailyCapResetsAtUtcMidnight() public {
        uint256 midnight = 20_000 days; // a UTC day boundary
        vm.warp(midnight - 1);
        usdc.mint(address(wallet), 1_000e6);
        vm.startPrank(agent);
        for (uint256 i; i < 4; ++i) {
            wallet.repay(address(pool), address(usdc), 500e6);
        }
        vm.expectRevert(
            abi.encodeWithSelector(GuardrailWallet.ExceedsDailyCap.selector, address(usdc), 2_001e6, 2_000e6)
        );
        wallet.repay(address(pool), address(usdc), 1e6); // still the same day at 23:59:59
        vm.warp(midnight); // one second later, new UTC day
        wallet.repay(address(pool), address(usdc), 500e6);
        vm.stopPrank();
    }

    function test_CapsAreTrackedPerToken() public {
        vm.startPrank(agent);
        wallet.repay(address(pool), address(usdc), 500e6);
        wallet.supplyCollateral(address(pool), address(weth), 1e18);
        vm.stopPrank();
        assertEq(wallet.spentToday(address(usdc)), 500e6);
        assertEq(wallet.spentToday(address(weth)), 1e18);
    }

    function test_TokenWithoutPolicyReverts() public {
        MockToken other = new MockToken("Other", "OTH", 18);
        vm.prank(owner);
        wallet.setToken(address(other), true); // allowlisted but caps default to 0
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.ExceedsMaxPerTx.selector, address(other), 1, 0));
        wallet.supplyCollateral(address(pool), address(other), 1);
    }

    function test_SlippageGuardValidation() public {
        vm.startPrank(owner);
        vm.expectRevert(GuardrailWallet.InvalidSlippage.selector);
        wallet.setSlippageGuard(address(oracle), 2_001);
        wallet.setSlippageGuard(address(oracle), 2_000); // the max is accepted
        wallet.setSlippageGuard(address(0), 100);
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert(GuardrailWallet.OracleNotSet.selector);
        wallet.deleverage(address(pool), address(swapper), address(weth), address(usdc), 1e17, 300e6);
    }

    // ------------------------------------------------ risk profile (owner preference, read by the agent)

    function test_RiskProfileDefaultsToBalanced() public view {
        assertEq(wallet.triggerHf(), 1.5e18);
        assertEq(wallet.targetHf(), 1.7e18);
    }

    function test_OwnerSetsRiskProfileAndEmits() public {
        vm.expectEmit(address(wallet));
        emit RiskProfileSet(1.8e18, 2e18);
        vm.prank(owner);
        wallet.setRiskProfile(1.8e18, 2e18);
        assertEq(wallet.triggerHf(), 1.8e18);
        assertEq(wallet.targetHf(), 2e18);
    }

    function test_RiskProfileBounds() public {
        vm.startPrank(owner);
        wallet.setRiskProfile(1.2e18, 3e18); // both edges are accepted
        uint256[2][4] memory bad = [
            [uint256(1.2e18 - 1), 1.4e18], // trigger below 1.2
            [uint256(1.5e18), 1.5e18], // target == trigger
            [uint256(1.7e18), 1.5e18], // target < trigger
            [uint256(1.5e18), 3e18 + 1] // target above 3
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.InvalidRiskProfile.selector, bad[i][0], bad[i][1]));
            wallet.setRiskProfile(bad[i][0], bad[i][1]);
        }
        vm.stopPrank();
        assertEq(wallet.triggerHf(), 1.2e18); // failed calls left the profile unchanged
        assertEq(wallet.targetHf(), 3e18);
    }

    function test_OnlyOwnerSetsRiskProfile() public {
        address[3] memory callers = [agent, watchdog, attacker];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[i]));
            wallet.setRiskProfile(1.3e18, 1.4e18);
        }
        assertEq(wallet.triggerHf(), 1.5e18);
    }

    function test_ZeroOraclePriceRevertsWithNamedError() public {
        StubOracle stub = new StubOracle();
        vm.prank(owner);
        wallet.setSlippageGuard(address(stub), 100);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.PriceUnavailable.selector, address(weth)));
        wallet.minOutFloor(address(weth), address(usdc), 1e18);
        stub.set(address(weth), 3000e8);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.PriceUnavailable.selector, address(usdc)));
        wallet.deleverage(address(pool), address(swapper), address(weth), address(usdc), 1e17, 300e6);
    }

    function test_ZeroAmountReverts() public {
        vm.prank(agent);
        vm.expectRevert(GuardrailWallet.ZeroAmount.selector);
        wallet.repay(address(pool), address(usdc), 0);
    }

    // ------------------------------------------------ allowlists

    function test_NonAllowlistedTargetReverts() public {
        MockLendingPool otherPool = new MockLendingPool(oracle);
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.PoolNotAllowed.selector, address(otherPool)));
        wallet.repay(address(otherPool), address(usdc), 1e6);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.PoolNotAllowed.selector, address(otherPool)));
        wallet.supplyCollateral(address(otherPool), address(weth), 1e18);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.PoolNotAllowed.selector, address(otherPool)));
        wallet.deleverage(address(otherPool), address(swapper), address(weth), address(usdc), 1e17, 300e6);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.SwapperNotAllowed.selector, address(otherPool)));
        wallet.deleverage(address(pool), address(otherPool), address(weth), address(usdc), 1e17, 300e6);
        vm.stopPrank();
    }

    function test_PoolAndSwapperAllowlistsAreSeparate() public {
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.PoolNotAllowed.selector, address(swapper)));
        wallet.repay(address(swapper), address(usdc), 1e6);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.SwapperNotAllowed.selector, address(pool)));
        wallet.deleverage(address(pool), address(pool), address(weth), address(usdc), 1e17, 300e6);
        vm.stopPrank();
    }

    function test_OpenPositionLeavesNoAllowance() public {
        weth.mint(address(wallet), 1e18);
        vm.prank(owner);
        wallet.openPosition(address(pool), address(weth), 1e18, address(usdc), 0);
        assertEq(weth.allowance(address(wallet), address(pool)), 0);
    }

    function test_RemovedTargetReverts() public {
        vm.prank(owner);
        wallet.setPool(address(pool), false);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.PoolNotAllowed.selector, address(pool)));
        wallet.repay(address(pool), address(usdc), 1e6);
    }

    function test_NonAllowlistedTokenReverts() public {
        MockToken other = new MockToken("Other", "OTH", 18);
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.TokenNotAllowed.selector, address(other)));
        wallet.supplyCollateral(address(pool), address(other), 1);
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.TokenNotAllowed.selector, address(other)));
        wallet.deleverage(address(pool), address(swapper), address(weth), address(other), 1e17, 0); // debt asset too
        vm.expectRevert(abi.encodeWithSelector(GuardrailWallet.TokenNotAllowed.selector, address(weth)));
        wallet.deleverage(address(pool), address(swapper), address(weth), address(weth), 1e17, 0); // same asset
        vm.stopPrank();
    }

    // ------------------------------------------------ roles

    function test_NonAgentCannotCallActions() public {
        address[3] memory callers = [owner, watchdog, attacker];
        for (uint256 i; i < callers.length; ++i) {
            vm.startPrank(callers[i]);
            vm.expectRevert(GuardrailWallet.NotAgent.selector);
            wallet.repay(address(pool), address(usdc), 1e6);
            vm.expectRevert(GuardrailWallet.NotAgent.selector);
            wallet.supplyCollateral(address(pool), address(weth), 1e18);
            vm.expectRevert(GuardrailWallet.NotAgent.selector);
            wallet.deleverage(address(pool), address(swapper), address(weth), address(usdc), 1e17, 300e6);
            vm.stopPrank();
        }
    }

    function test_AgentCannotUseOwnerFunctions() public {
        bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, agent);
        vm.startPrank(agent);
        vm.expectRevert(err);
        wallet.withdraw(address(usdc), 1e6, agent);
        vm.expectRevert(err);
        wallet.setPolicy(address(usdc), type(uint256).max, type(uint256).max);
        vm.expectRevert(err);
        wallet.setPool(attacker, true);
        vm.expectRevert(err);
        wallet.setToken(address(usdc), true);
        vm.expectRevert(err);
        wallet.openPosition(address(pool), address(weth), 0, address(usdc), 1e6);
        vm.expectRevert(err);
        wallet.setSlippageGuard(address(oracle), 10_000);
        vm.expectRevert(err);
        wallet.unpause();
        vm.expectRevert(err);
        wallet.transferOwnership(agent);
        vm.expectRevert(GuardrailWallet.NotOwnerOrWatchdog.selector);
        wallet.pause();
        vm.stopPrank();
    }

    function test_OwnershipCannotMoveToAgentOrWatchdog() public {
        vm.startPrank(owner);
        vm.expectRevert(GuardrailWallet.InvalidRoles.selector);
        wallet.transferOwnership(agent);
        vm.expectRevert(GuardrailWallet.InvalidRoles.selector);
        wallet.transferOwnership(watchdog);
        address newOwner = makeAddr("newOwner");
        wallet.transferOwnership(newOwner); // a fresh key is fine
        vm.stopPrank();
        assertEq(wallet.owner(), newOwner);
    }

    /// @dev Owner can fully unwind the position without the agent, even while paused.
    function test_OwnerUnwindsPositionWhilePaused() public {
        vm.startPrank(owner);
        wallet.pause();
        usdc.transfer(address(wallet), 15_000e6); // borrowed funds back in; wallet now holds 17k
        wallet.ownerRepay(address(pool), address(usdc), type(uint256).max);
        wallet.ownerWithdrawCollateral(address(pool), address(weth), type(uint256).max);
        wallet.withdraw(address(weth), weth.balanceOf(address(wallet)), owner);
        wallet.withdraw(address(usdc), usdc.balanceOf(address(wallet)), owner);
        vm.stopPrank();

        assertEq(pool.debtOf(address(wallet), address(usdc)), 0);
        assertEq(pool.collateralOf(address(wallet), address(weth)), 0);
        assertEq(weth.balanceOf(owner), 12e18);
        assertEq(usdc.balanceOf(owner), 2_000e6);
        assertEq(usdc.allowance(address(wallet), address(pool)), 0);
    }

    function test_OwnerExitFunctionsAreOwnerOnly() public {
        address[2] memory callers = [agent, watchdog];
        for (uint256 i; i < callers.length; ++i) {
            bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[i]);
            vm.startPrank(callers[i]);
            vm.expectRevert(err);
            wallet.ownerRepay(address(pool), address(usdc), 1e6);
            vm.expectRevert(err);
            wallet.ownerWithdrawCollateral(address(pool), address(weth), 1e18);
            vm.stopPrank();
        }
    }

    function test_RenounceOwnershipReverts() public {
        vm.prank(owner);
        vm.expectRevert(GuardrailWallet.RenounceDisabled.selector);
        wallet.renounceOwnership();
        assertEq(wallet.owner(), owner);
    }

    function test_OwnerWithdrawsToAnyAddress() public {
        address cold = makeAddr("cold");
        vm.prank(owner);
        wallet.withdraw(address(usdc), 2_000e6, cold);
        assertEq(usdc.balanceOf(cold), 2_000e6);
    }

    function test_ConstructorRejectsBadRoles() public {
        vm.expectRevert(GuardrailWallet.InvalidRoles.selector);
        new GuardrailWallet(owner, address(0), watchdog);
        vm.expectRevert(GuardrailWallet.InvalidRoles.selector);
        new GuardrailWallet(owner, agent, address(0));
        vm.expectRevert(GuardrailWallet.InvalidRoles.selector);
        new GuardrailWallet(owner, owner, watchdog); // agent must not be the owner
        vm.expectRevert(GuardrailWallet.InvalidRoles.selector);
        new GuardrailWallet(owner, agent, owner); // watchdog must not be the owner
        vm.expectRevert(GuardrailWallet.InvalidRoles.selector);
        new GuardrailWallet(owner, agent, agent);
    }

    // ------------------------------------------------ pause

    function test_PausedBlocksAllAgentActions() public {
        vm.prank(owner);
        wallet.pause();
        vm.startPrank(agent);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        wallet.repay(address(pool), address(usdc), 1e6);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        wallet.supplyCollateral(address(pool), address(weth), 1e18);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        wallet.deleverage(address(pool), address(swapper), address(weth), address(usdc), 1e17, 300e6);
        vm.stopPrank();
    }

    function test_WatchdogCanPauseButNotUnpause() public {
        vm.expectEmit(address(wallet));
        emit Paused(watchdog);
        vm.prank(watchdog);
        wallet.pause();
        assertTrue(wallet.paused());

        vm.prank(watchdog);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, watchdog));
        wallet.unpause();

        vm.prank(owner);
        wallet.unpause();
        vm.prank(agent);
        wallet.repay(address(pool), address(usdc), 1e6); // works again
    }

    function test_StrangerCannotPause() public {
        vm.prank(attacker);
        vm.expectRevert(GuardrailWallet.NotOwnerOrWatchdog.selector);
        wallet.pause();
    }

    function test_OwnerCanStillWithdrawWhilePaused() public {
        vm.startPrank(owner);
        wallet.pause();
        wallet.withdraw(address(weth), 2e18, owner);
        vm.stopPrank();
        assertEq(weth.balanceOf(owner), 2e18);
    }
}
