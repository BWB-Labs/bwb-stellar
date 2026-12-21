// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC1967Proxy} from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {OfferTokenSale} from "../OfferTokenSale.sol";
import {OfferERC20} from "../OfferERC20.sol";
import {OfferSaleAllowlist} from "../OfferSaleAllowlist.sol";
import {BRLA} from "./mocks/BRLA.sol";
import {MockStable6} from "./mocks/MockStable6.sol";
import {BRLAWithFee} from "./mocks/BRLAWithFee.sol";

contract OfferTokenSaleTest is Test {
    OfferERC20 private offerToken;
    BRLA private brla;
    OfferSaleAllowlist private allowlist;
    OfferTokenSale private sale;
    OfferTokenSale private saleImplementation;

    address private constant SALE_OWNER = address(0xA11CE);
    address private constant INVENTORY_PROVIDER = address(0xBEEF);
    address private constant BUYER_ONE = address(0xB01);
    address private constant BUYER_TWO = address(0xB02);
    address private constant RANDOM_ADDRESS = address(0xB0B);
    address private constant TREASURY = address(0xFEE1);
    address private constant TRANSFER_ADMIN = address(0xAD100);

    uint256 private constant TOKEN_PRICE = 1 ether;
    uint256 private constant TOTAL_OFFER_TOKEN_SUPPLY = 120;
    uint256 private constant DEFAULT_MIN_SUCCESS_PERCENT = 75;
    uint256 private constant DEFAULT_COOLING_OFF = 5 days;
    uint256 private constant TOTAL_BRLA_SUPPY = 1_000_0000 ether;

    struct SaleConfig {
        //hardCap is the maximum payment amount possible to receive in the contract
        uint256 hardCap;
        uint256 coolingOffPeriod;
        uint256 minSuccessPercent;
    }

    SaleConfig private defaultSaleConfig;

    function setUp() public {
        OfferERC20 ercImplementation = new OfferERC20();
        bytes memory initData = abi.encodeCall(
            OfferERC20.initialize,
            (
                "Tower One",
                "TOWER",
                INVENTORY_PROVIDER,
                TOTAL_OFFER_TOKEN_SUPPLY,
                "ipfs://tower.json",
                TRANSFER_ADMIN,
                new address[](0)
            )
        );
        offerToken = OfferERC20(address(new ERC1967Proxy(address(ercImplementation), initData)));
        brla = new BRLA(TOTAL_BRLA_SUPPY);
        OfferSaleAllowlist allowlistImplementation = new OfferSaleAllowlist();
        bytes memory allowlistInitData = abi.encodeCall(OfferSaleAllowlist.initialize, (address(this)));
        allowlist = OfferSaleAllowlist(address(new ERC1967Proxy(address(allowlistImplementation), allowlistInitData)));
        saleImplementation = new OfferTokenSale();

        defaultSaleConfig = SaleConfig({
            hardCap: 120 ether, coolingOffPeriod: DEFAULT_COOLING_OFF, minSuccessPercent: DEFAULT_MIN_SUCCESS_PERCENT
        });

        _resetSaleWithConfig(defaultSaleConfig);

        vm.label(SALE_OWNER, "saleOwner");
        vm.label(INVENTORY_PROVIDER, "inventoryProvider");
        vm.label(BUYER_ONE, "buyerOne");
        vm.label(BUYER_TWO, "buyerTwo");
        vm.label(TREASURY, "treasury");
    }

    function testSaleStateTransitions() public {
        _assertSaleState(OfferTokenSale.SaleState.Preparing);
        _seedInventoryFromProvider();
        _assertSaleState(OfferTokenSale.SaleState.Active);
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        _buyTokens(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY);
        vm.prank(SALE_OWNER);
        sale.finalizeSale();
        _assertSaleState(OfferTokenSale.SaleState.Successful);
    }

    function testOwnerCanSeedInventoryUsingExternalProvider() public {
        _seedInventoryFromProvider();
        assertTrue(sale.inventorySeeded());
        assertEq(offerToken.balanceOf(address(sale)), TOTAL_OFFER_TOKEN_SUPPLY);
        assertEq(offerToken.balanceOf(INVENTORY_PROVIDER), 0);
    }

    function testCannotUpdateInventoryProviderAfterSeeding() public {
        _seedInventoryFromProvider();
        vm.expectRevert(bytes("Inventory seeded"));
        vm.prank(SALE_OWNER);
        sale.updateInventoryProvider(RANDOM_ADDRESS);
    }

    function testNonOwnerCannotUpdateInventoryProvider() public {
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", RANDOM_ADDRESS));
        vm.prank(RANDOM_ADDRESS);
        sale.updateInventoryProvider(RANDOM_ADDRESS);
    }

    function testUpdateInventoryProviderRejectsZeroAddress() public {
        vm.expectRevert(bytes("Provider required"));
        vm.prank(SALE_OWNER);
        sale.updateInventoryProvider(address(0));
    }

    function testSeedInventoryCannotBeCalledTwice() public {
        _seedInventoryFromProvider();
        vm.expectRevert(bytes("Sale not preparing"));
        vm.prank(SALE_OWNER);
        sale.seedInventory();
    }

    function testPreviewTokens() public {
        uint256 amount = sale.previewTokens(5 ether);
        assertEq(amount, 5);
    }

    function testBuyReservesTokensAndRecordsPayment() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 10 ether);
        uint256 paid = _buyTokens(BUYER_ONE, 10);

        assertEq(sale.tokensPurchased(BUYER_ONE), 10);
        assertEq(sale.paymentSpent(BUYER_ONE), paid);
        assertEq(sale.soldTokens(), 10);
        assertEq(sale.totalRaised(), paid);
    }

    function testAllowlistTracksPaymentSpent() public {
        _seedInventoryFromProvider();
        uint256 paymentAmount = 15 ether;
        _configureAllocation(BUYER_ONE, paymentAmount);
        uint256 paid = _buyTokens(BUYER_ONE, 5);

        assertEq(allowlist.remainingAllocation(BUYER_ONE), paymentAmount - paid);
    }

    function testBuyRevertsWhenInventoryNotSeeded() public {
        _configureAllocation(BUYER_ONE, 1 ether);
        uint256 paymentAmount = TOKEN_PRICE;
        brla.mint(BUYER_ONE, paymentAmount);
        vm.prank(BUYER_ONE);
        brla.approve(address(sale), paymentAmount);

        vm.expectRevert(bytes("Inventory not seeded"));
        vm.prank(BUYER_ONE);
        sale.buy(paymentAmount);
    }

    function testBuyRevertsWhenSaleFinalized() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        _buyTokens(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY);
        vm.prank(SALE_OWNER);
        sale.finalizeSale();

        _configureAllocation(BUYER_TWO, 1 ether);
        uint256 paymentAmount = TOKEN_PRICE;
        brla.mint(BUYER_TWO, paymentAmount);
        vm.prank(BUYER_TWO);
        brla.approve(address(sale), paymentAmount);

        vm.expectRevert(bytes("Sale not active"));
        vm.prank(BUYER_TWO);
        sale.buy(paymentAmount);
    }

    function testBuyRevertsWhenRefundsActive() public {
        _seedInventoryFromProvider();
        vm.prank(SALE_OWNER);
        sale.enableRefunds();

        _configureAllocation(BUYER_ONE, 1 ether);
        uint256 paymentAmount = TOKEN_PRICE;
        brla.mint(BUYER_ONE, paymentAmount);
        vm.prank(BUYER_ONE);
        brla.approve(address(sale), paymentAmount);

        vm.expectRevert(bytes("Sale not active"));
        vm.prank(BUYER_ONE);
        sale.buy(paymentAmount);
    }

    function testBuyRequiresExactPrice() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 1 ether);
        uint256 paymentAmount = TOKEN_PRICE - 1;
        brla.mint(BUYER_ONE, paymentAmount);
        vm.prank(BUYER_ONE);
        brla.approve(address(sale), paymentAmount);

        vm.expectRevert(bytes("Payment must match whole tokens"));
        vm.prank(BUYER_ONE);
        sale.buy(paymentAmount);
    }

    function testBuyRevertsWhenHardCapExceeded() public {
        SaleConfig memory config = defaultSaleConfig;
        config.hardCap = 90 ether;
        _resetSaleWithConfig(config);

        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 100 ether);
        _configureAllocation(BUYER_TWO, 100 ether);

        _buyTokens(BUYER_ONE, 60);

        uint256 paymentAmount = 40 * TOKEN_PRICE;
        brla.mint(BUYER_TWO, paymentAmount);
        vm.prank(BUYER_TWO);
        brla.approve(address(sale), paymentAmount);

        vm.expectRevert(bytes("Hard cap exceeded"));
        vm.prank(BUYER_TWO);
        sale.buy(paymentAmount);
    }

    function testFinalizeSaleRevertsWhenSuccessCriteriaNotMet() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 10 ether);
        _buyTokens(BUYER_ONE, 10);

        vm.expectRevert(bytes("Success criteria unmet"));
        vm.prank(SALE_OWNER);
        sale.finalizeSale();
    }

    function testFinalizeSaleAndClaimTokens() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        _buyTokens(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY);

        vm.prank(SALE_OWNER);
        sale.finalizeSale();
        assertTrue(sale.isFinalized());
        _assertSaleState(OfferTokenSale.SaleState.Successful);

        address[] memory recipients = new address[](1);
        recipients[0] = BUYER_ONE;

        sale.releaseTokens(recipients);

        assertEq(offerToken.balanceOf(BUYER_ONE), TOTAL_OFFER_TOKEN_SUPPLY);
        assertEq(sale.tokensPurchased(BUYER_ONE), 0);
        assertEq(sale.paymentSpent(BUYER_ONE), 0);
    }

    function testFinalizeSaleSucceedsAtMinPercent() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        _buyTokens(BUYER_ONE, 90);

        vm.prank(SALE_OWNER);
        sale.finalizeSale();

        assertTrue(sale.isFinalized());
        _assertSaleState(OfferTokenSale.SaleState.Successful);
    }

    function testMarkSaleFailedWhenCriteriaUnmet() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 30 ether);
        _buyTokens(BUYER_ONE, 30);

        vm.prank(SALE_OWNER);
        sale.markSaleFailed();

        assertTrue(sale.refundsEnabled());
        _assertSaleState(OfferTokenSale.SaleState.Failed);

        address[] memory recipients = new address[](1);
        recipients[0] = BUYER_ONE;
        sale.processRefunds(recipients);

        assertEq(brla.balanceOf(BUYER_ONE), 30 * TOKEN_PRICE);
    }

    function testReleaseTokensDistributesForMultipleRecipients() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 70 ether);
        _buyTokens(BUYER_ONE, 70);
        _configureAllocation(BUYER_TWO, (TOTAL_OFFER_TOKEN_SUPPLY - 70) * TOKEN_PRICE);
        _buyTokens(BUYER_TWO, TOTAL_OFFER_TOKEN_SUPPLY - 70);

        vm.prank(SALE_OWNER);
        sale.finalizeSale();

        address[] memory recipients = new address[](2);
        recipients[0] = BUYER_ONE;
        recipients[1] = BUYER_TWO;

        sale.releaseTokens(recipients);

        assertEq(offerToken.balanceOf(BUYER_ONE), 70);
        assertEq(offerToken.balanceOf(BUYER_TWO), TOTAL_OFFER_TOKEN_SUPPLY - 70);
        assertEq(sale.tokensPurchased(BUYER_ONE), 0);
        assertEq(sale.tokensPurchased(BUYER_TWO), 0);
    }

    function testEnableRefundsAndClaimRefund() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 20 ether);
        uint256 paid = _buyTokens(BUYER_ONE, 20);

        vm.prank(SALE_OWNER);
        sale.enableRefunds();
        _assertSaleState(OfferTokenSale.SaleState.Failed);

        address[] memory recipients = new address[](1);
        recipients[0] = BUYER_ONE;

        sale.processRefunds(recipients);

        uint256 refunded = brla.balanceOf(BUYER_ONE);
        assertEq(refunded, paid);
        assertEq(brla.balanceOf(BUYER_ONE), paid);
        assertEq(sale.tokensPurchased(BUYER_ONE), 0);
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);
    }

    function testCoolingOffRefundWithinWindow() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 10 ether);
        uint256 paid = _buyTokens(BUYER_ONE, 10);

        vm.prank(BUYER_ONE);
        uint256 refunded = sale.requestCoolingOffRefund();

        assertEq(refunded, paid);
        assertEq(sale.tokensPurchased(BUYER_ONE), 0);
        assertEq(sale.soldTokens(), 0);
        assertEq(brla.balanceOf(BUYER_ONE), paid);
        assertEq(sale.totalRaised(), 0);
    }

    function testCoolingOffRefundAfterFinalizationWithinWindow() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        uint256 paid = _buyTokens(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY);

        vm.prank(SALE_OWNER);
        sale.finalizeSale();
        _assertSaleState(OfferTokenSale.SaleState.Successful);

        vm.prank(BUYER_ONE);
        uint256 refunded = sale.requestCoolingOffRefund();

        assertEq(refunded, paid);
        assertEq(sale.tokensPurchased(BUYER_ONE), 0);
        assertEq(sale.soldTokens(), 0);
        assertEq(brla.balanceOf(BUYER_ONE), paid);
        assertEq(sale.totalRaised(), 0);
    }

    function testCoolingOffRefundAfterFinalizationExpiredWindowReverts() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        _buyTokens(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY);

        vm.prank(SALE_OWNER);
        sale.finalizeSale();
        _assertSaleState(OfferTokenSale.SaleState.Successful);

        vm.warp(block.timestamp + sale.coolingOffPeriod() + 1);

        vm.expectRevert(bytes("Cooling-off expired"));
        vm.prank(BUYER_ONE);
        sale.requestCoolingOffRefund();
    }

    function testCoolingOffRefundRevertsAfterWindow() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 5 ether);
        _buyTokens(BUYER_ONE, 5);

        vm.warp(block.timestamp + sale.coolingOffPeriod() + 1);

        vm.expectRevert(bytes("Cooling-off expired"));
        vm.prank(BUYER_ONE);
        sale.requestCoolingOffRefund();
    }

    function testProcessRefundsRefundsMultipleBuyers() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 30 ether);
        uint256 paidBuyerOne = _buyTokens(BUYER_ONE, 30);
        _configureAllocation(BUYER_TWO, 40 ether);
        uint256 paidBuyerTwo = _buyTokens(BUYER_TWO, 40);

        vm.prank(SALE_OWNER);
        sale.enableRefunds();

        address[] memory recipients = new address[](2);
        recipients[0] = BUYER_ONE;
        recipients[1] = BUYER_TWO;

        sale.processRefunds(recipients);

        assertEq(brla.balanceOf(BUYER_ONE), paidBuyerOne);
        assertEq(brla.balanceOf(BUYER_TWO), paidBuyerTwo);
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);
    }

    function testWithdrawPaymentTransfersFundsAfterFinalization() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        _buyTokens(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY);

        vm.prank(SALE_OWNER);
        sale.finalizeSale();

        uint256 withdrawAmount = 25 ether;
        vm.prank(SALE_OWNER);
        sale.withdrawPayment(TREASURY, withdrawAmount);

        assertEq(brla.balanceOf(TREASURY), withdrawAmount);
    }

    function testWithdrawOfferTokensAfterRefundsEnabled() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 30 ether);
        _buyTokens(BUYER_ONE, 30);

        vm.prank(SALE_OWNER);
        sale.enableRefunds();

        vm.prank(SALE_OWNER);
        sale.withdrawOfferTokens(TREASURY, 40);

        assertEq(offerToken.balanceOf(TREASURY), 40);
    }

    // ---------------------------------------------------------------------
    // updatePaymentTerms
    // ---------------------------------------------------------------------

    event PaymentTermsUpdated(address indexed paymentToken, uint256 pricePerToken, uint256 hardCap);

    function testVersionIs110() public view {
        assertEq(sale.version(), "1.1.0");
    }

    function testUpdatePaymentTermsRevertsForNonOwner() public {
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", RANDOM_ADDRESS));
        vm.prank(RANDOM_ADDRESS);
        sale.updatePaymentTerms(address(brla), TOKEN_PRICE, 100 ether);
    }

    function testUpdatePaymentTermsWorksInPreparing() public {
        MockStable6 stable = new MockStable6();
        _assertSaleState(OfferTokenSale.SaleState.Preparing);

        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(stable), 1e6, 120e6);

        assertEq(address(sale.paymentToken()), address(stable));
        assertEq(sale.pricePerToken(), 1e6);
        assertEq(sale.hardCap(), 120e6);
    }

    function testUpdatePaymentTermsWorksInActiveWithNothingSold() public {
        _seedInventoryFromProvider();
        _assertSaleState(OfferTokenSale.SaleState.Active);

        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 2 ether, 100 ether);

        assertEq(sale.pricePerToken(), 2 ether);
        assertEq(sale.hardCap(), 100 ether);
        assertEq(sale.previewTokens(10 ether), 5);
    }

    function testUpdatePaymentTermsRevertsAfterPurchase() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 10 ether);
        _buyTokens(BUYER_ONE, 10);

        vm.expectRevert(bytes("Fundraising started"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 2 ether, 100 ether);
    }

    function testUpdatePaymentTermsWorksAgainAfterCoolingOffRefund() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, 10 ether);
        _buyTokens(BUYER_ONE, 10);

        vm.prank(BUYER_ONE);
        sale.requestCoolingOffRefund();
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);

        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 2 ether, 100 ether);
        assertEq(sale.pricePerToken(), 2 ether);
    }

    function testUpdatePaymentTermsRevertsInSuccessfulWithZeroCounters() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        _buyTokens(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY);
        vm.prank(SALE_OWNER);
        sale.finalizeSale();

        // buyer exercises the cooling-off right after finalization, counters return to zero
        vm.prank(BUYER_ONE);
        sale.requestCoolingOffRefund();
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);
        _assertSaleState(OfferTokenSale.SaleState.Successful);

        vm.expectRevert(bytes("Sale not open"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 2 ether, 100 ether);
    }

    function testUpdatePaymentTermsRevertsInSuccessful() public {
        _seedInventoryFromProvider();
        _configureAllocation(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY * TOKEN_PRICE);
        _buyTokens(BUYER_ONE, TOTAL_OFFER_TOKEN_SUPPLY);
        vm.prank(SALE_OWNER);
        sale.finalizeSale();

        vm.expectRevert(bytes("Sale not open"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 2 ether, 100 ether);
    }

    function testUpdatePaymentTermsRevertsInFailed() public {
        _seedInventoryFromProvider();
        vm.prank(SALE_OWNER);
        sale.markSaleFailed();
        _assertSaleState(OfferTokenSale.SaleState.Failed);

        vm.expectRevert(bytes("Sale not open"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 2 ether, 100 ether);
    }

    function testUpdatePaymentTermsRevertsOnZeroToken() public {
        vm.expectRevert(bytes("Payment token required"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(0), TOKEN_PRICE, 100 ether);
    }

    function testUpdatePaymentTermsRevertsOnZeroPrice() public {
        vm.expectRevert(bytes("Price must be positive"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 0, 100 ether);
    }

    function testUpdatePaymentTermsRevertsWhenHardCapBelowPrice() public {
        vm.expectRevert(bytes("Hard cap below one token"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 2 ether, 2 ether - 1);
    }

    function testUpdatePaymentTermsRevertsWhenNothingChanges() public {
        uint256 currentCap = sale.hardCap();
        vm.expectRevert(bytes("Nothing to update"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), TOKEN_PRICE, currentCap);
    }

    function testUpdatePaymentTermsChangingOnlyHardCap() public {
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), TOKEN_PRICE, 60 ether);

        assertEq(address(sale.paymentToken()), address(brla));
        assertEq(sale.pricePerToken(), TOKEN_PRICE);
        assertEq(sale.hardCap(), 60 ether);
    }

    function testUpdatePaymentTermsEmitsEvent() public {
        MockStable6 stable = new MockStable6();
        vm.expectEmit(true, false, false, true, address(sale));
        emit PaymentTermsUpdated(address(stable), 1e6, 120e6);
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(stable), 1e6, 120e6);
    }

    function testSwitchToSixDecimalTokenFullFlow() public {
        MockStable6 stable = new MockStable6();
        _seedInventoryFromProvider();

        // fund the sale with some old token to prove it is left untouched
        brla.mint(address(sale), 5 ether);

        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(stable), 1e6, 120e6);

        // allowlist caps are raw amounts, so configure them in 6-decimal units
        _configureAllocation(BUYER_ONE, 120e6);
        _configureAllocation(BUYER_TWO, 120e6);

        // buy + cooling-off refund in the new token
        stable.mint(BUYER_ONE, 10e6);
        vm.startPrank(BUYER_ONE);
        stable.approve(address(sale), 10e6);
        sale.buy(10e6);
        assertEq(sale.tokensPurchased(BUYER_ONE), 10);
        assertEq(sale.paymentSpent(BUYER_ONE), 10e6);
        assertEq(stable.balanceOf(address(sale)), 10e6);
        sale.requestCoolingOffRefund();
        vm.stopPrank();
        assertEq(stable.balanceOf(BUYER_ONE), 10e6);
        assertEq(sale.totalRaised(), 0);

        // sell out, finalize, withdraw in the new token
        stable.mint(BUYER_TWO, 120e6);
        vm.startPrank(BUYER_TWO);
        stable.approve(address(sale), 120e6);
        sale.buy(120e6);
        vm.stopPrank();
        assertEq(sale.totalRaised(), 120e6);

        vm.startPrank(SALE_OWNER);
        sale.finalizeSale();
        sale.withdrawPayment(TREASURY, 120e6);
        vm.stopPrank();

        assertEq(stable.balanceOf(TREASURY), 120e6);
        assertEq(stable.balanceOf(address(sale)), 0);
        assertEq(brla.balanceOf(address(sale)), 5 ether, "old token balance untouched");
        assertEq(brla.balanceOf(TREASURY), 0);
    }

    function testSwitchToFeeOnTransferToken() public {
        // 5% fee: the sale receives 0.95 per unit sent, so price one token at what arrives
        BRLAWithFee feeToken = new BRLAWithFee(1_000 ether);
        _seedInventoryFromProvider();

        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(feeToken), 0.95 ether, 114 ether);

        _configureAllocation(BUYER_ONE, 100 ether);
        feeToken.transfer(BUYER_ONE, 20 ether);

        vm.startPrank(BUYER_ONE);
        feeToken.approve(address(sale), 10 ether);
        sale.buy(10 ether);
        vm.stopPrank();

        // accounting follows what actually arrived
        assertEq(sale.tokensPurchased(BUYER_ONE), 10);
        assertEq(sale.paymentSpent(BUYER_ONE), 9.5 ether);
        assertEq(sale.totalRaised(), 9.5 ether);
        assertEq(feeToken.balanceOf(address(sale)), 9.5 ether);

        vm.prank(BUYER_ONE);
        sale.requestCoolingOffRefund();
        assertEq(feeToken.balanceOf(address(sale)), 0);
        assertEq(sale.totalRaised(), 0);
        assertEq(sale.soldTokens(), 0);
    }

    function _deploySale(SaleConfig memory config) private returns (OfferTokenSale deployedSale) {
        OfferTokenSale.SaleConfig memory onChainConfig = OfferTokenSale.SaleConfig({
            hardCap: config.hardCap,
            coolingOffPeriod: config.coolingOffPeriod,
            minSuccessPercent: config.minSuccessPercent
        });

        bytes memory saleInit = abi.encodeCall(
            OfferTokenSale.initialize,
            (address(offerToken), address(brla), TOKEN_PRICE, address(allowlist), SALE_OWNER, onChainConfig)
        );
        deployedSale = OfferTokenSale(address(new ERC1967Proxy(address(saleImplementation), saleInit)));
    }

    function _resetSaleWithConfig(SaleConfig memory config) private {
        sale = _deploySale(config);
        allowlist.setController(address(sale), true);
        vm.prank(INVENTORY_PROVIDER);
        offerToken.setTransferWhitelist(address(sale), true);
    }

    function _seedInventoryFromProvider() private {
        uint256 supply = offerToken.totalSupply();

        vm.prank(SALE_OWNER);
        sale.updateInventoryProvider(INVENTORY_PROVIDER);
        vm.prank(INVENTORY_PROVIDER);
        offerToken.approve(address(sale), supply);
        vm.prank(SALE_OWNER);
        sale.seedInventory();
    }

    function _configureAllocation(address buyer, uint256 paymentAmount) private {
        bool prevControllerState = allowlist.controllers(address(this));
        if (!prevControllerState) {
            allowlist.setController(address(this), true);
        }

        address[] memory buyers = new address[](1);
        buyers[0] = buyer;

        uint256[] memory allocations = new uint256[](1);
        allocations[0] = paymentAmount;

        bool[] memory enabled = new bool[](1);
        enabled[0] = true;

        allowlist.setAllocations(buyers, allocations, enabled);

        if (!prevControllerState) {
            allowlist.setController(address(this), false);
        }
    }

    // receives the buyer address and the amount of offerTokens it wants to buy
    function _buyTokens(address buyer, uint256 tokensToPurchase) private returns (uint256 paymentAmount) {
        paymentAmount = tokensToPurchase * TOKEN_PRICE;
        brla.mint(buyer, paymentAmount);
        vm.prank(buyer);
        brla.approve(address(sale), paymentAmount);
        vm.prank(buyer);
        sale.buy(paymentAmount);
    }

    function _assertSaleState(OfferTokenSale.SaleState expected) private {
        assertEq(uint8(sale.saleState()), uint8(expected));
    }
}
