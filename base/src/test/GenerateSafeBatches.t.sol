// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC1967Proxy} from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {GenerateSafeBatches} from "../../script/GenerateSafeBatches.s.sol";
import {OfferTokenSale} from "../OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../OfferTokenSaleFactory.sol";
import {OfferERC20} from "../OfferERC20.sol";
import {OfferSaleAllowlist} from "../OfferSaleAllowlist.sol";
import {BRLA} from "./mocks/BRLA.sol";
import {MockStable6} from "./mocks/MockStable6.sol";
import {OfferTokenSaleV1} from "./mocks/OfferTokenSaleV1.sol";
import {SafeBatchReplay} from "./SafeBatchReplay.sol";

/// @notice The Safe batches GenerateSafeBatches writes, on a local chain shaped like production: a
///         factory and an allowlist owned by a Safe that is not a controller, and a sale on the
///         previous version, priced in an 18-decimal token and owned by somebody else.
contract GenerateSafeBatchesTest is SafeBatchReplay {
    GenerateSafeBatches private generator;
    OfferTokenSaleFactory private factory;
    OfferSaleAllowlist private allowlist;
    BRLA private brla;
    MockStable6 private stable;
    address private implementationV1;
    address private sale;

    address private safe = makeAddr("safe");
    address private saleOwner = makeAddr("sale-owner");
    address private inventoryProvider = makeAddr("inventory-provider");
    address private buyer = makeAddr("buyer");

    uint256 private constant PRICE = 1 ether;
    uint256 private constant SUPPLY = 120;
    uint256 private constant HARD_CAP = 120 ether;
    uint256 private constant TO_6_DECIMALS = 1e12;

    function setUp() public {
        generator = new GenerateSafeBatches();
        brla = new BRLA(0);
        stable = new MockStable6();

        allowlist = OfferSaleAllowlist(
            address(
                new ERC1967Proxy(
                    address(new OfferSaleAllowlist()), abi.encodeCall(OfferSaleAllowlist.initialize, (safe))
                )
            )
        );
        vm.prank(safe);
        allowlist.setController(address(this), true);

        implementationV1 = address(new OfferTokenSaleV1());
        factory = new OfferTokenSaleFactory(safe, implementationV1);
        vm.prank(safe);
        factory.setController(address(this), true);

        sale = _createSale(PRICE, HARD_CAP);
    }

    // ------------------------------------------------------------------ upgrade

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

        assertEq(_sender(batch), safe);
        assertEq(_count(batch), 1);
        (address to, bytes memory data) = _transaction(batch, 0);
        assertEq(to, address(factory));
        assertEq(data, abi.encodeCall(OfferTokenSaleFactory.upgradeImplementation, (implementation)));

        _replay(batch);
        assertEq(factory.beacon().implementation(), implementation);
        assertEq(OfferTokenSale(sale).version(), "1.1.0");
    }

    function testUpgradePlaceholderCannotBeExecuted() public {
        string memory batch = generator.upgradePlaceholderBatch(address(factory));

        assertEq(vm.indexOf(vm.parseJsonString(batch, ".meta.name"), "PLACEHOLDER"), 0);
        (address to, bytes memory data) = _transaction(batch, 0);
        assertEq(data, abi.encodeCall(OfferTokenSaleFactory.upgradeImplementation, (address(0))));
        vm.prank(safe);
        (bool ok,) = to.call(data);
        assertFalse(ok, "the beacon refuses the zero address");
        assertEq(factory.beacon().implementation(), implementationV1);
    }

    // ------------------------------------------------------------ payment terms

    function testPaymentTermsBatchRestatesPriceAndHardCapInTheNewToken() public {
        string memory batch = generator.paymentTermsBatch(sale, address(stable));

        assertEq(_sender(batch), saleOwner);
        assertEq(_count(batch), 1);
        (address to, bytes memory data) = _transaction(batch, 0);
        assertEq(to, sale);
        assertEq(
            data,
            abi.encodeCall(
                OfferTokenSale.updatePaymentTerms, (address(stable), PRICE / TO_6_DECIMALS, HARD_CAP / TO_6_DECIMALS)
            )
        );

        _upgrade();
        assertEq(generator.paymentTermsBatch(sale, address(stable)), batch, "same batch from the 1.1.0 names");

        vm.prank(safe);
        (bool ok,) = to.call(data);
        assertFalse(ok, "only the owner of the sale can send it");

        _replay(batch);
        assertEq(address(OfferTokenSale(sale).paymentToken()), address(stable));
        assertEq(OfferTokenSale(sale).pricePerToken(), 1e6);
        assertEq(OfferTokenSale(sale).hardCap(), 120e6);
    }

    function testPaymentTermsBatchRefusesAPriceThatIsNotExact() public {
        address inexact = _createSale(PRICE + 1, HARD_CAP);
        vm.expectRevert(bytes("Price is not exact in the new token"));
        generator.paymentTermsBatch(inexact, address(stable));
    }

    function testPaymentTermsBatchRefusesAHardCapThatIsNotExact() public {
        address inexact = _createSale(PRICE, HARD_CAP + 1);
        vm.expectRevert(bytes("Hard cap is not exact in the new token"));
        generator.paymentTermsBatch(inexact, address(stable));
    }

    function testPaymentTermsBatchRefusesASaleWithAPurchase() public {
        _seed();
        _allow(buyer, 10 ether, true);
        _buy(buyer, 1);

        vm.expectRevert(bytes("Fundraising started"));
        generator.paymentTermsBatch(sale, address(stable));

        _upgrade();
        vm.expectRevert(bytes("Fundraising started"));
        generator.paymentTermsBatch(sale, address(stable));
    }

    function testPaymentTermsBatchRefusesAClosedSale() public {
        _seed();
        vm.prank(saleOwner);
        OfferTokenSaleV1(sale).enableRefunds();

        vm.expectRevert(bytes("Sale not open"));
        generator.paymentTermsBatch(sale, address(stable));
    }

    function testPaymentTermsBatchRefusesAnOfferSymbolThatWouldBreakTheFile() public {
        address quoted = _createSale(PRICE, HARD_CAP, 'TOWER", "x": "');
        vm.expectRevert(bytes("Unsafe character in a name read from the chain"));
        generator.paymentTermsBatch(quoted, address(stable));
    }

    function testPaymentTermsBatchRefusesTheTokenTheSaleAlreadyUses() public {
        vm.expectRevert(bytes("Sale already on the payment token"));
        generator.paymentTermsBatch(sale, address(brla));
    }

    // ----------------------------------------------------------- allowlist caps

    function testAllowlistCapsBatchRewritesCapsFromTheOwnerThatIsNotAController() public {
        address disabled = makeAddr("disabled");
        address zero = makeAddr("zero-cap");
        address converted = makeAddr("already-6-decimals");
        _allow(buyer, 1_000 ether, true);
        _allow(disabled, 20_000 ether, false);
        _allow(zero, 0, true);
        _allow(converted, 1_000e6, true);
        allowlist.consumeAllocation(buyer, 5 ether);

        address[] memory buyers = new address[](4);
        (buyers[0], buyers[1], buyers[2], buyers[3]) = (buyer, disabled, zero, converted);
        string memory batch = generator.allowlistCapsBatch(address(allowlist), buyers);

        assertEq(_sender(batch), safe);
        assertNotEq(
            vm.indexOf(vm.parseJsonString(batch, ".meta.description"), "Rewrites 2 caps"),
            type(uint256).max,
            "caps rewritten"
        );
        assertNotEq(
            vm.indexOf(
                vm.parseJsonString(batch, ".meta.description"),
                "Entries keeping a consumed amount counted in 18 decimals: 1."
            ),
            type(uint256).max,
            "entries with consumed reported"
        );
        assertEq(_count(batch), 3);
        (address to, bytes memory data) = _transaction(batch, 0);
        assertEq(to, address(allowlist));
        assertEq(data, abi.encodeCall(OfferSaleAllowlist.setController, (safe, true)));

        address[] memory rewritten = new address[](2);
        (rewritten[0], rewritten[1]) = (buyer, disabled);
        uint256[] memory caps = new uint256[](2);
        (caps[0], caps[1]) = (1_000e6, 20_000e6);
        bool[] memory enabled = new bool[](2);
        (enabled[0], enabled[1]) = (true, false);
        (to, data) = _transaction(batch, 1);
        assertEq(to, address(allowlist));
        assertEq(data, abi.encodeCall(OfferSaleAllowlist.setAllocations, (rewritten, caps, enabled)));

        (, data) = _transaction(batch, 2);
        assertEq(data, abi.encodeCall(OfferSaleAllowlist.setController, (safe, false)));

        _replay(batch);
        _assertAllocation(buyer, 1_000e6, 5 ether, true);
        _assertAllocation(disabled, 20_000e6, 0, false);
        _assertAllocation(zero, 0, 0, true);
        _assertAllocation(converted, 1_000e6, 0, true);
        assertFalse(allowlist.controllers(safe), "the Safe leaves as it came");
    }

    function testAllowlistCapsBatchSkipsTheControllerGrantWhenTheOwnerIsOne() public {
        vm.prank(safe);
        allowlist.setController(safe, true);
        _allow(buyer, 1_000 ether, true);

        string memory batch = generator.allowlistCapsBatch(address(allowlist), _one(buyer));

        assertEq(_count(batch), 1);
        _replay(batch);
        _assertAllocation(buyer, 1_000e6, 0, true);
        assertTrue(allowlist.controllers(safe));
    }

    function testAllowlistCapsBatchSplitsCallsAtOneHundredEntries() public {
        address[] memory buyers = new address[](101);
        for (uint256 i = 0; i < buyers.length; ++i) {
            buyers[i] = vm.addr(i + 1);
            _allow(buyers[i], 1_000 ether, true);
        }

        string memory batch = generator.allowlistCapsBatch(address(allowlist), buyers);

        assertEq(_count(batch), 4);
        (address to, bytes memory data) = _transaction(batch, 1);
        vm.prank(safe);
        allowlist.setController(safe, true);
        vm.prank(safe);
        uint256 gasBefore = gasleft();
        (bool ok,) = to.call(data);
        uint256 gasUsed = gasBefore - gasleft();
        assertTrue(ok);
        assertLt(gasUsed, 1_500_000, "one hundred caps in one call");
        _assertAllocation(buyers[99], 1_000e6, 0, true);
        _assertAllocation(buyers[100], 1_000 ether, 0, true);
    }

    function testAllowlistCapsBatchRefusesACapThatIsNotExact() public {
        _allow(buyer, 1_000 ether + 1, true);
        vm.expectRevert(bytes(string.concat("Cap is not exact in 6 decimals: ", vm.toString(buyer))));
        generator.allowlistCapsBatch(address(allowlist), _one(buyer));
    }

    function testAllowlistCapsBatchRefusesACapTheAppWouldConvertDifferently() public {
        _allow(buyer, 1_000 ether + TO_6_DECIMALS, true);
        vm.expectRevert(
            bytes(
                string.concat("Cap is not whole centavos, the app would convert it differently: ", vm.toString(buyer))
            )
        );
        generator.allowlistCapsBatch(address(allowlist), _one(buyer));
    }

    function testAllowlistCapsBatchRefusesWhenNothingIsLeftToRewrite() public {
        _allow(buyer, 1_000e6, true);
        vm.expectRevert(bytes("No cap to rewrite"));
        generator.allowlistCapsBatch(address(allowlist), _one(buyer));
    }

    // ------------------------------------------------------------------ helpers

    function _createSale(uint256 price, uint256 hardCap) private returns (address) {
        return _createSale(price, hardCap, "TOWER");
    }

    function _createSale(uint256 price, uint256 hardCap, string memory symbol) private returns (address created) {
        OfferERC20 offerToken = OfferERC20(
            address(
                new ERC1967Proxy(
                    address(new OfferERC20()),
                    abi.encodeCall(
                        OfferERC20.initialize,
                        (
                            "Tower One",
                            symbol,
                            inventoryProvider,
                            SUPPLY,
                            "ipfs://tower.json",
                            address(this),
                            new address[](0)
                        )
                    )
                )
            )
        );
        created = factory.createOfferTokenSale(
            address(offerToken),
            address(brla),
            price,
            address(allowlist),
            saleOwner,
            OfferTokenSale.SaleConfig({hardCap: hardCap, coolingOffPeriod: 5 days, minSuccessPercent: 75})
        );
        vm.prank(safe);
        allowlist.setController(created, true);
        vm.prank(inventoryProvider);
        offerToken.setTransferWhitelist(created, true);
    }

    function _seed() private {
        OfferTokenSaleV1 v1 = OfferTokenSaleV1(sale);
        vm.prank(saleOwner);
        v1.updateInventoryProvider(inventoryProvider);
        OfferERC20 offerToken = OfferERC20(address(v1.offerToken()));
        vm.prank(inventoryProvider);
        offerToken.approve(sale, SUPPLY);
        vm.prank(saleOwner);
        v1.seedInventory();
    }

    function _buy(address account, uint256 tokens) private {
        brla.mint(account, tokens * PRICE);
        vm.startPrank(account);
        brla.approve(sale, tokens * PRICE);
        OfferTokenSaleV1(sale).buyWithBrla(tokens * PRICE);
        vm.stopPrank();
    }

    function _upgrade() private {
        address implementation = address(new OfferTokenSale());
        vm.prank(safe);
        factory.upgradeImplementation(implementation);
    }

    function _allow(address account, uint256 cap, bool enabled) private {
        uint256[] memory caps = new uint256[](1);
        caps[0] = cap;
        bool[] memory flags = new bool[](1);
        flags[0] = enabled;
        allowlist.setAllocations(_one(account), caps, flags);
    }

    function _one(address account) private pure returns (address[] memory accounts) {
        accounts = new address[](1);
        accounts[0] = account;
    }

    function _assertAllocation(address account, uint256 cap, uint256 consumed, bool enabled) private view {
        (uint256 actualCap, uint256 actualConsumed, bool actualEnabled) =
            generator.readAllocation(address(allowlist), account);
        assertEq(actualCap, cap, "cap");
        assertEq(actualConsumed, consumed, "consumed");
        assertEq(actualEnabled, enabled, "enabled");
    }
}
