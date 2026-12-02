// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {ERC1967Proxy} from "openzeppelin-contracts/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {OfferTokenSale} from "../OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../OfferTokenSaleFactory.sol";
import {OfferERC20} from "../OfferERC20.sol";
import {OfferSaleAllowlist} from "../OfferSaleAllowlist.sol";
import {OfferTokenSaleV1} from "./mocks/OfferTokenSaleV1.sol";

/// @notice Rehearses the 1.1.0 release on a fork of Base mainnet: the production factory, beacon,
///         allowlist and Safe, the sale code that is deployed today, and the real BRS token.
///         Nothing is sent to the chain.
///
///         Skipped unless BASE_MAINNET_RPC_URL is set. The fork is pinned to FORK_BLOCK, so the RPC
///         must still serve that block (an archive node once the block is a few days old);
///         FORK_BLOCK_NUMBER overrides it.
///
///         FORK_SALE_ADDRESS, when set, also rehearses on that live sale (FAUC-01 in production).
contract OfferTokenSaleMainnetRehearsalTest is Test {
    uint256 private constant FORK_BLOCK = 65_250_000;

    OfferTokenSaleFactory private constant FACTORY = OfferTokenSaleFactory(0x8308dD18bA9927567728E3d2Ce0955D6A3D68dd5);
    OfferSaleAllowlist private constant ALLOWLIST = OfferSaleAllowlist(0x8d1Ea182C4003af8eF64d1DBb286903f5Cf2E859);
    IERC20 private constant BRLA = IERC20(0xfCB34c47f850f452C15EA1B84d51231C38A61783);
    IERC20 private constant BRS = IERC20(0x0000006238e3C7797Ae71827da303560bae1B125);
    /// @dev Owns the factory (and through it the beacon) and the allowlist.
    address private constant SAFE = 0x84EE2F3F5301074643E9020eCecC02d1389D3881;

    /// @dev BRLA has 18 decimals and BRS has 6: the same amount in reais is 1e12 times smaller.
    uint256 private constant BRLA_TO_BRS = 1e12;

    address private buyer = makeAddr("rehearsal-buyer");
    address private stranger = makeAddr("rehearsal-stranger");

    function setUp() public {
        string memory rpcUrl = vm.envOr("BASE_MAINNET_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
        }
        vm.createSelectFork(rpcUrl, vm.envOr("FORK_BLOCK_NUMBER", FORK_BLOCK));

        // The release starts from what is deployed today.
        assertEq(FACTORY.owner(), SAFE, "factory owner");
        assertEq(ALLOWLIST.owner(), SAFE, "allowlist owner");
        assertEq(OfferTokenSaleV1(FACTORY.beacon().implementation()).version(), "1.0.0", "deployed sale version");
    }

    /// @notice A sale created now by the production factory, with today's code and BRLA.
    function testReleaseRehearsalOnSaleCreatedByProdFactory() public {
        address saleOwner = makeAddr("rehearsal-sale-owner");
        address provider = makeAddr("rehearsal-inventory-provider");
        uint256 supply = 120;

        OfferERC20 offerToken = OfferERC20(
            address(
                new ERC1967Proxy(
                    address(new OfferERC20()),
                    abi.encodeCall(
                        OfferERC20.initialize,
                        ("Rehearsal", "RHSL", provider, supply, "ipfs://rehearsal.json", provider, new address[](0))
                    )
                )
            )
        );

        vm.prank(SAFE);
        FACTORY.setController(address(this), true);
        address sale = FACTORY.createOfferTokenSale(
            address(offerToken),
            address(BRLA),
            1 ether,
            address(ALLOWLIST),
            saleOwner,
            OfferTokenSale.SaleConfig({hardCap: 120 ether, coolingOffPeriod: 5 days, minSuccessPercent: 75})
        );

        vm.prank(SAFE);
        ALLOWLIST.setController(sale, true);
        vm.startPrank(provider);
        offerToken.setTransferWhitelist(sale, true);
        offerToken.approve(sale, supply);
        vm.stopPrank();
        vm.startPrank(saleOwner);
        OfferTokenSaleV1(sale).updateInventoryProvider(provider);
        OfferTokenSaleV1(sale).seedInventory();
        vm.stopPrank();

        _rehearse(sale);
    }

    /// @notice The same release on a sale that is live in production. It must have nothing sold.
    function testReleaseRehearsalOnLiveSale() public {
        address sale = vm.envOr("FORK_SALE_ADDRESS", address(0));
        if (sale == address(0)) {
            vm.skip(true);
        }

        OfferTokenSaleV1 v1 = OfferTokenSaleV1(sale);
        if (v1.saleState() == OfferTokenSaleV1.SaleState.Preparing) {
            address provider = v1.inventoryProvider();
            IERC20 offerToken = v1.offerToken();
            vm.prank(provider);
            offerToken.approve(sale, v1.totalTokensForSale());
            vm.prank(v1.owner());
            v1.seedInventory();
        }

        _rehearse(sale);
    }

    /// @dev What the sale holds before the release, read through the deployed (1.0.0) interface.
    struct Before {
        address owner;
        address offerToken;
        address allowlist;
        address inventoryProvider;
        uint256 price;
        uint256 hardCap;
        uint256 totalTokensForSale;
        uint256 coolingOffPeriod;
        uint256 minSuccessPercent;
    }

    function _rehearse(address saleAddr) private {
        Before memory before = _readBefore(saleAddr);
        _upgradeAsSafe(saleAddr, before);

        // BRLA amounts restated in BRS units.
        uint256 price = before.price / BRLA_TO_BRS;
        uint256 hardCap = before.hardCap / BRLA_TO_BRS;
        assertEq(price * BRLA_TO_BRS, before.price, "price is exact in 6 decimals");
        assertEq(hardCap * BRLA_TO_BRS, before.hardCap, "hard cap is exact in 6 decimals");
        uint256 cap = price * 10;

        _rewriteCap(cap);
        _switchToBrs(saleAddr, before.owner, price, hardCap);
        _buyThenRefund(saleAddr, before, price * 2, cap);
    }

    /// @dev 1. Before anything: an Active sale on BRLA with nothing sold.
    function _readBefore(address saleAddr) private view returns (Before memory before) {
        OfferTokenSaleV1 v1 = OfferTokenSaleV1(saleAddr);
        assertEq(address(v1.brlaToken()), address(BRLA), "sale starts on BRLA");
        assertEq(uint8(v1.saleState()), uint8(OfferTokenSaleV1.SaleState.Active), "sale is Active");
        assertEq(v1.soldTokens(), 0, "nothing sold");
        assertEq(v1.totalBrlaRaised(), 0, "nothing raised");

        before = Before({
            owner: v1.owner(),
            offerToken: address(v1.offerToken()),
            allowlist: address(v1.allowlist()),
            inventoryProvider: v1.inventoryProvider(),
            price: v1.brlaPerToken(),
            hardCap: v1.hardCap(),
            totalTokensForSale: v1.totalTokensForSale(),
            coolingOffPeriod: v1.coolingOffPeriod(),
            minSuccessPercent: v1.minSuccessPercent()
        });
        assertEq(before.allowlist, address(ALLOWLIST), "sale uses the production allowlist");
    }

    /// @dev 2. The upgrade, as the Safe: every sale behind the beacon changes code at once.
    function _upgradeAsSafe(address saleAddr, Before memory before) private {
        address newImplementation = address(new OfferTokenSale());
        vm.prank(SAFE);
        FACTORY.upgradeImplementation(newImplementation);
        assertEq(FACTORY.beacon().implementation(), newImplementation, "beacon upgraded");

        OfferTokenSale sale = OfferTokenSale(saleAddr);
        assertEq(sale.version(), "1.1.0");
        assertEq(sale.owner(), before.owner);
        assertEq(address(sale.offerToken()), before.offerToken);
        assertEq(address(sale.paymentToken()), address(BRLA));
        assertEq(sale.pricePerToken(), before.price);
        assertEq(sale.hardCap(), before.hardCap);
        assertEq(address(sale.allowlist()), before.allowlist);
        assertEq(sale.inventoryProvider(), before.inventoryProvider);
        assertEq(sale.totalTokensForSale(), before.totalTokensForSale);
        assertEq(sale.coolingOffPeriod(), before.coolingOffPeriod);
        assertEq(sale.minSuccessPercent(), before.minSuccessPercent);
        assertEq(uint8(sale.saleState()), uint8(OfferTokenSale.SaleState.Active));
        assertTrue(sale.inventorySeeded());
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);

        // the old name is gone
        vm.expectRevert();
        OfferTokenSaleV1(saleAddr).buyWithBrla(before.price);
    }

    /// @dev 3. The allowlist: the investor's cap is written in BRS units (6 decimals).
    function _rewriteCap(uint256 cap) private {
        vm.prank(SAFE);
        ALLOWLIST.setController(address(this), true);
        _setAllocation(buyer, cap);
        assertEq(ALLOWLIST.remainingAllocation(buyer), cap);
    }

    /// @dev 4. The switch to BRS, by the sale's owner only.
    function _switchToBrs(address saleAddr, address saleOwner, uint256 price, uint256 hardCap) private {
        OfferTokenSale sale = OfferTokenSale(saleAddr);

        vm.expectRevert();
        vm.prank(stranger);
        sale.updatePaymentTerms(address(BRS), price, hardCap);

        vm.prank(saleOwner);
        sale.updatePaymentTerms(address(BRS), price, hardCap);
        assertEq(address(sale.paymentToken()), address(BRS));
        assertEq(sale.pricePerToken(), price);
        assertEq(sale.hardCap(), hardCap);
    }

    /// @dev 5. A purchase in the real BRS, then 6. the way out through a cooling-off refund.
    function _buyThenRefund(address saleAddr, Before memory before, uint256 paid, uint256 cap) private {
        OfferTokenSale sale = OfferTokenSale(saleAddr);

        deal(address(BRS), buyer, paid);
        vm.startPrank(buyer);
        BRS.approve(saleAddr, paid);
        uint256 bought = sale.buy(paid);
        vm.stopPrank();

        assertEq(bought, 2, "tokens bought");
        assertEq(sale.tokensPurchased(buyer), 2);
        assertEq(sale.paymentSpent(buyer), paid);
        assertEq(sale.soldTokens(), 2);
        assertEq(sale.totalRaised(), paid);
        assertEq(BRS.balanceOf(saleAddr), paid, "sale holds the BRS");
        assertEq(BRS.balanceOf(buyer), 0);
        assertEq(ALLOWLIST.remainingAllocation(buyer), cap - paid, "cap consumed in BRS units");

        // terms are frozen once something is sold
        vm.expectRevert(bytes("Fundraising started"));
        vm.prank(before.owner);
        sale.updatePaymentTerms(address(BRLA), before.price, before.hardCap);

        vm.prank(buyer);
        uint256 refunded = sale.requestCoolingOffRefund();
        assertEq(refunded, paid);
        assertEq(BRS.balanceOf(buyer), paid, "buyer has the BRS back");
        assertEq(BRS.balanceOf(saleAddr), 0);
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);
        assertEq(ALLOWLIST.remainingAllocation(buyer), cap, "cap restored");
    }

    function _setAllocation(address account, uint256 maxAllocation) private {
        address[] memory buyers = new address[](1);
        buyers[0] = account;
        uint256[] memory caps = new uint256[](1);
        caps[0] = maxAllocation;
        bool[] memory enabled = new bool[](1);
        enabled[0] = true;
        ALLOWLIST.setAllocations(buyers, caps, enabled);
    }
}
