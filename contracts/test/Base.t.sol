// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockToken} from "../src/mocks/MockToken.sol";
import {MockOracle} from "../src/mocks/MockOracle.sol";
import {MockLendingPool} from "../src/mocks/MockLendingPool.sol";

/// @dev Shared fixture: mWETH $3000, mUSDC $1, funded pool.
abstract contract Base is Test {
    uint256 constant WETH_PRICE = 3000e8;
    uint256 constant USDC_PRICE = 1e8;

    MockToken weth;
    MockToken usdc;
    MockOracle oracle;
    MockLendingPool pool;

    address liquidator = makeAddr("liquidator");

    function setUp() public virtual {
        weth = new MockToken("Mock WETH", "mWETH", 18);
        usdc = new MockToken("Mock USDC", "mUSDC", 6);
        oracle = new MockOracle();
        oracle.setPrice(address(weth), WETH_PRICE);
        oracle.setPrice(address(usdc), USDC_PRICE);
        pool = new MockLendingPool(oracle);
        pool.addReserve(address(weth));
        pool.addReserve(address(usdc));
        usdc.mint(address(pool), 1_000_000e6);
        usdc.mint(liquidator, 100_000e6);
    }

    /// @dev 10 mWETH ($30k) collateral, 15k mUSDC debt -> HF = 30k * 0.8 / 15k = 1.6
    function _openPosition(address user) internal {
        weth.mint(user, 10e18);
        vm.startPrank(user);
        weth.approve(address(pool), 10e18);
        pool.deposit(address(weth), 10e18, user, 0);
        pool.borrow(address(usdc), 15_000e6, 2, 0, user);
        vm.stopPrank();
    }

    function _crash(uint256 pct) internal {
        oracle.setPrice(address(weth), WETH_PRICE * (100 - pct) / 100);
    }
}
