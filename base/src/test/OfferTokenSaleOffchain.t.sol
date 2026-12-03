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

/// @dev Shared setup: a sale created through the factory, so the beacon -> factory -> owner chain
///      that authorises off-chain registrations exists as in production.
abstract contract OffchainSaleFixture is Test {
    OfferTokenSaleFactory internal factory;
    OfferERC20 internal offerToken;
    BRLA internal brla;
    OfferSaleAllowlist internal allowlist;
    OfferTokenSale internal sale;

    /// @dev Owns the factory: the only party allowed to register and cancel.
    address internal constant BWB_SAFE = address(0x5AFE);
    /// @dev Creates sales and manages the allowlist; must not be able to register.
    address internal constant PLATFORM = address(0x9147);
    address internal constant SALE_OWNER = address(0xA11CE);
    address internal constant INVENTORY_PROVIDER = address(0xBEEF);
    address internal constant TRANSFER_ADMIN = address(0xAD100);
    address internal constant ANA = address(0xA4A);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA201);
    address internal constant STRANGER = address(0x5712);
    address internal constant TREASURY = address(0xFEE1);

    uint256 internal constant PRICE = 1 ether;
    uint256 internal constant SUPPLY = 120;
    uint256 internal constant HARD_CAP = 120 ether;
    uint256 internal constant COOLING_OFF = 5 days;
    uint256 internal constant MIN_SUCCESS = 75;
    uint256 internal constant LIMIT = 1_000 ether;

    function _deploy() internal {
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
        allowlist.setController(address(this), true);

        factory = new OfferTokenSaleFactory(BWB_SAFE, address(new OfferTokenSale()));
        vm.prank(BWB_SAFE);
        factory.setController(PLATFORM, true);

        sale = _createSale(address(brla), PRICE, HARD_CAP);
    }

    function _createSale(address paymentToken, uint256 price, uint256 hardCap) internal returns (OfferTokenSale s) {
        vm.prank(PLATFORM);
        s = OfferTokenSale(
            factory.createOfferTokenSale(
                address(offerToken),
                paymentToken,
                price,
                address(allowlist),
                SALE_OWNER,
                OfferTokenSale.SaleConfig({
                    hardCap: hardCap, coolingOffPeriod: COOLING_OFF, minSuccessPercent: MIN_SUCCESS
                })
            )
        );
        allowlist.setController(address(s), true);
        vm.prank(INVENTORY_PROVIDER);
        offerToken.setTransferWhitelist(address(s), true);
    }

    function _seed() internal {
        vm.prank(SALE_OWNER);
        sale.updateInventoryProvider(INVENTORY_PROVIDER);
        vm.prank(INVENTORY_PROVIDER);
        offerToken.approve(address(sale), SUPPLY);
        vm.prank(SALE_OWNER);
        sale.seedInventory();
    }

    function _allow(address investor, uint256 limit) internal {
        address[] memory buyers = new address[](1);
        buyers[0] = investor;
        uint256[] memory caps = new uint256[](1);
        caps[0] = limit;
        bool[] memory enabled = new bool[](1);
        enabled[0] = true;
        allowlist.setAllocations(buyers, caps, enabled);
    }

    function _buy(address buyer, uint256 tokens) internal returns (uint256 paid) {
        paid = tokens * PRICE;
        brla.mint(buyer, paid);
        vm.startPrank(buyer);
        brla.approve(address(sale), paid);
        sale.buy(paid);
        vm.stopPrank();
    }

    function _one(address investor) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = investor;
    }

    function _one(uint256 value) internal pure returns (uint256[] memory list) {
        list = new uint256[](1);
        list[0] = value;
    }

    function _one(bytes32 value) internal pure returns (bytes32[] memory list) {
        list = new bytes32[](1);
        list[0] = value;
    }

    function _register(address investor, uint256 tokens) internal {
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(investor), _one(tokens), _one(bytes32(0)));
    }

    function _cancel(address investor) internal {
        vm.prank(BWB_SAFE);
        sale.cancelOffchainPurchases(_one(investor));
    }
}

contract OfferTokenSaleOffchainTest is OffchainSaleFixture {
    event OffchainPurchaseRegistered(address indexed investor, uint256 tokens, uint256 value, bytes32 ref);
    event OffchainPurchaseCancelled(address indexed investor, uint256 tokens, uint256 value);

    bytes32 private constant REF = keccak256("bank-receipt-ana");

    function setUp() public {
        _deploy();
        _seed();
        _allow(ANA, LIMIT);
        _allow(BOB, LIMIT);
        _allow(CAROL, LIMIT);
    }

    // ------------------------------------------------------------------ caller

    function testOnlyFactoryOwnerCanRegister() public {
        address[4] memory callers = [SALE_OWNER, PLATFORM, STRANGER, address(factory)];
        for (uint256 i = 0; i < callers.length; ++i) {
            vm.expectRevert(bytes("Not factory owner"));
            vm.prank(callers[i]);
            sale.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));
        }

        _register(ANA, 10);
        assertEq(sale.tokensPurchased(ANA), 10);
    }

    function testOnlyFactoryOwnerCanCancel() public {
        _register(ANA, 10);
        address[4] memory callers = [SALE_OWNER, PLATFORM, STRANGER, address(factory)];
        for (uint256 i = 0; i < callers.length; ++i) {
            vm.expectRevert(bytes("Not factory owner"));
            vm.prank(callers[i]);
            sale.cancelOffchainPurchases(_one(ANA));
        }
    }

    function testAuthorityFollowsFactoryOwnership() public {
        address newSafe = address(0x5AFE2);
        vm.prank(BWB_SAFE);
        factory.transferOwnership(newSafe);

        vm.expectRevert(bytes("Not factory owner"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));

        vm.prank(newSafe);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));
        assertEq(sale.tokensPurchased(ANA), 10);
    }

    function testSaleOutsideFactoryHasNoRegistrar() public {
        OfferTokenSale implementation = new OfferTokenSale();
        bytes memory initData = abi.encodeCall(
            OfferTokenSale.initialize,
            (
                address(offerToken),
                address(brla),
                PRICE,
                address(allowlist),
                SALE_OWNER,
                OfferTokenSale.SaleConfig({
                    hardCap: HARD_CAP, coolingOffPeriod: COOLING_OFF, minSuccessPercent: MIN_SUCCESS
                })
            )
        );
        OfferTokenSale standalone = OfferTokenSale(address(new ERC1967Proxy(address(implementation), initData)));

        address[3] memory callers = [SALE_OWNER, BWB_SAFE, address(0)];
        for (uint256 i = 0; i < callers.length; ++i) {
            vm.expectRevert(bytes("Not factory owner"));
            vm.prank(callers[i]);
            standalone.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));
        }
    }

    // ------------------------------------------------------------------- state

    function testRegisterOnlyWhileActive() public {
        // Preparing
        OfferTokenSale preparing = _createSale(address(brla), PRICE, HARD_CAP);
        vm.expectRevert(bytes("Sale not active"));
        vm.prank(BWB_SAFE);
        preparing.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));

        // Successful
        _register(ANA, 90);
        vm.prank(SALE_OWNER);
        sale.finalizeSale();
        vm.expectRevert(bytes("Sale not active"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(BOB), _one(uint256(10)), _one(REF));
    }

    function testRegisterRevertsWhenFailed() public {
        vm.prank(SALE_OWNER);
        sale.enableRefunds();
        vm.expectRevert(bytes("Sale not active"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));
    }

    function testCancelRevertsWhenPreparingOrSuccessful() public {
        OfferTokenSale preparing = _createSale(address(brla), PRICE, HARD_CAP);
        vm.expectRevert(bytes("Sale not active or failed"));
        vm.prank(BWB_SAFE);
        preparing.cancelOffchainPurchases(_one(ANA));

        _register(ANA, 90);
        vm.prank(SALE_OWNER);
        sale.finalizeSale();
        vm.expectRevert(bytes("Sale not active or failed"));
        vm.prank(BWB_SAFE);
        sale.cancelOffchainPurchases(_one(ANA));
    }

    // ---------------------------------------------------------------- register

    function testRegisterWritesPositionCountersAndLimit() public {
        uint256 saleTokens = offerToken.balanceOf(address(sale));

        vm.expectEmit(true, false, false, true, address(sale));
        emit OffchainPurchaseRegistered(ANA, 10, 10 ether, REF);
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));

        assertEq(sale.tokensPurchased(ANA), 10, "tokens");
        assertEq(sale.paymentSpent(ANA), 0, "nothing paid on-chain");
        assertEq(sale.lastPurchaseTimestamp(ANA), 0, "no purchase timestamp");
        assertEq(sale.soldTokens(), 10);
        assertEq(sale.totalRaised(), 10 ether);
        assertEq(allowlist.remainingAllocation(ANA), LIMIT - 10 ether, "limit consumed");
        assertEq(brla.balanceOf(address(sale)), 0, "no payment moved");
        assertEq(offerToken.balanceOf(address(sale)), saleTokens, "no token moved");
        assertEq(offerToken.balanceOf(ANA), 0);
    }

    function testRegisterBatch() public {
        address[] memory investors = new address[](2);
        investors[0] = ANA;
        investors[1] = CAROL;
        uint256[] memory tokens = new uint256[](2);
        tokens[0] = 10;
        tokens[1] = 30;
        bytes32[] memory refs = new bytes32[](2);
        refs[0] = REF;

        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(investors, tokens, refs);

        assertEq(sale.tokensPurchased(ANA), 10);
        assertEq(sale.tokensPurchased(CAROL), 30);
        assertEq(sale.soldTokens(), 40);
        assertEq(sale.totalRaised(), 40 ether);
    }

    function testRegisterRejectsBadBatches() public {
        address[] memory none = new address[](0);
        vm.expectRevert(bytes("Invalid batch size"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(none, new uint256[](0), new bytes32[](0));

        vm.expectRevert(bytes("Invalid batch size"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(new address[](201), new uint256[](201), new bytes32[](201));

        vm.expectRevert(bytes("Array length mismatch"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), new uint256[](2), _one(REF));

        vm.expectRevert(bytes("Array length mismatch"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(10)), new bytes32[](2));
    }

    function testRegisterRejectsBadEntries() public {
        vm.expectRevert(bytes("Invalid investor"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(address(0)), _one(uint256(10)), _one(REF));

        vm.expectRevert(bytes("Token amount is zero"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(0)), _one(REF));

        vm.expectRevert(bytes("Exceeds allocation"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(SUPPLY + 1), _one(REF));
    }

    function testRegisterRespectsHardCap() public {
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), PRICE, 50 ether);

        vm.expectRevert(bytes("Hard cap exceeded"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(51)), _one(REF));

        _buy(BOB, 20);
        vm.expectRevert(bytes("Hard cap exceeded"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(31)), _one(REF));

        _register(ANA, 30);
        assertEq(sale.totalRaised(), 50 ether);
    }

    function testRegisterRequiresEnabledInvestorWithEnoughLimit() public {
        vm.expectRevert(bytes("Buyer not whitelisted"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(STRANGER), _one(uint256(10)), _one(REF));

        _allow(ANA, 9 ether);
        vm.expectRevert(bytes("Allocation exceeded"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));
    }

    function testRegisterTwiceReverts() public {
        _register(ANA, 10);
        vm.expectRevert(bytes("Position exists"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(5)), _one(REF));
    }

    function testDuplicateInsideBatchReverts() public {
        address[] memory investors = new address[](2);
        investors[0] = ANA;
        investors[1] = ANA;
        uint256[] memory tokens = new uint256[](2);
        tokens[0] = 10;
        tokens[1] = 10;

        vm.expectRevert(bytes("Position exists"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(investors, tokens, new bytes32[](2));
    }

    function testInvalidLastEntryAppliesNothing() public {
        address[] memory investors = new address[](2);
        investors[0] = ANA;
        investors[1] = STRANGER; // not enabled on the allowlist
        uint256[] memory tokens = new uint256[](2);
        tokens[0] = 10;
        tokens[1] = 10;

        vm.expectRevert(bytes("Buyer not whitelisted"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(investors, tokens, new bytes32[](2));

        assertEq(sale.tokensPurchased(ANA), 0);
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);
        assertEq(allowlist.remainingAllocation(ANA), LIMIT);
    }

    // ------------------------------------------------------------- exclusivity

    function testCannotRegisterAnOnchainBuyer() public {
        _buy(BOB, 5);
        vm.expectRevert(bytes("Position exists"));
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(BOB), _one(uint256(10)), _one(REF));
    }

    function testRegisteredInvestorCannotBuy() public {
        _register(ANA, 10);
        brla.mint(ANA, 5 ether);
        vm.startPrank(ANA);
        brla.approve(address(sale), 5 ether);
        vm.expectRevert(bytes("Off-chain position"));
        sale.buy(5 ether);
        vm.stopPrank();
    }

    function testInvestorCanBuyAfterCancel() public {
        _register(ANA, 10);
        _cancel(ANA);
        _buy(ANA, 5);
        assertEq(sale.tokensPurchased(ANA), 5);
        assertEq(sale.paymentSpent(ANA), 5 ether);
    }

    function testOnchainBuyerCanBuyAgain() public {
        _buy(BOB, 5);
        _buy(BOB, 3);
        assertEq(sale.tokensPurchased(BOB), 8);
    }

    // ------------------------------------------------------------------ cancel

    function testCancelRestoresCountersAndLimit() public {
        _buy(BOB, 5);
        _register(ANA, 10);

        vm.expectEmit(true, false, false, true, address(sale));
        emit OffchainPurchaseCancelled(ANA, 10, 10 ether);
        _cancel(ANA);

        assertEq(sale.tokensPurchased(ANA), 0);
        assertEq(sale.soldTokens(), 5);
        assertEq(sale.totalRaised(), 5 ether);
        assertEq(allowlist.remainingAllocation(ANA), LIMIT);
        assertEq(brla.balanceOf(address(sale)), 5 ether, "Bob's payment untouched");
        assertEq(sale.paymentSpent(BOB), 5 ether);
    }

    function testCorrectionIsCancelPlusRegister() public {
        _register(ANA, 10);
        _cancel(ANA);
        _register(ANA, 1);
        assertEq(sale.tokensPurchased(ANA), 1);
        assertEq(sale.soldTokens(), 1);
        assertEq(sale.totalRaised(), 1 ether);
        assertEq(allowlist.remainingAllocation(ANA), LIMIT - 1 ether);
    }

    function testCancelRejectsOnchainAndEmptyPositions() public {
        _buy(BOB, 5);
        vm.expectRevert(bytes("No off-chain position"));
        vm.prank(BWB_SAFE);
        sale.cancelOffchainPurchases(_one(BOB));

        vm.expectRevert(bytes("No off-chain position"));
        vm.prank(BWB_SAFE);
        sale.cancelOffchainPurchases(_one(CAROL));
    }

    function testCancelRejectsBadBatches() public {
        vm.expectRevert(bytes("Invalid batch size"));
        vm.prank(BWB_SAFE);
        sale.cancelOffchainPurchases(new address[](0));

        vm.expectRevert(bytes("Invalid batch size"));
        vm.prank(BWB_SAFE);
        sale.cancelOffchainPurchases(new address[](201));
    }

    // -------------------------------------------------------------- mixed sale

    function testMixedSaleSuccessDeliversBothAndWithdrawsOnlyOnchainMoney() public {
        _buy(BOB, 30);
        _register(ANA, 60);
        assertEq(sale.soldTokens(), 90);
        assertEq(sale.totalRaised(), 90 ether);
        assertEq(brla.balanceOf(address(sale)), 30 ether);

        vm.prank(SALE_OWNER);
        sale.finalizeSale();

        address[] memory recipients = new address[](2);
        recipients[0] = ANA;
        recipients[1] = BOB;
        sale.releaseTokens(recipients);
        assertEq(offerToken.balanceOf(ANA), 60);
        assertEq(offerToken.balanceOf(BOB), 30);
        assertEq(sale.tokensPurchased(ANA), 0);

        // the contract only ever held Bob's payment
        vm.expectRevert();
        vm.prank(SALE_OWNER);
        sale.withdrawPayment(TREASURY, 90 ether);

        vm.prank(SALE_OWNER);
        sale.withdrawPayment(TREASURY, 30 ether);
        assertEq(brla.balanceOf(TREASURY), 30 ether);
    }

    function testRegistrationsAloneReachSuccessMinimum() public {
        _register(ANA, 89);
        vm.expectRevert(bytes("Success criteria unmet"));
        vm.prank(SALE_OWNER);
        sale.finalizeSale();

        _register(CAROL, 1);
        vm.prank(SALE_OWNER);
        sale.finalizeSale();
        assertEq(uint8(sale.saleState()), uint8(OfferTokenSale.SaleState.Successful));

        sale.releaseTokens(_one(ANA));
        assertEq(offerToken.balanceOf(ANA), 89);
    }

    function testCoolingOffWorksForBuyerAndNotForRegistered() public {
        _buy(BOB, 5);
        _register(ANA, 10);

        vm.expectRevert(bytes("Cooling-off unavailable"));
        vm.prank(ANA);
        sale.requestCoolingOffRefund();

        vm.prank(BOB);
        uint256 refunded = sale.requestCoolingOffRefund();
        assertEq(refunded, 5 ether);
        assertEq(brla.balanceOf(BOB), 5 ether);
        assertEq(sale.soldTokens(), 10);
        assertEq(sale.totalRaised(), 10 ether);
        assertEq(sale.tokensPurchased(ANA), 10, "Ana's position untouched");
    }

    function testSaleFailureRefundsBuyerAndPaysRegisteredNothing() public {
        _buy(BOB, 5);
        _register(ANA, 10);
        vm.prank(SALE_OWNER);
        sale.enableRefunds();

        address[] memory recipients = new address[](2);
        recipients[0] = ANA;
        recipients[1] = BOB;
        sale.processRefunds(recipients);

        assertEq(brla.balanceOf(BOB), 5 ether, "Bob refunded in full");
        assertEq(brla.balanceOf(ANA), 0, "Ana paid nothing by the contract");
        assertEq(brla.balanceOf(address(sale)), 0);
        assertEq(allowlist.remainingAllocation(ANA), LIMIT - 10 ether, "limit still consumed");

        _cancel(ANA);
        assertEq(allowlist.remainingAllocation(ANA), LIMIT, "limit restored by cancel");
        assertEq(sale.tokensPurchased(ANA), 0);
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);
    }

    function testPaymentTermsFrozenAfterRegistration() public {
        _register(ANA, 10);
        vm.expectRevert(bytes("Fundraising started"));
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(brla), 2 ether, HARD_CAP);
    }

    // ------------------------------------------------------- 6-decimal payment

    function testSixDecimalPaymentCoin() public {
        MockStable6 stable = new MockStable6();
        vm.prank(SALE_OWNER);
        sale.updatePaymentTerms(address(stable), 1e6, 120e6);
        _allow(ANA, 100e6);

        vm.expectEmit(true, false, false, true, address(sale));
        emit OffchainPurchaseRegistered(ANA, 10, 10e6, REF);
        vm.prank(BWB_SAFE);
        sale.registerOffchainPurchases(_one(ANA), _one(uint256(10)), _one(REF));

        assertEq(sale.totalRaised(), 10e6);
        assertEq(allowlist.remainingAllocation(ANA), 90e6);
    }

    // --------------------------------------------------------------------- gas

    function testBatchOfTwoHundred() public {
        OfferERC20 ercImplementation = new OfferERC20();
        bytes memory initData = abi.encodeCall(
            OfferERC20.initialize,
            ("Big", "BIG", INVENTORY_PROVIDER, 1_000_000, "ipfs://big.json", TRANSFER_ADMIN, new address[](0))
        );
        offerToken = OfferERC20(address(new ERC1967Proxy(address(ercImplementation), initData)));
        sale = _createSale(address(brla), PRICE, 1_000_000 ether);
        vm.prank(SALE_OWNER);
        sale.updateInventoryProvider(INVENTORY_PROVIDER);
        vm.prank(INVENTORY_PROVIDER);
        offerToken.approve(address(sale), 1_000_000);
        vm.prank(SALE_OWNER);
        sale.seedInventory();

        uint256 n = 200;
        address[] memory investors = new address[](n);
        uint256[] memory tokens = new uint256[](n);
        bytes32[] memory refs = new bytes32[](n);
        bool[] memory enabled = new bool[](n);
        uint256[] memory caps = new uint256[](n);
        for (uint256 i = 0; i < n; ++i) {
            investors[i] = address(uint160(0x100000 + i));
            tokens[i] = 1_000;
            refs[i] = bytes32(i + 1);
            enabled[i] = true;
            caps[i] = 1_000 ether;
        }
        allowlist.setAllocations(investors, caps, enabled);

        vm.prank(BWB_SAFE);
        uint256 gasBefore = gasleft();
        sale.registerOffchainPurchases(investors, tokens, refs);
        uint256 registerGas = gasBefore - gasleft();

        assertEq(sale.soldTokens(), n * 1_000);
        assertEq(sale.totalRaised(), n * 1_000 ether);

        vm.prank(BWB_SAFE);
        gasBefore = gasleft();
        sale.cancelOffchainPurchases(investors);
        uint256 cancelGas = gasBefore - gasleft();

        assertEq(sale.soldTokens(), 0);
        emit log_named_uint("register 200 gas", registerGas);
        emit log_named_uint("cancel 200 gas", cancelGas);
        // well inside a Base block; the bound catches an accidental per-entry cost blow-up
        assertLt(registerGas, 20_000_000);
        assertLt(cancelGas, 20_000_000);
    }
}

/// @dev Random sequences of buy, register, cancel and cooling-off refund over a small set of investors.
contract OffchainHandler is Test {
    OfferTokenSale private immutable sale;
    BRLA private immutable brla;
    address private immutable registrar;
    uint256 private immutable price;
    address[] public actors;

    constructor(OfferTokenSale sale_, BRLA brla_, address registrar_, uint256 price_, address[] memory actors_) {
        sale = sale_;
        brla = brla_;
        registrar = registrar_;
        price = price_;
        actors = actors_;
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function buy(uint256 actorSeed, uint256 tokens) external {
        address actor = actors[actorSeed % actors.length];
        uint256 amount = bound(tokens, 1, 20) * price;
        brla.mint(actor, amount);
        vm.startPrank(actor);
        brla.approve(address(sale), amount);
        try sale.buy(amount) {} catch {}
        vm.stopPrank();
    }

    function register(uint256 actorSeed, uint256 tokens) external {
        address[] memory investors = new address[](1);
        investors[0] = actors[actorSeed % actors.length];
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = bound(tokens, 1, 20);
        vm.prank(registrar);
        try sale.registerOffchainPurchases(investors, amounts, new bytes32[](1)) {} catch {}
    }

    function cancel(uint256 actorSeed) external {
        address[] memory investors = new address[](1);
        investors[0] = actors[actorSeed % actors.length];
        vm.prank(registrar);
        try sale.cancelOffchainPurchases(investors) {} catch {}
    }

    function coolingOffRefund(uint256 actorSeed) external {
        vm.prank(actors[actorSeed % actors.length]);
        try sale.requestCoolingOffRefund() {} catch {}
    }
}

/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 100
contract OfferTokenSaleOffchainInvariantTest is OffchainSaleFixture {
    OffchainHandler private handler;
    address[] private actors;

    function setUp() public {
        _deploy();
        _seed();
        actors.push(ANA);
        actors.push(BOB);
        actors.push(CAROL);
        actors.push(STRANGER);
        for (uint256 i = 0; i < actors.length; ++i) {
            _allow(actors[i], LIMIT);
        }
        handler = new OffchainHandler(sale, brla, BWB_SAFE, PRICE, actors);
        targetContract(address(handler));
    }

    function invariant_countersMatchPositions() public view {
        uint256 tokensSum = 0;
        uint256 paidSum = 0;
        for (uint256 i = 0; i < actors.length; ++i) {
            uint256 tokens = sale.tokensPurchased(actors[i]);
            uint256 paid = sale.paymentSpent(actors[i]);
            // an investor is either on-chain (paid in full) or off-chain (paid nothing), never both
            assertTrue(paid == 0 || paid == tokens * PRICE, "mixed position");
            tokensSum += tokens;
            paidSum += paid;
        }
        assertEq(sale.soldTokens(), tokensSum, "soldTokens");
        assertLe(sale.soldTokens(), sale.totalTokensForSale(), "oversold");
        assertEq(sale.totalRaised(), sale.soldTokens() * PRICE, "totalRaised");
        assertLe(sale.totalRaised(), sale.hardCap(), "hard cap");
        // every refundable unit is in the contract, and nothing else is
        assertEq(brla.balanceOf(address(sale)), paidSum, "payment balance");
        assertEq(offerToken.balanceOf(address(sale)), SUPPLY, "inventory");
    }
}
