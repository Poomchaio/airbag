// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {MockToken} from "../src/mocks/MockToken.sol";
import {MockOracle} from "../src/mocks/MockOracle.sol";
import {MockLendingPool} from "../src/mocks/MockLendingPool.sol";
import {GuardrailWallet} from "../src/GuardrailWallet.sol";

/// @notice F6 `seed`: put the demo back to its start state on an existing deployment.
/// Resets prices ($3000 / $1), brings the guarded wallet and the unguarded twin back to HF 1.6,
/// refills the wallet's idle buffer (2k mUSDC, 2 mWETH), unpauses the wallet and resets the agent's
/// daily spend counters.
/// Broadcast as the owner via keystore: --account airbag-owner --sender <owner>. Reads deployments/<chainid>.json.
contract Seed is Script {
    uint256 constant WETH_PRICE = 3000e8;

    MockToken weth;
    MockToken usdc;
    MockLendingPool pool;

    function run() external {
        string memory json =
            vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json"));
        weth = MockToken(vm.parseJsonAddress(json, ".mWETH"));
        usdc = MockToken(vm.parseJsonAddress(json, ".mUSDC"));
        pool = MockLendingPool(vm.parseJsonAddress(json, ".pool"));
        MockOracle oracle = MockOracle(vm.parseJsonAddress(json, ".oracle"));
        GuardrailWallet wallet = GuardrailWallet(vm.parseJsonAddress(json, ".wallet"));
        address unguarded = vm.parseJsonAddress(json, ".unguarded");
        address liquidator = vm.parseJsonAddress(json, ".liquidator");

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        require(deployer == wallet.owner(), "Seed: broadcast as the wallet owner (--account / --sender)");
        oracle.setPrice(address(weth), WETH_PRICE);
        oracle.setPrice(address(usdc), 1e8);

        // Idle mWETH above the 2 mWETH buffer (e.g. sent in by hand) goes back in
        // as collateral first, so the position is re-targeted on everything the wallet holds.
        uint256 idleWeth = weth.balanceOf(address(wallet));
        if (idleWeth > 2e18) wallet.openPosition(address(pool), address(weth), idleWeth - 2e18, address(usdc), 0);

        (uint256 addColl, uint256 addDebt) = _toHf16(address(wallet));
        if (addColl > 0) weth.mint(address(wallet), addColl);
        if (addColl > 0 || addDebt > 0) {
            wallet.openPosition(address(pool), address(weth), addColl, address(usdc), addDebt);
        }
        if (addDebt > 0) wallet.withdraw(address(usdc), addDebt, deployer);
        _topUp(address(wallet), usdc, 2_000e6);
        _topUp(address(wallet), weth, 2e18);
        if (wallet.paused()) wallet.unpause();
        wallet.resetSpent(address(usdc)); // so a second demo take the same UTC day is not capped
        wallet.resetSpent(address(weth));

        _topUp(liquidator, usdc, 100_000e6);

        if (unguarded == deployer) {
            (addColl, addDebt) = _toHf16(deployer);
            if (addColl > 0) {
                weth.mint(deployer, addColl);
                weth.approve(address(pool), addColl);
                pool.deposit(address(weth), addColl, deployer, 0);
            }
            if (addDebt > 0) pool.borrow(address(usdc), addDebt, 2, 0, deployer);
        }
        vm.stopBroadcast();

        console.log("wallet HF (1e18):   ", pool.healthFactor(address(wallet)));
        console.log("unguarded HF (1e18):", pool.healthFactor(unguarded));
    }

    /// @dev Collateral (mWETH) and debt (mUSDC) to add so HF = 1.6 at $3000:
    /// HF = coll * 3000 * 0.8 / debt = 1.6  <=>  debt = coll * 1500. Empty position -> 10 mWETH / 15k mUSDC.
    function _toHf16(address user) private view returns (uint256 addColl, uint256 addDebt) {
        uint256 coll = pool.collateralOf(user, address(weth));
        uint256 debt = pool.debtOf(user, address(usdc));
        if (coll == 0 && debt == 0) return (10e18, 15_000e6);
        uint256 targetDebt = coll * 1500 / 1e12; // 18 -> 6 decimals
        if (debt < targetDebt) return (0, targetDebt - debt);
        uint256 targetColl = debt * 1e12 / 1500;
        if (targetColl > coll) return (targetColl - coll, 0);
    }

    function _topUp(address to, MockToken token, uint256 target) private {
        uint256 bal = token.balanceOf(to);
        if (bal < target) token.mint(to, target - bal);
    }
}
