// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC1967Proxy} from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {GenerateBeaconUpgradeBatch} from "../../script/GenerateBeaconUpgradeBatch.s.sol";
import {OfferTokenSale} from "../OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../OfferTokenSaleFactory.sol";
import {OfferERC20} from "../OfferERC20.sol";
import {OfferSaleAllowlist} from "../OfferSaleAllowlist.sol";
import {BRLA} from "./mocks/BRLA.sol";
import {OfferTokenSaleV1} from "./mocks/OfferTokenSaleV1.sol";
import {SafeBatchReplay} from "./SafeBatchReplay.sol";

/// @notice The beacon batches GenerateBeaconUpgradeBatch writes, on a local factory owned by a Safe
///         with one sale on the previous version.
contract GenerateBeaconUpgradeBatchTest is SafeBatchReplay {
    GenerateBeaconUpgradeBatch private generator;
    OfferTokenSaleFactory private factory;
    address private implementationV1;
    address private sale;

    address private safe = makeAddr("safe");

    function setUp() public {
        generator = new GenerateBeaconUpgradeBatch();
        implementationV1 = address(new OfferTokenSaleV1());
        factory = new OfferTokenSaleFactory(safe, implementationV1);

        OfferERC20 offerToken = OfferERC20(
            address(
                new ERC1967Proxy(
                    address(new OfferERC20()),
                    abi.encodeCall(
                        OfferERC20.initialize,
                        ("Tower One", "TOWER", address(this), 120, "ipfs://tower.json", address(this), new address[](0))
                    )
                )
            )
        );
        address allowlist = address(
            new ERC1967Proxy(address(new OfferSaleAllowlist()), abi.encodeCall(OfferSaleAllowlist.initialize, (safe)))
        );
        address brla = address(new BRLA(0));
        vm.prank(safe);
        sale = factory.createOfferTokenSale(
            address(offerToken),
            brla,
            1 ether,
            allowlist,
            makeAddr("sale-owner"),
            OfferTokenSale.SaleConfig({hardCap: 120 ether, coolingOffPeriod: 5 days, minSuccessPercent: 75})
        );
    }

    function testUpgradeBatchRefusesTheZeroAddress() public {
        vm.expectRevert(bytes("Implementation is the zero address"));
        generator.upgradeBatch(address(factory), address(0));
    }

    function testUpgradeBatchRefusesAnAddressWithoutCode() public {
        vm.expectRevert(bytes("Implementation is not a contract"));
        generator.upgradeBatch(address(factory), makeAddr("not-deployed"));
    }

    function testUpgradeBatchRefusesAnotherVersion() public {
        vm.expectRevert(bytes("Unexpected implementation version"));
        generator.upgradeBatch(address(factory), implementationV1);
    }

    function testUpgradeBatchUpgradesTheBeaconFromTheFactoryOwner() public {
        address implementation = address(new OfferTokenSale());
        string memory batch = generator.upgradeBatch(address(factory), implementation);

        assertEq(vm.parseJsonString(batch, ".chainId"), vm.toString(block.chainid));
        assertEq(_sender(batch), safe);
        assertEq(_count(batch), 1);
        (address to, bytes memory data) = _transaction(batch, 0);
        assertEq(to, address(factory));
        assertEq(data, abi.encodeCall(OfferTokenSaleFactory.upgradeImplementation, (implementation)));

        vm.prank(makeAddr("stranger"));
        (bool ok,) = to.call(data);
        assertFalse(ok, "only the owner of the factory can send it");

        _replay(batch);
        assertEq(factory.beacon().implementation(), implementation);
        assertEq(OfferTokenSale(sale).version(), "1.1.0");
    }

    function testRollbackBatchReturnsTheBeaconToTheImplementationBehindItBeforeTheUpgrade() public {
        string memory rollback = generator.rollbackBatch(address(factory));
        assertEq(_sender(rollback), safe);
        assertEq(_count(rollback), 1);
        (address to, bytes memory data) = _transaction(rollback, 0);
        assertEq(to, address(factory));
        assertEq(data, abi.encodeCall(OfferTokenSaleFactory.upgradeImplementation, (implementationV1)));

        _replay(generator.upgradeBatch(address(factory), address(new OfferTokenSale())));
        assertEq(OfferTokenSale(sale).version(), "1.1.0");

        _replay(rollback);
        assertEq(factory.beacon().implementation(), implementationV1);
        assertEq(OfferTokenSaleV1(sale).version(), "1.0.0");
    }

    function testRollbackBatchRefusesABeaconThatIsNoLongerOnTheRollbackVersion() public {
        _replay(generator.upgradeBatch(address(factory), address(new OfferTokenSale())));

        vm.expectRevert(bytes("Beacon is not on 1.0.0"));
        generator.rollbackBatch(address(factory));
    }
}
