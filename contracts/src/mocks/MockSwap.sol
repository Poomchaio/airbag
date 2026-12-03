// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MockOracle} from "./MockOracle.sol";

/// @notice Swaps at MockOracle price minus a 0.3% fee, paid from pre-funded liquidity (F3 deleverage).
/// Liquidity is funded by plain token transfers / mints to this contract.
contract MockSwap {
    using SafeERC20 for IERC20;

    uint256 public constant FEE_BPS = 30;
    uint256 private constant BPS = 10_000;

    MockOracle public immutable oracle;

    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error ZeroAmount();

    event Swap(
        address indexed sender, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut
    );

    constructor(MockOracle oracle_) {
        oracle = oracle_;
    }

    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        uint256 unitIn = 10 ** IERC20Metadata(tokenIn).decimals();
        uint256 unitOut = 10 ** IERC20Metadata(tokenOut).decimals();
        uint256 gross = amountIn * oracle.getPrice(tokenIn) * unitOut / (oracle.getPrice(tokenOut) * unitIn);
        return gross * (BPS - FEE_BPS) / BPS;
    }

    /// @notice Output goes to msg.sender. Reverts if output < minOut or liquidity is short.
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut)
        external
        returns (uint256 amountOut)
    {
        if (amountIn == 0) revert ZeroAmount();
        amountOut = quote(tokenIn, tokenOut, amountIn);
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenOut).safeTransfer(msg.sender, amountOut);
        emit Swap(msg.sender, tokenIn, tokenOut, amountIn, amountOut);
    }
}
