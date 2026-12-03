// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Swap target for deleverage. Output must go to msg.sender.
interface ISwapper {
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut) external returns (uint256);
}
