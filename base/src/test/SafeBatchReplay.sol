// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

/// @notice Reads a Safe Transaction Builder batch the way the builder does. With "data" null, the
///         builder encodes each transaction from contractMethod and contractInputsValues, so the
///         calldata replayed here is built from those two and nothing else. Address inputs only.
abstract contract SafeBatchReplay is Test {
    /// @dev Who must send the batch.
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

        string memory types;
        bytes memory arguments;
        for (uint256 i = 0; vm.keyExistsJson(batch, _input(at, i)); ++i) {
            string memory input = _input(at, i);
            string memory inputType = vm.parseJsonString(batch, string.concat(input, ".type"));
            assertEq(inputType, "address", "only address inputs are read");
            string memory name = vm.parseJsonString(batch, string.concat(input, ".name"));
            address value =
                vm.parseAddress(vm.parseJsonString(batch, string.concat(at, ".contractInputsValues.", name)));
            types = string.concat(types, i == 0 ? "" : ",", inputType);
            arguments = bytes.concat(arguments, abi.encode(value));
        }
        string memory method = vm.parseJsonString(batch, string.concat(at, ".contractMethod.name"));
        data = bytes.concat(bytes4(keccak256(bytes(string.concat(method, "(", types, ")")))), arguments);
    }

    /// @dev Sends every transaction of the batch from its sender, in order.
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
}
