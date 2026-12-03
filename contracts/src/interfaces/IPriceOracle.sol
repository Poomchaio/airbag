// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice USD price with 8 decimals (Chainlink style). MockOracle implements this.
interface IPriceOracle {
    function getPrice(address asset) external view returns (uint256);
}
