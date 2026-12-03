// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {MockToken} from "../src/mocks/MockToken.sol";
import {MockOracle} from "../src/mocks/MockOracle.sol";
import {MockLendingPool} from "../src/mocks/MockLendingPool.sol";
import {MockSwap} from "../src/mocks/MockSwap.sol";
import {GuardrailWallet} from "../src/GuardrailWallet.sol";

/// @notice Deploys the full demo stack and writes addresses to deployments/<chainid>.json.
/// The broadcaster (owner) comes from a Foundry keystore, never from env:
///   cast wallet import airbag-owner --interactive
/// Env (non-secret): AGENT_ADDRESS, WATCHDOG_ADDRESS, LIQUIDATOR_ADDRESS.
///
/// Local:   forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
///            --account airbag-owner --sender <owner address>
/// Hedera:  same with --rpc-url $HEDERA_RPC_URL --slow
/// Hedera relay notes (UNVERIFIED, from experience with Hashio):
///  - Use --slow so txs go one by one; the relay can reject a burst of pending nonces.
///  - If gas estimation fails or txs underprice, add --legacy and/or --with-gas-price (Hedera has a
///    minimum gas price, check https://docs.hedera.com for the current value).
///  - Hedera charges at least 80% of the gas limit, so avoid large --gas-estimate-multiplier values.
///  - If simulation disagrees with the relay, --skip-simulation is a last resort.
contract Deploy is Script {
    uint256 constant WETH_PRICE = 3000e8; // USD, 8 decimals
    uint256 constant USDC_PRICE = 1e8;

    function run() external {
        address agent = vm.envAddress("AGENT_ADDRESS");
        address watchdog = vm.envAddress("WATCHDOG_ADDRESS");
        address liquidator = vm.envAddress("LIQUIDATOR_ADDRESS");

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();

        MockToken weth = new MockToken("Mock WETH", "mWETH", 18);
        MockToken usdc = new MockToken("Mock USDC", "mUSDC", 6);

        MockOracle oracle = new MockOracle();
        oracle.setPrice(address(weth), WETH_PRICE);
        oracle.setPrice(address(usdc), USDC_PRICE);

        MockLendingPool pool = new MockLendingPool(oracle);
        pool.addReserve(address(weth));
        pool.addReserve(address(usdc));
        usdc.mint(address(pool), 1_000_000e6); // borrow liquidity
        usdc.mint(liquidator, 100_000e6); // separate liquidator for the D1 side-by-side (sim.sh liquidate)

        MockSwap swapper = new MockSwap(oracle);
        usdc.mint(address(swapper), 1_000_000e6);
        weth.mint(address(swapper), 500e18);

        GuardrailWallet wallet = new GuardrailWallet(deployer, agent, watchdog);
        wallet.setPool(address(pool), true);
        wallet.setSwapper(address(swapper), true);
        wallet.setToken(address(weth), true);
        wallet.setToken(address(usdc), true);
        wallet.setPolicy(address(usdc), 500e6, 2_000e6);
        wallet.setPolicy(address(weth), 1e18, 3e18);
        wallet.setSlippageGuard(address(oracle), 100); // deleverage minOut >= oracle quote - 1%

        // Guarded position: 10 mWETH ($30k) / 15k mUSDC -> HF 1.6. Borrowed mUSDC goes back to the owner;
        // the wallet keeps an idle buffer (2k mUSDC, 2 mWETH) for the agent's rescues.
        weth.mint(address(wallet), 12e18);
        usdc.mint(address(wallet), 2_000e6);
        wallet.openPosition(address(pool), address(weth), 10e18, address(usdc), 15_000e6);
        wallet.withdraw(address(usdc), 15_000e6, deployer);

        // Unguarded twin (F6 D1 side-by-side): same position held directly by the deployer EOA.
        weth.mint(deployer, 10e18);
        weth.approve(address(pool), 10e18);
        pool.deposit(address(weth), 10e18, deployer, 0);
        pool.borrow(address(usdc), 15_000e6, 2, 0, deployer);

        vm.stopBroadcast();

        string memory k = "deployment";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", block.number);
        vm.serializeAddress(k, "owner", deployer);
        vm.serializeAddress(k, "agent", agent);
        vm.serializeAddress(k, "watchdog", watchdog);
        vm.serializeAddress(k, "unguarded", deployer);
        vm.serializeAddress(k, "liquidator", liquidator);
        vm.serializeAddress(k, "mWETH", address(weth));
        vm.serializeAddress(k, "mUSDC", address(usdc));
        vm.serializeAddress(k, "oracle", address(oracle));
        vm.serializeAddress(k, "pool", address(pool));
        vm.serializeAddress(k, "swap", address(swapper));
        string memory json = vm.serializeAddress(k, "wallet", address(wallet));
        string memory path = string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);

        console.log("wallet HF (1e18):", pool.healthFactor(address(wallet)));
        console.log("wrote", path);
    }
}
