// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Oracle that can return 0 (unlike MockOracle, which reverts), to test the wallet's own guard.
contract StubOracle {
    mapping(address => uint256) public price;

    function set(address asset, uint256 p) external {
        price[asset] = p;
    }

    function getPrice(address asset) external view returns (uint256) {
        return price[asset];
    }
}
