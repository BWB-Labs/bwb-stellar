// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

import {OfferTokenSale} from "../OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../OfferTokenSaleFactory.sol";
import {OfferSaleAllowlist} from "../OfferSaleAllowlist.sol";

/// @notice Rehearses off-chain purchase registration (1.2.0) on a fork of Base mainnet: the production
///         factory, beacon, allowlist and Safe, and a real MLLR-01 sale as it is deployed today
///         (Active, nothing sold). Nothing is sent to the chain.
///
///         Skipped unless BASE_MAINNET_RPC_URL is set. FORK_BLOCK_NUMBER overrides the pinned block.
contract OfferTokenSaleMainnetOffchainRehearsalTest is Test {
    uint256 private constant FORK_BLOCK = 65_250_000;

    OfferTokenSaleFactory private constant FACTORY = OfferTokenSaleFactory(0x8308dD18bA9927567728E3d2Ce0955D6A3D68dd5);
    OfferSaleAllowlist private constant ALLOWLIST = OfferSaleAllowlist(0x8d1Ea182C4003af8eF64d1DBb286903f5Cf2E859);
    /// @dev Owns the factory (and through it the beacon) and the allowlist.
    address private constant SAFE = 0x84EE2F3F5301074643E9020eCecC02d1389D3881;
    /// @dev The platform's server wallet: a controller on the factories and the allowlist.
    address private constant PLATFORM = 0x2a1C46B5Db5b14995160C2F8AB3a0C09b28f1aF0;
    /// @dev One of the sales the production factory created for the offer token MLLR-01.
    OfferTokenSale private constant SALE = OfferTokenSale(0x8Fa7d8F1276dA2Acb4A7Acd95c17378C1C091A35);

    address private ana = makeAddr("rehearsal-ana");
    address private carol = makeAddr("rehearsal-carol");
    address private stranger = makeAddr("rehearsal-stranger");

    function setUp() public {
        string memory rpcUrl = vm.envOr("BASE_MAINNET_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
        }
        vm.createSelectFork(rpcUrl, vm.envOr("FORK_BLOCK_NUMBER", FORK_BLOCK));
        assertEq(FACTORY.owner(), SAFE, "factory owner");
    }

    function testRegisterFinalizeAndReleaseOnMillerSale() public {
        // 1. The upgrade, as the Safe.
        address newImplementation = address(new OfferTokenSale());
        vm.prank(SAFE);
        FACTORY.upgradeImplementation(newImplementation);
        assertEq(SALE.version(), "1.2.0");

        assertEq(uint8(SALE.saleState()), uint8(OfferTokenSale.SaleState.Active), "sale is Active");
        assertEq(SALE.soldTokens(), 0, "nothing sold");
        address issuer = SALE.owner();
        IERC20 offerToken = SALE.offerToken();
        IERC20 payment = SALE.paymentToken();
        uint256 price = SALE.pricePerToken();
        uint256 total = SALE.totalTokensForSale();
        uint256 paymentBalance = payment.balanceOf(address(SALE));

        // 2. Investors are enabled with a limit that covers their off-chain purchase.
        uint256 anaTokens = total / 2;
        uint256 carolTokens = (total * SALE.minSuccessPercent()) / 100 - anaTokens;
        vm.startPrank(SAFE);
        ALLOWLIST.setController(address(this), true);
        if (!ALLOWLIST.controllers(address(SALE))) {
            ALLOWLIST.setController(address(SALE), true);
        }
        vm.stopPrank();
        _setAllocation(ana, anaTokens * price);
        _setAllocation(carol, carolTokens * price);

        address[] memory investors = new address[](2);
        investors[0] = ana;
        investors[1] = carol;
        uint256[] memory tokens = new uint256[](2);
        tokens[0] = anaTokens;
        tokens[1] = carolTokens;
        bytes32[] memory refs = new bytes32[](2);
        refs[0] = keccak256("receipt-ana");
        refs[1] = keccak256("receipt-carol");

        // 3. Only the Safe registers: not the issuer, not the platform, not a stranger.
        address[3] memory others = [issuer, PLATFORM, stranger];
        for (uint256 i = 0; i < others.length; ++i) {
            vm.expectRevert(bytes("Not factory owner"));
            vm.prank(others[i]);
            SALE.registerOffchainPurchases(investors, tokens, refs);
        }

        vm.prank(SAFE);
        SALE.registerOffchainPurchases(investors, tokens, refs);

        assertEq(SALE.tokensPurchased(ana), anaTokens);
        assertEq(SALE.paymentSpent(ana), 0);
        assertEq(SALE.soldTokens(), anaTokens + carolTokens);
        assertEq(SALE.totalRaised(), (anaTokens + carolTokens) * price);
        assertEq(ALLOWLIST.remainingAllocation(ana), 0, "limit consumed");
        assertEq(payment.balanceOf(address(SALE)), paymentBalance, "no payment moved");

        // 4. No cooling-off for a registered investor.
        vm.expectRevert(bytes("Cooling-off unavailable"));
        vm.prank(ana);
        SALE.requestCoolingOffRefund();

        // 5. The issuer finalizes, and tokens are delivered by the existing path.
        vm.prank(issuer);
        SALE.finalizeSale();
        SALE.releaseTokens(investors);
        assertEq(offerToken.balanceOf(ana), anaTokens);
        assertEq(offerToken.balanceOf(carol), carolTokens);
        assertEq(offerToken.balanceOf(address(SALE)), total - anaTokens - carolTokens);
        assertEq(payment.balanceOf(address(SALE)), paymentBalance);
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
