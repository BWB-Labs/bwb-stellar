// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {OfferTokenSale} from "../src/OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../src/OfferTokenSaleFactory.sol";

/**
 * @title GenerateBeaconUpgradeBatch
 * @notice Writes into configs/ the Safe Transaction Builder batch that upgrades the OfferTokenSale
 *         beacon of a factory to 1.1.0, and the one that rolls it back to the 1.0.0 implementation
 *         behind it now. It sends nothing: run it with --fork-url, never with --broadcast. Generate
 *         the rollback before the upgrade is sent, while the beacon still points to 1.0.0.
 *
 *         forge script script/GenerateBeaconUpgradeBatch.s.sol --fork-url $RPC_URL --sig <entry> <args>
 *
 *         - "upgrade(address,address)" <factory> <implementation>
 *         - "rollback(address)" <factory>
 *
 *         Each file names, in meta.createdFromSafeAddress, the owner of the factory, who must send it.
 *         The files are read from the chain and stay local (configs/.gitignore).
 */
contract GenerateBeaconUpgradeBatch is Script {
    /// @dev The version the new implementation must report. Update it with OfferTokenSale.version().
    string private constant UPGRADE_VERSION = "1.1.0";

    /// @dev The version behind the beacon before the upgrade, and the one a rollback returns to.
    string private constant ROLLBACK_VERSION = "1.0.0";

    function upgrade(address factory, address implementation) external {
        _write("upgrade", factory, upgradeBatch(factory, implementation));
    }

    function rollback(address factory) external {
        _write("rollback", factory, rollbackBatch(factory));
    }

    /// @notice upgradeImplementation(implementation) on the factory, sent by its owner.
    function upgradeBatch(address factory, address implementation) public view returns (string memory) {
        require(implementation != address(0), "Implementation is the zero address");
        require(implementation.code.length > 0, "Implementation is not a contract");
        require(_reports(implementation, UPGRADE_VERSION), "Unexpected implementation version");
        return _batch(OfferTokenSaleFactory(factory), implementation, "Upgrade the OfferTokenSale beacon to ");
    }

    /// @notice upgradeImplementation back to the implementation behind the beacon now, which must be 1.0.0.
    function rollbackBatch(address factory) public view returns (string memory) {
        address current = OfferTokenSaleFactory(factory).beacon().implementation();
        require(_reports(current, ROLLBACK_VERSION), "Beacon is not on 1.0.0");
        return _batch(OfferTokenSaleFactory(factory), current, "Roll back the OfferTokenSale beacon to ");
    }

    /// @dev The file format of configs/safe-batch-set-controllers.json, plus meta.createdFromSafeAddress.
    ///      With data null the builder encodes the call from contractMethod and contractInputsValues.
    function _batch(OfferTokenSaleFactory factory, address implementation, string memory name)
        private
        view
        returns (string memory)
    {
        address owner = factory.owner();
        return string.concat(
            '{\n  "version": "1.0",\n  "chainId": "',
            vm.toString(block.chainid),
            '",\n  "createdAt": ',
            vm.toString(block.timestamp * 1000),
            ',\n  "meta": {\n    "name": "',
            name,
            OfferTokenSale(implementation).version(),
            '",\n    "description": "',
            _description(factory, implementation, owner),
            '",\n    "createdFromSafeAddress": "',
            vm.toString(owner),
            '"\n  },\n  "transactions": [\n',
            _transaction(address(factory), implementation),
            "\n  ]\n}\n"
        );
    }

    function _description(OfferTokenSaleFactory factory, address implementation, address owner)
        private
        view
        returns (string memory)
    {
        address current = factory.beacon().implementation();
        return string.concat(
            "Points the OfferTokenSale beacon ",
            vm.toString(address(factory.beacon())),
            " of the factory ",
            vm.toString(address(factory)),
            " from ",
            vm.toString(current),
            " (",
            OfferTokenSale(current).version(),
            ") to ",
            vm.toString(implementation),
            " (",
            OfferTokenSale(implementation).version(),
            "). Every sale the factory created runs that code from this transaction on, its storage untouched. Send from the factory owner ",
            vm.toString(owner),
            ". Read at block ",
            vm.toString(block.number),
            "."
        );
    }

    function _transaction(address factory, address implementation) private pure returns (string memory) {
        return string.concat(
            '    {\n      "to": "',
            vm.toString(factory),
            '",\n      "value": "0",\n      "data": null,\n      "contractMethod": {\n        "inputs": [{ "name": "newImplementation", "type": "address" }],\n        "name": "upgradeImplementation",\n        "payable": false\n      },\n      "contractInputsValues": { "newImplementation": "',
            vm.toString(implementation),
            '" }\n    }'
        );
    }

    function _reports(address implementation, string memory version) private pure returns (bool) {
        return keccak256(bytes(OfferTokenSale(implementation).version())) == keccak256(bytes(version));
    }

    function _write(string memory kind, address factory, string memory json) private {
        string memory path = string.concat(
            "configs/safe-batch-", kind, "-sale-beacon-", vm.toString(block.chainid), "-", vm.toString(factory), ".json"
        );
        vm.writeFile(path, json);
        console2.log("Wrote", path);
    }
}
