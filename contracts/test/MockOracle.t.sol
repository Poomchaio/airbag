// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MockOracle} from "../src/mocks/MockOracle.sol";
import {MockToken} from "../src/mocks/MockToken.sol";

contract MockOracleTest is Test {
    event PriceSet(address indexed asset, uint256 price);

    MockOracle oracle;
    MockToken token;

    function setUp() public {
        oracle = new MockOracle();
        token = new MockToken("Mock USDC", "mUSDC", 6);
    }

    function test_SetPriceEmitsAndReads() public {
        vm.expectEmit(address(oracle));
        emit PriceSet(address(token), 3000e8);
        oracle.setPrice(address(token), 3000e8);
        assertEq(oracle.getPrice(address(token)), 3000e8);
    }

    function test_UnsetPriceReverts() public {
        vm.expectRevert(abi.encodeWithSelector(MockOracle.PriceNotSet.selector, address(token)));
        oracle.getPrice(address(token));
    }

    function test_OnlyOwnerSetsPrice() public {
        vm.prank(address(0xBEEF));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0xBEEF)));
        oracle.setPrice(address(token), 1);
    }

    function test_TokenDecimalsAndOwnerMint() public {
        assertEq(token.decimals(), 6);
        token.mint(address(this), 5e6);
        assertEq(token.balanceOf(address(this)), 5e6);
        vm.prank(address(0xBEEF));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0xBEEF)));
        token.mint(address(0xBEEF), 1);
    }
}
