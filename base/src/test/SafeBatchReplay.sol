// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

/// @notice Reads a Safe Transaction Builder batch the way the builder does. With "data" null, the
///         builder encodes each transaction from contractMethod and contractInputsValues, so the
///         calldata replayed here is built from those two and nothing else.
abstract contract SafeBatchReplay is Test {
    /// @dev The Safe that must send the batch.
    function _sender(string memory batch) internal pure returns (address) {
        return vm.parseJsonAddress(batch, ".meta.createdFromSafeAddress");
    }

    function _count(string memory batch) internal view returns (uint256 count) {
        while (vm.keyExistsJson(batch, _at(count))) {
            ++count;
        }
    }

    function _transaction(string memory batch, uint256 index) internal view returns (address to, bytes memory data) {
        string memory at = _at(index);
        to = vm.parseJsonAddress(batch, string.concat(at, ".to"));
        assertEq(vm.parseJsonString(batch, string.concat(at, ".value")), "0", "value");
        // A non-null "data" would be sent as is, in place of the method and values checked here.
        assertEq(vm.parseJson(batch, string.concat(at, ".data")), abi.encode(bytes32(0)), "data must be null");

        uint256 inputs;
        while (vm.keyExistsJson(batch, _input(at, inputs))) {
            ++inputs;
        }
        string memory types;
        bytes memory head;
        bytes memory tail;
        for (uint256 i = 0; i < inputs; ++i) {
            string memory inputType = vm.parseJsonString(batch, string.concat(_input(at, i), ".type"));
            types = string.concat(types, i == 0 ? "" : ",", inputType);
            if (vm.indexOf(inputType, "[]") == type(uint256).max) {
                head = bytes.concat(head, _word(inputType, _value(batch, at, i)));
            } else {
                head = bytes.concat(head, bytes32(inputs * 32 + tail.length));
                tail = bytes.concat(tail, _array(vm.replace(inputType, "[]", ""), _value(batch, at, i)));
            }
        }
        string memory method = vm.parseJsonString(batch, string.concat(at, ".contractMethod.name"));
        data = bytes.concat(bytes4(keccak256(bytes(string.concat(method, "(", types, ")")))), head, tail);
    }

    /// @dev Sends every transaction of the batch from its Safe, in order.
    function _replay(string memory batch) internal {
        address sender = _sender(batch);
        uint256 count = _count(batch);
        assertGt(count, 0, "empty batch");
        for (uint256 i = 0; i < count; ++i) {
            (address to, bytes memory data) = _transaction(batch, i);
            vm.prank(sender);
            (bool ok, bytes memory answer) = to.call(data);
            assertTrue(ok, string.concat("transaction ", vm.toString(i), " reverted: ", vm.toString(answer)));
        }
    }

    function _at(uint256 index) private pure returns (string memory) {
        return string.concat(".transactions[", vm.toString(index), "]");
    }

    function _input(string memory at, uint256 index) private pure returns (string memory) {
        return string.concat(at, ".contractMethod.inputs[", vm.toString(index), "]");
    }

    function _value(string memory batch, string memory at, uint256 index) private pure returns (string memory) {
        string memory name = vm.parseJsonString(batch, string.concat(_input(at, index), ".name"));
        return vm.parseJsonString(batch, string.concat(at, ".contractInputsValues.", name));
    }

    function _array(string memory itemType, string memory value) private pure returns (bytes memory encoded) {
        string memory items = vm.replace(vm.replace(value, "[", ""), "]", "");
        if (bytes(items).length == 0) {
            return abi.encode(uint256(0));
        }
        string[] memory parts = vm.split(items, ",");
        encoded = abi.encode(parts.length);
        for (uint256 i = 0; i < parts.length; ++i) {
            encoded = bytes.concat(encoded, _word(itemType, parts[i]));
        }
    }

    function _word(string memory valueType, string memory value) private pure returns (bytes32) {
        bytes32 kind = keccak256(bytes(valueType));
        if (kind == keccak256("address")) {
            return bytes32(uint256(uint160(vm.parseAddress(value))));
        }
        if (kind == keccak256("uint256")) {
            return bytes32(vm.parseUint(value));
        }
        if (kind == keccak256("bool")) {
            return bytes32(uint256(vm.parseBool(value) ? 1 : 0));
        }
        revert(string.concat("Unsupported type ", valueType));
    }
}
