// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {MockToken} from "../src/mocks/MockToken.sol";
import {MockOracle} from "../src/mocks/MockOracle.sol";
import {MockLendingPool} from "../src/mocks/MockLendingPool.sol";
import {GuardrailWallet} from "../src/GuardrailWallet.sol";

/// @notice F6 `seed`: put the demo back to its start state on an existing deployment.
/// Resets prices ($3000 / $1), restores the same fixed position for the guarded wallet and the unguarded
/// twin (10 mWETH collateral / 15k mUSDC debt -> HF 1.6) whatever earlier takes left behind, sets the
/// wallet's idle buffer to exactly 2k mUSDC / 2 mWETH (extra goes back to the owner), unpauses the wallet
/// and resets the agent's daily spend counters. The owner's risk profile (triggerHf / targetHf) is kept.
/// Broadcast as the owner via keystore: --account airbag-owner --sender <owner>. Reads deployments/<chainid>.json.
contract Seed is Script {
    uint256 constant WETH_PRICE = 3000e8;
    uint256 constant COLL = 10e18; // HF = 10 * 3000 * 0.8 / 15k = 1.6
    uint256 constant DEBT = 15_000e6;

    MockToken weth;
    MockToken usdc;
    MockLendingPool pool;
    GuardrailWallet wallet;
    address deployer;

    function run() external {
        string memory json =
            vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json"));
        weth = MockToken(vm.parseJsonAddress(json, ".mWETH"));
        usdc = MockToken(vm.parseJsonAddress(json, ".mUSDC"));
        pool = MockLendingPool(vm.parseJsonAddress(json, ".pool"));
        MockOracle oracle = MockOracle(vm.parseJsonAddress(json, ".oracle"));
        wallet = GuardrailWallet(vm.parseJsonAddress(json, ".wallet"));
        address unguarded = vm.parseJsonAddress(json, ".unguarded");
        address liquidator = vm.parseJsonAddress(json, ".liquidator");

        vm.startBroadcast();
        (, deployer,) = vm.readCallers();
        require(deployer == wallet.owner(), "Seed: broadcast as the wallet owner (--account / --sender)");
        oracle.setPrice(address(weth), WETH_PRICE);
        oracle.setPrice(address(usdc), 1e8);

        // Steps run in this order so HF only drops at the last one: add collateral, repay extra debt,
        // pull extra collateral, borrow missing debt. Missing tokens are minted (owner = mock token owner).
        address w = address(wallet);
        uint256 coll = pool.collateralOf(w, address(weth));
        uint256 debt = pool.debtOf(w, address(usdc));
        if (coll < COLL) {
            weth.mint(w, COLL - coll);
            wallet.openPosition(address(pool), address(weth), COLL - coll, address(usdc), 0);
        }
        if (debt > DEBT) {
            usdc.mint(w, debt - DEBT);
            wallet.ownerRepay(address(pool), address(usdc), debt - DEBT);
        }
        if (coll > COLL) wallet.ownerWithdrawCollateral(address(pool), address(weth), coll - COLL);
        if (debt < DEBT) wallet.openPosition(address(pool), address(weth), 0, address(usdc), DEBT - debt);
        _setWalletBalance(usdc, 2_000e6);
        _setWalletBalance(weth, 2e18);
        if (wallet.paused()) wallet.unpause();
        wallet.resetSpent(address(usdc)); // so a second demo take the same UTC day is not capped
        wallet.resetSpent(address(weth));

        _topUp(liquidator, usdc, 100_000e6);

        if (unguarded == deployer) {
            coll = pool.collateralOf(deployer, address(weth));
            debt = pool.debtOf(deployer, address(usdc));
            if (coll < COLL) {
                weth.mint(deployer, COLL - coll);
                weth.approve(address(pool), COLL - coll);
                pool.deposit(address(weth), COLL - coll, deployer, 0);
            }
            if (debt > DEBT) {
                usdc.mint(deployer, debt - DEBT);
                usdc.approve(address(pool), debt - DEBT);
                pool.repay(address(usdc), debt - DEBT, 2, deployer);
            }
            if (coll > COLL) pool.withdraw(address(weth), coll - COLL, deployer);
            if (debt < DEBT) pool.borrow(address(usdc), DEBT - debt, 2, 0, deployer);
        }
        vm.stopBroadcast();

        _log("wallet   ", w);
        _log("unguarded", unguarded);
        console.log("wallet idle mUSDC / mWETH:", usdc.balanceOf(w), weth.balanceOf(w));
        console.log("risk profile trigger / target (1e18):", wallet.triggerHf(), wallet.targetHf());
    }

    /// @dev Mint up to `target`, or send anything above it back to the owner.
    function _setWalletBalance(MockToken token, uint256 target) private {
        uint256 bal = token.balanceOf(address(wallet));
        if (bal < target) token.mint(address(wallet), target - bal);
        else if (bal > target) wallet.withdraw(address(token), bal - target, deployer);
    }

    function _topUp(address to, MockToken token, uint256 target) private {
        uint256 bal = token.balanceOf(to);
        if (bal < target) token.mint(to, target - bal);
    }

    function _log(string memory name, address user) private view {
        console.log(
            string.concat(name, " coll mWETH / debt mUSDC / HF:"),
            pool.collateralOf(user, address(weth)),
            pool.debtOf(user, address(usdc)),
            pool.healthFactor(user)
        );
    }
}
