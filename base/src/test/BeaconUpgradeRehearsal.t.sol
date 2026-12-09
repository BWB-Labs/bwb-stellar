// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

import {GenerateBeaconUpgradeBatch} from "../../script/GenerateBeaconUpgradeBatch.s.sol";
import {OfferTokenSale} from "../OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../OfferTokenSaleFactory.sol";
import {OfferTokenSaleV1} from "./mocks/OfferTokenSaleV1.sol";
import {SafeBatchReplay} from "./SafeBatchReplay.sol";

/// @notice Replays, on a fork, the beacon batches GenerateBeaconUpgradeBatch writes for a factory, as
///         the factory owner, over every sale the factory created. Nothing is sent to the chain.
abstract contract BeaconUpgradeRehearsal is SafeBatchReplay {
    GenerateBeaconUpgradeBatch private generator;

    /// @dev Skips the suite unless the RPC variable is set. The block variable overrides the pinned
    ///      block: set it to the latest block to cover every sale right before the window.
    function _fork(string memory rpcVariable, string memory blockVariable, uint256 pinnedBlock) internal {
        string memory rpcUrl = vm.envOr(rpcVariable, string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
        }
        vm.createSelectFork(rpcUrl, vm.envOr(blockVariable, pinnedBlock));
        generator = new GenerateBeaconUpgradeBatch();
    }

    /// @dev The upgrade batch, sent by the owner: every sale reports 1.1.0 and reads under the 1.1.0
    ///      names what it read under the 1.0.0 ones.
    function _assertUpgradeKeepsEverySale(OfferTokenSaleFactory factory, address owner) internal {
        address[] memory sales = _sales(factory);
        bytes[] memory before = new bytes[](sales.length);
        for (uint256 i = 0; i < sales.length; ++i) {
            before[i] = _stateUnder100(sales[i]);
        }

        address implementation = address(new OfferTokenSale());
        string memory batch = generator.upgradeBatch(address(factory), implementation);
        assertEq(_sender(batch), owner, "sent by the factory owner");
        _replay(batch);

        assertEq(factory.beacon().implementation(), implementation, "beacon upgraded");
        for (uint256 i = 0; i < sales.length; ++i) {
            assertEq(OfferTokenSale(sales[i]).version(), "1.1.0");
            assertEq(_stateUnder110(sales[i]), before[i], string.concat("state of ", vm.toString(sales[i])));
        }
    }

    /// @dev The rollback batch, generated before the upgrade and sent after it by the owner: the beacon
    ///      is back on the recorded implementation and every sale reads under the 1.0.0 names again.
    function _assertRollbackRestoresEverySale(OfferTokenSaleFactory factory, address owner, address recorded) internal {
        address[] memory sales = _sales(factory);
        bytes[] memory before = new bytes[](sales.length);
        for (uint256 i = 0; i < sales.length; ++i) {
            before[i] = _stateUnder100(sales[i]);
        }

        string memory rollback = generator.rollbackBatch(address(factory));
        assertEq(_sender(rollback), owner, "sent by the factory owner");
        (, bytes memory data) = _transaction(rollback, 0);
        assertEq(data, abi.encodeCall(OfferTokenSaleFactory.upgradeImplementation, (recorded)), "rollback target");

        _replay(generator.upgradeBatch(address(factory), address(new OfferTokenSale())));
        _replay(rollback);

        assertEq(factory.beacon().implementation(), recorded, "beacon rolled back");
        for (uint256 i = 0; i < sales.length; ++i) {
            assertEq(OfferTokenSaleV1(sales[i]).version(), "1.0.0");
            assertEq(_stateUnder100(sales[i]), before[i], string.concat("state of ", vm.toString(sales[i])));
        }
    }

    /// @dev Every sale the factory created: nonce 1 created the beacon, each later nonce one sale.
    function _sales(OfferTokenSaleFactory factory) private returns (address[] memory sales) {
        assertEq(vm.computeCreateAddress(address(factory), 1), address(factory.beacon()), "nonce 1 is the beacon");
        uint64 nonce = vm.getNonce(address(factory));
        sales = new address[](nonce - 2);
        for (uint256 n = 2; n < nonce; ++n) {
            sales[n - 2] = vm.computeCreateAddress(address(factory), n);
        }
        assertGt(sales.length, 0, "the factory created sales");
        emit log_named_uint("sales", sales.length);
    }

    function _stateUnder100(address saleAddress) private view returns (bytes memory) {
        OfferTokenSaleV1 sale = OfferTokenSaleV1(saleAddress);
        return bytes.concat(
            abi.encode(
                sale.owner(),
                sale.offerToken(),
                sale.brlaToken(),
                sale.brlaPerToken(),
                sale.allowlist(),
                sale.totalTokensForSale(),
                sale.soldTokens(),
                sale.isFinalized()
            ),
            abi.encode(
                sale.refundsEnabled(),
                sale.inventorySeeded(),
                sale.inventoryProvider(),
                sale.saleState(),
                sale.hardCap(),
                sale.coolingOffPeriod(),
                sale.minSuccessPercent(),
                sale.totalBrlaRaised()
            ),
            _balances(saleAddress, sale.offerToken(), sale.brlaToken())
        );
    }

    function _stateUnder110(address saleAddress) private view returns (bytes memory) {
        OfferTokenSale sale = OfferTokenSale(saleAddress);
        return bytes.concat(
            abi.encode(
                sale.owner(),
                sale.offerToken(),
                sale.paymentToken(),
                sale.pricePerToken(),
                sale.allowlist(),
                sale.totalTokensForSale(),
                sale.soldTokens(),
                sale.isFinalized()
            ),
            abi.encode(
                sale.refundsEnabled(),
                sale.inventorySeeded(),
                sale.inventoryProvider(),
                sale.saleState(),
                sale.hardCap(),
                sale.coolingOffPeriod(),
                sale.minSuccessPercent(),
                sale.totalRaised()
            ),
            _balances(saleAddress, sale.offerToken(), sale.paymentToken())
        );
    }

    function _balances(address sale, IERC20 offerToken, IERC20 paymentToken) private view returns (bytes memory) {
        return abi.encode(offerToken.balanceOf(sale), paymentToken.balanceOf(sale));
    }
}

/// @notice The production factory, owned by the platform Safe, and the staging one, owned by the
///         deployer. Skipped unless BASE_MAINNET_RPC_URL is set; MAINNET_FORK_BLOCK overrides the block.
contract BeaconUpgradeMainnetRehearsalTest is BeaconUpgradeRehearsal {
    uint256 private constant FORK_BLOCK = 68_168_900;

    OfferTokenSaleFactory private constant FACTORY = OfferTokenSaleFactory(0x8308dD18bA9927567728E3d2Ce0955D6A3D68dd5);
    address private constant PLATFORM_SAFE = 0x84EE2F3F5301074643E9020eCecC02d1389D3881;
    /// @dev The 1.0.0 implementation behind its beacon: the rollback target.
    address private constant ROLLBACK_IMPLEMENTATION = 0xFAC0Fca577fe6175997C19d0Da01e09602cdDF84;

    OfferTokenSaleFactory private constant STAGING_FACTORY =
        OfferTokenSaleFactory(0x8a9e06C283C13a72Dd3de4389940B51E43741a1F);
    address private constant DEPLOYER = 0xe3066D77C49efa83af1CEfDCcc9882f10B70B700;
    address private constant STAGING_ROLLBACK_IMPLEMENTATION = 0xBf5B545497B9B3b492a31941f1a59954bb93f8c3;

    function setUp() public {
        _fork("BASE_MAINNET_RPC_URL", "MAINNET_FORK_BLOCK", FORK_BLOCK);
    }

    function testUpgradeKeepsEverySale() public {
        _assertUpgradeKeepsEverySale(FACTORY, PLATFORM_SAFE);
    }

    function testRollbackRestoresEverySale() public {
        _assertRollbackRestoresEverySale(FACTORY, PLATFORM_SAFE, ROLLBACK_IMPLEMENTATION);
    }

    function testStagingUpgradeKeepsEverySale() public {
        _assertUpgradeKeepsEverySale(STAGING_FACTORY, DEPLOYER);
    }

    function testStagingRollbackRestoresEverySale() public {
        _assertRollbackRestoresEverySale(STAGING_FACTORY, DEPLOYER, STAGING_ROLLBACK_IMPLEMENTATION);
    }
}

/// @notice The two Base Sepolia factories, each with its own beacon, both owned by the deployer.
///         Skipped unless BASE_SEPOLIA_RPC_URL is set; SEPOLIA_FORK_BLOCK overrides the block.
contract BeaconUpgradeSepoliaRehearsalTest is BeaconUpgradeRehearsal {
    uint256 private constant FORK_BLOCK = 69_511_400;

    address private constant DEPLOYER = 0xe3066D77C49efa83af1CEfDCcc9882f10B70B700;

    OfferTokenSaleFactory private constant FACTORY = OfferTokenSaleFactory(0x883dc50FcF4D554B3716056fCca407879b22E2C6);
    address private constant ROLLBACK_IMPLEMENTATION = 0x17bcC9c142a945F418FA58F7b08A70F40e15545E;

    OfferTokenSaleFactory private constant PREVIOUS_FACTORY =
        OfferTokenSaleFactory(0xC024cEdA6CA9F4dC40FF502381c8004E9D05770F);
    address private constant PREVIOUS_ROLLBACK_IMPLEMENTATION = 0x0D4878113E3D89b17A9A7C54F02E2ae943CC6061;

    function setUp() public {
        _fork("BASE_SEPOLIA_RPC_URL", "SEPOLIA_FORK_BLOCK", FORK_BLOCK);
    }

    function testUpgradeKeepsEverySale() public {
        _assertUpgradeKeepsEverySale(FACTORY, DEPLOYER);
    }

    function testRollbackRestoresEverySale() public {
        _assertRollbackRestoresEverySale(FACTORY, DEPLOYER, ROLLBACK_IMPLEMENTATION);
    }

    function testPreviousFactoryUpgradeKeepsEverySale() public {
        _assertUpgradeKeepsEverySale(PREVIOUS_FACTORY, DEPLOYER);
    }

    function testPreviousFactoryRollbackRestoresEverySale() public {
        _assertRollbackRestoresEverySale(PREVIOUS_FACTORY, DEPLOYER, PREVIOUS_ROLLBACK_IMPLEMENTATION);
    }
}
