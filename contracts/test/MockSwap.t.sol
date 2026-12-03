// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.t.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {MockSwap} from "../src/mocks/MockSwap.sol";

contract MockSwapTest is Base {
    address bob = makeAddr("bob");

    function setUp() public override {
        super.setUp(); // swapper funded with 1M mUSDC, 500 mWETH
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
        weth.mint(bob, 400e18);
        uint256 out = swapper.quote(address(weth), address(usdc), 401e18); // 401 * 2991 > 1M liquidity
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, address(swapper), 1_000_000e6, out)
        );
        vm.prank(bob);
        swapper.swap(address(weth), address(usdc), 401e18, 0);
    }
}
