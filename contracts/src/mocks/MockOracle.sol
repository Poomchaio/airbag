// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Owner-set USD prices with 8 decimals (Chainlink style). Driven by the crash simulator (F6).
contract MockOracle is Ownable {
    error PriceNotSet(address asset);

    event PriceSet(address indexed asset, uint256 price);

    mapping(address => uint256) private _prices;

    constructor() Ownable(msg.sender) {}

    function setPrice(address asset, uint256 price) external onlyOwner {
        _prices[asset] = price;
        emit PriceSet(asset, price);
    }

    /// @return price USD price, 8 decimals. Reverts if unset so a missing feed never reads as $0.
    function getPrice(address asset) external view returns (uint256 price) {
        price = _prices[asset];
        if (price == 0) revert PriceNotSet(asset);
    }
}
