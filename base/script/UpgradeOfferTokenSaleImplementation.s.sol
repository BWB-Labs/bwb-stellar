// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {OfferTokenSale} from "../src/OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../src/OfferTokenSaleFactory.sol";

/**
 * @title UpgradeOfferTokenSaleImplementation
 * @notice Deploys a new OfferTokenSale implementation and prepares the beacon upgrade on the factory.
 *         Env:
 *         - TOKEN_SALE_FACTORY_ADDRESS: OfferTokenSaleFactory that owns the beacon.
 *         - EXECUTE_UPGRADE (optional, default false): when true, also calls
 *           factory.upgradeImplementation(impl). Use it where the broadcaster owns the factory
 *           (sandbox/staging). Otherwise submit the logged calldata from the factory owner (Safe).
 */
contract UpgradeOfferTokenSaleImplementation is Script {
    /// @dev The version the implementation being deployed must report. Update it with OfferTokenSale.version().
    string private constant EXPECTED_VERSION = "1.1.0";

    function run() external returns (address implementation) {
        OfferTokenSaleFactory factory = OfferTokenSaleFactory(vm.envAddress("TOKEN_SALE_FACTORY_ADDRESS"));
        bool execute = vm.envOr("EXECUTE_UPGRADE", false);

        vm.startBroadcast();
        implementation = address(new OfferTokenSale());
        vm.stopBroadcast();

        require(
            keccak256(bytes(OfferTokenSale(implementation).version())) == keccak256(bytes(EXPECTED_VERSION)),
            "Unexpected implementation version"
        );

        if (execute) {
            vm.startBroadcast();
            factory.upgradeImplementation(implementation);
            vm.stopBroadcast();

            require(factory.beacon().implementation() == implementation, "Beacon not upgraded");
        }

        console2.log("OfferTokenSale implementation deployed at:", implementation);
        console2.log("Factory:", address(factory));
        console2.log("Upgrade executed:", execute);
        console2.log("upgradeImplementation calldata (send from the factory owner):");
        console2.logBytes(abi.encodeCall(OfferTokenSaleFactory.upgradeImplementation, (implementation)));
    }
}
