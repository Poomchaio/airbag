// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockToken} from "../src/mocks/MockToken.sol";
import {MockOracle} from "../src/mocks/MockOracle.sol";
import {MockLendingPool} from "../src/mocks/MockLendingPool.sol";
import {MockSwap} from "../src/mocks/MockSwap.sol";
import {GuardrailWallet} from "../src/GuardrailWallet.sol";

/// @dev Shared fixture: mWETH $3000, mUSDC $1, funded pool and swap, and a GuardrailWallet that holds
/// a position at HF 1.6 plus an idle buffer (2000 mUSDC, 2 mWETH), mirroring script/Deploy.s.sol.
abstract contract Base is Test {
    uint256 constant WETH_PRICE = 3000e8;
    uint256 constant USDC_PRICE = 1e8;

    MockToken weth;
    MockToken usdc;
    MockOracle oracle;
    MockLendingPool pool;
    MockSwap swapper;
    GuardrailWallet wallet;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address watchdog = makeAddr("watchdog");
    address attacker = makeAddr("attacker");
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

        swapper = new MockSwap(oracle);
        usdc.mint(address(swapper), 1_000_000e6);
        weth.mint(address(swapper), 500e18);

        wallet = new GuardrailWallet(owner, agent, watchdog);
        vm.startPrank(owner);
        wallet.setPool(address(pool), true);
        wallet.setSwapper(address(swapper), true);
        wallet.setToken(address(weth), true);
        wallet.setToken(address(usdc), true);
        wallet.setPolicy(address(usdc), 500e6, 2_000e6);
        wallet.setPolicy(address(weth), 1e18, 3e18);
        wallet.setSlippageGuard(address(oracle), 100); // deleverage minOut >= oracle quote - 1%
        vm.stopPrank();

        // owner funds the wallet, opens 10 mWETH / 15k mUSDC (HF 1.6), keeps 2 mWETH idle,
        // takes the borrowed mUSDC out and leaves a 2k mUSDC buffer for rescues.
        weth.mint(address(wallet), 12e18);
        usdc.mint(address(wallet), 2_000e6);
        vm.startPrank(owner);
        wallet.openPosition(address(pool), address(weth), 10e18, address(usdc), 15_000e6);
        wallet.withdraw(address(usdc), 15_000e6, owner);
        vm.stopPrank();
    }

    function _hf() internal view returns (uint256) {
        return pool.healthFactor(address(wallet));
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
