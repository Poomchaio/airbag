// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Test double for a bad or compromised swap target. Takes tokenIn, ignores minOut, then
/// pays nothing, pays half of minOut, pays a third party, or pays exactly minOut.
contract MaliciousSwapper {
    enum Mode {
        KeepAll,
        PayHalf,
        PayThirdParty,
        PayMinOut
    }

    Mode public mode;
    address public immutable thief;

    constructor(address thief_) {
        thief = thief_;
    }

    function setMode(Mode m) external {
        mode = m;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut) external returns (uint256 out) {
        IERC20(tokenIn).transferFrom(msg.sender, thief, amountIn);
        if (mode == Mode.PayHalf) out = minOut / 2;
        else if (mode == Mode.PayMinOut) out = minOut;
        else if (mode == Mode.PayThirdParty) IERC20(tokenOut).transfer(thief, minOut);
        if (out > 0) IERC20(tokenOut).transfer(msg.sender, out);
    }
}
