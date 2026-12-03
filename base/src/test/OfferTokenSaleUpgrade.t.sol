// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC1967Proxy} from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {OfferTokenSale} from "../OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../OfferTokenSaleFactory.sol";
import {OfferERC20} from "../OfferERC20.sol";
import {OfferSaleAllowlist} from "../OfferSaleAllowlist.sol";
import {BRLA} from "./mocks/BRLA.sol";
import {MockStable6} from "./mocks/MockStable6.sol";
import {OfferTokenSaleV1} from "./mocks/OfferTokenSaleV1.sol";

/// @notice Upgrades the beacon behind OfferTokenSaleFactory from the frozen V1 sale
///         (BRLA-named ABI) to the current OfferTokenSale and checks existing sales survive.
contract OfferTokenSaleUpgradeTest is Test {
    OfferTokenSaleFactory private factory;
    OfferTokenSale private implementationV2;
    OfferERC20 private offerToken;
    BRLA private brla;
    OfferSaleAllowlist private allowlist;

    address private constant SALE_OWNER = address(0xA11CE);
    address private constant INVENTORY_PROVIDER = address(0xBEEF);
    address private constant BUYER = address(0xB01);
    address private constant TRANSFER_ADMIN = address(0xAD100);

    uint256 private constant PRICE = 1 ether;
    uint256 private constant SUPPLY = 120;
    uint256 private constant HARD_CAP = 120 ether;
    uint256 private constant COOLING_OFF = 5 days;
    uint256 private constant MIN_SUCCESS = 75;

    address private saleAddr;

    function setUp() public {
        OfferERC20 ercImplementation = new OfferERC20();
        bytes memory initData = abi.encodeCall(
            OfferERC20.initialize,
            ("Tower One", "TOWER", INVENTORY_PROVIDER, SUPPLY, "ipfs://tower.json", TRANSFER_ADMIN, new address[](0))
        );
        offerToken = OfferERC20(address(new ERC1967Proxy(address(ercImplementation), initData)));
        brla = new BRLA(1_000_000 ether);

        OfferSaleAllowlist allowlistImplementation = new OfferSaleAllowlist();
        allowlist = OfferSaleAllowlist(
            address(
                new ERC1967Proxy(
                    address(allowlistImplementation), abi.encodeCall(OfferSaleAllowlist.initialize, (address(this)))
                )
            )
        );

        OfferTokenSaleV1 implementationV1 = new OfferTokenSaleV1();
        implementationV2 = new OfferTokenSale();
        factory = new OfferTokenSaleFactory(address(this), address(implementationV1));

        saleAddr = factory.createOfferTokenSale(
            address(offerToken),
            address(brla),
            PRICE,
            address(allowlist),
            SALE_OWNER,
            OfferTokenSale.SaleConfig({
                hardCap: HARD_CAP, coolingOffPeriod: COOLING_OFF, minSuccessPercent: MIN_SUCCESS
            })
        );

        allowlist.setController(saleAddr, true);
        allowlist.setController(address(this), true);
        vm.prank(INVENTORY_PROVIDER);
        offerToken.setTransferWhitelist(saleAddr, true);
    }

    // ------------------------------------------------------------------ helpers

    function _v1() private view returns (OfferTokenSaleV1) {
        return OfferTokenSaleV1(saleAddr);
    }

    function _v2() private view returns (OfferTokenSale) {
        return OfferTokenSale(saleAddr);
    }

    function _seed() private {
        vm.prank(SALE_OWNER);
        _v1().updateInventoryProvider(INVENTORY_PROVIDER);
        vm.prank(INVENTORY_PROVIDER);
        offerToken.approve(saleAddr, SUPPLY);
        vm.prank(SALE_OWNER);
        _v1().seedInventory();
    }

    function _allow(address buyer, uint256 amount) private {
        address[] memory buyers = new address[](1);
        buyers[0] = buyer;
        uint256[] memory caps = new uint256[](1);
        caps[0] = amount;
        bool[] memory enabled = new bool[](1);
        enabled[0] = true;
        allowlist.setAllocations(buyers, caps, enabled);
    }

    function _buyV1(address buyer, uint256 tokens) private returns (uint256 amount) {
        amount = tokens * PRICE;
        brla.mint(buyer, amount);
        vm.startPrank(buyer);
        brla.approve(saleAddr, amount);
        _v1().buyWithBrla(amount);
        vm.stopPrank();
    }

    function _upgrade() private {
        factory.upgradeImplementation(address(implementationV2));
    }

    // -------------------------------------------------------------------- tests

    function testUpgradeKeepsStateAndSwitchesAbi() public {
        _seed();
        _allow(BUYER, 1000 ether);

        // V1 state before the upgrade
        assertEq(_v1().version(), "1.0.0");
        assertEq(address(_v1().brlaToken()), address(brla));
        assertEq(_v1().brlaPerToken(), PRICE);
        uint8 stateBefore = uint8(_v1().saleState());
        assertEq(stateBefore, uint8(OfferTokenSaleV1.SaleState.Active));

        _upgrade();

        // everything survives, read through the new interface on the same proxy
        OfferTokenSale s = _v2();
        assertEq(address(s.offerToken()), address(offerToken));
        assertEq(address(s.paymentToken()), address(brla));
        assertEq(s.pricePerToken(), PRICE);
        assertEq(address(s.allowlist()), address(allowlist));
        assertEq(s.totalTokensForSale(), SUPPLY);
        assertEq(s.inventoryProvider(), INVENTORY_PROVIDER);
        assertEq(uint8(s.saleState()), uint8(OfferTokenSale.SaleState.Active));
        assertEq(s.hardCap(), HARD_CAP);
        assertEq(s.coolingOffPeriod(), COOLING_OFF);
        assertEq(s.minSuccessPercent(), MIN_SUCCESS);
        assertEq(s.owner(), SALE_OWNER);
        assertTrue(s.inventorySeeded());
        assertEq(s.version(), "1.2.0");

        // old selector is gone
        vm.prank(BUYER);
        vm.expectRevert();
        _v1().buyWithBrla(PRICE);

        // new owner function works on the pre-existing sale
        MockStable6 stable = new MockStable6();
        vm.prank(SALE_OWNER);
        s.updatePaymentTerms(address(stable), 1e6, 120e6);
        assertEq(address(s.paymentToken()), address(stable));
        assertEq(s.pricePerToken(), 1e6);
        assertEq(s.hardCap(), 120e6);

        // and a buy after the switch works
        _allow(BUYER, 120e6);
        stable.mint(BUYER, 10e6);
        vm.startPrank(BUYER);
        stable.approve(saleAddr, 10e6);
        s.buy(10e6);
        vm.stopPrank();
        assertEq(s.tokensPurchased(BUYER), 10);
        assertEq(s.paymentSpent(BUYER), 10e6);
        assertEq(s.totalRaised(), 10e6);
    }

    function testPurchaseBeforeUpgradeIsReadableAndRefundable() public {
        _seed();
        _allow(BUYER, 1000 ether);
        uint256 paid = _buyV1(BUYER, 10);
        assertEq(_v1().brlaSpent(BUYER), paid);
        assertEq(_v1().totalBrlaRaised(), paid);

        _upgrade();

        OfferTokenSale s = _v2();
        assertEq(s.paymentSpent(BUYER), paid);
        assertEq(s.tokensPurchased(BUYER), 10);
        assertEq(s.totalRaised(), paid);
        assertEq(s.soldTokens(), 10);

        // payment terms are frozen once something was sold
        vm.expectRevert(bytes("Fundraising started"));
        vm.prank(SALE_OWNER);
        s.updatePaymentTerms(address(brla), 2 ether, HARD_CAP);

        // the pre-upgrade purchase can still be refunded
        vm.prank(BUYER);
        uint256 refunded = s.requestCoolingOffRefund();
        assertEq(refunded, paid);
        assertEq(brla.balanceOf(BUYER), paid);
        assertEq(s.paymentSpent(BUYER), 0);
        assertEq(s.totalRaised(), 0);
        assertEq(s.soldTokens(), 0);
    }

    function testUpgradeOfSaleStillPreparing() public {
        assertEq(uint8(_v1().saleState()), uint8(OfferTokenSaleV1.SaleState.Preparing));

        _upgrade();

        OfferTokenSale s = _v2();
        assertEq(uint8(s.saleState()), uint8(OfferTokenSale.SaleState.Preparing));
        assertFalse(s.inventorySeeded());
        assertEq(s.owner(), SALE_OWNER);

        // terms can change before seeding, then the sale runs on the new terms
        vm.prank(SALE_OWNER);
        s.updatePaymentTerms(address(brla), 2 ether, 240 ether);

        _seed();
        assertEq(uint8(s.saleState()), uint8(OfferTokenSale.SaleState.Active));

        _allow(BUYER, 1000 ether);
        brla.mint(BUYER, 4 ether);
        vm.startPrank(BUYER);
        brla.approve(saleAddr, 4 ether);
        s.buy(4 ether);
        vm.stopPrank();
        assertEq(s.tokensPurchased(BUYER), 2);
        assertEq(s.totalRaised(), 4 ether);
    }

    function testUpgradeOfSuccessfulSaleStillReleasesAndWithdraws() public {
        address treasury = address(0x7EA5);
        _seed();
        _allow(BUYER, 1000 ether);
        uint256 paid = _buyV1(BUYER, SUPPLY);
        vm.prank(SALE_OWNER);
        _v1().finalizeSale();

        _upgrade();

        OfferTokenSale s = _v2();
        assertEq(uint8(s.saleState()), uint8(OfferTokenSale.SaleState.Successful));
        assertTrue(s.isFinalized());
        assertEq(s.soldTokens(), SUPPLY);
        assertEq(s.totalRaised(), paid);

        vm.expectRevert(bytes("Sale not open"));
        vm.prank(SALE_OWNER);
        s.updatePaymentTerms(address(brla), 2 ether, HARD_CAP);

        address[] memory recipients = new address[](1);
        recipients[0] = BUYER;
        s.releaseTokens(recipients);
        assertEq(offerToken.balanceOf(BUYER), SUPPLY);

        vm.prank(SALE_OWNER);
        s.withdrawPayment(treasury, paid);
        assertEq(brla.balanceOf(treasury), paid);
        assertEq(brla.balanceOf(saleAddr), 0);
    }

    function testOffchainRegistrationOnSaleCreatedBeforeUpgrade() public {
        address ana = address(0xA4A);
        _seed();
        _allow(BUYER, 1000 ether);
        _allow(ana, 1000 ether);
        uint256 paid = _buyV1(BUYER, 10);

        _upgrade();
        OfferTokenSale s = _v2();

        address[] memory investors = new address[](1);
        investors[0] = ana;
        uint256[] memory tokens = new uint256[](1);
        tokens[0] = 80;
        bytes32[] memory refs = new bytes32[](1);

        // the sale owner is not the factory owner
        vm.expectRevert(bytes("Not factory owner"));
        vm.prank(SALE_OWNER);
        s.registerOffchainPurchases(investors, tokens, refs);

        // this test contract owns the factory
        s.registerOffchainPurchases(investors, tokens, refs);
        assertEq(s.tokensPurchased(ana), 80);
        assertEq(s.paymentSpent(ana), 0);
        assertEq(s.soldTokens(), 90);
        assertEq(s.totalRaised(), paid + 80 * PRICE);

        // the purchase made before the upgrade is untouched, and cannot be re-registered
        assertEq(s.paymentSpent(BUYER), paid);
        investors[0] = BUYER;
        vm.expectRevert(bytes("Position exists"));
        s.registerOffchainPurchases(investors, tokens, refs);

        vm.prank(SALE_OWNER);
        s.finalizeSale();
        address[] memory recipients = new address[](2);
        recipients[0] = BUYER;
        recipients[1] = ana;
        s.releaseTokens(recipients);
        assertEq(offerToken.balanceOf(BUYER), 10);
        assertEq(offerToken.balanceOf(ana), 80);
        assertEq(brla.balanceOf(saleAddr), paid);
    }
}
