// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {MockSwap} from "../src/mocks/MockSwap.sol";

contract MockSwapTest is Base {
    MockSwap swapper;
    address bob = makeAddr("bob");

    function setUp() public override {
        super.setUp();
        swapper = new MockSwap(oracle);
        usdc.mint(address(swapper), 100_000e6);
        weth.mint(address(swapper), 100e18);
        weth.mint(bob, 1e18);
        vm.prank(bob);
        weth.approve(address(swapper), type(uint256).max);
    }

    function test_SwapAtOraclePriceMinusFee() public {
        vm.prank(bob);
        uint256 out = swapper.swap(address(weth), address(usdc), 1e18, 2_991e6);
        assertEq(out, 2_991e6); // 3000 * 0.997
        assertEq(usdc.balanceOf(bob), 2_991e6);
        assertEq(weth.balanceOf(bob), 0);
    }

    function test_SwapUsesCurrentOraclePrice() public {
        _crash(30);
        assertEq(swapper.quote(address(weth), address(usdc), 1e18), 2_093.7e6); // 2100 * 0.997
        assertEq(swapper.quote(address(usdc), address(weth), 2_100e6), 0.997e18);
    }

    function test_SwapBelowMinOutReverts() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(MockSwap.InsufficientOutput.selector, 2_991e6, 3_000e6));
        swapper.swap(address(weth), address(usdc), 1e18, 3_000e6);
    }

    function test_SwapWithoutLiquidityReverts() public {
        weth.mint(bob, 100e18);
        vm.prank(bob);
        vm.expectRevert(); // ERC20InsufficientBalance on payout
        swapper.swap(address(weth), address(usdc), 100e18, 0);
    }
}
