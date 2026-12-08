// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

import {GenerateSafeBatches} from "../../script/GenerateSafeBatches.s.sol";
import {OfferTokenSale} from "../OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../OfferTokenSaleFactory.sol";
import {OfferSaleAllowlist} from "../OfferSaleAllowlist.sol";
import {OfferTokenSaleV1} from "./mocks/OfferTokenSaleV1.sol";
import {SafeBatchReplay} from "./SafeBatchReplay.sol";

/// @notice Replays the Safe batches committed in configs/ on a fork of Base mainnet, from the Safes
///         that must send them, and checks where the release leaves production. It also records
///         what happens to the sales that stay on BRLA. Nothing is sent to the chain.
///
///         Skipped unless BASE_MAINNET_RPC_URL is set. The fork is pinned to the block the batches
///         were generated at, so the RPC must serve that block's state.
contract SafeBatchesMainnetRehearsalTest is SafeBatchReplay {
    /// @dev The block the committed batches read their inputs at.
    uint256 private constant FORK_BLOCK = 67_832_000;

    OfferTokenSaleFactory private constant FACTORY = OfferTokenSaleFactory(0x8308dD18bA9927567728E3d2Ce0955D6A3D68dd5);
    OfferSaleAllowlist private constant ALLOWLIST = OfferSaleAllowlist(0x8d1Ea182C4003af8eF64d1DBb286903f5Cf2E859);
    IERC20 private constant BRLA = IERC20(0xfCB34c47f850f452C15EA1B84d51231C38A61783);
    IERC20 private constant BRS = IERC20(0x0000006238e3C7797Ae71827da303560bae1B125);
    /// @dev The platform Safe: owns the factory (and through it the beacon) and the allowlist.
    address private constant PLATFORM_SAFE = 0x84EE2F3F5301074643E9020eCecC02d1389D3881;
    /// @dev The Safe that owns both FAUC-01 sales. It is not the platform Safe.
    address private constant SALES_SAFE = 0x683200408B169534eef2Fc4B54C624e153541fCa;
    /// @dev The platform server wallet, a controller of the allowlist.
    address private constant SERVER_WALLET = 0x2a1C46B5Db5b14995160C2F8AB3a0C09b28f1aF0;

    /// @dev The one allowlist entry with consumed above zero at the block.
    address private constant BUYER_WITH_CONSUMED = 0x110B4aE4d68f9850DD4D17d657326BE99AE42EB5;

    address private constant FAUC_01_SALE_A = 0x28C60faBb0c3B647CBcF21607317a07cC50b19a0;
    address private constant FAUC_01_SALE_B = 0xF7770daA71E4eF51c369d01d1f15440d0Ea669a8;

    string private constant UPGRADE_PLACEHOLDER = "configs/safe-batch-upgrade-sale-beacon.placeholder.json";
    string private constant ALLOWLIST_CAPS = "configs/safe-batch-allowlist-caps.json";
    string private constant BUYERS = "configs/allowlist-buyers-production.json";
    string private constant TERMS_SALE_A =
        "configs/safe-batch-payment-terms-0x28C60faBb0c3B647CBcF21607317a07cC50b19a0.json";
    string private constant TERMS_SALE_B =
        "configs/safe-batch-payment-terms-0xF7770daA71E4eF51c369d01d1f15440d0Ea669a8.json";

    /// @dev BRLA has 18 decimals and BRS has 6: the same amount in reais is 1e12 times smaller.
    uint256 private constant BRLA_TO_BRS = 1e12;
    /// @dev One centavo of BRLA: a cap below it already counts in 6 decimals.
    uint256 private constant CENTAVO_OF_BRLA = 1e16;

    GenerateSafeBatches private generator;

    function setUp() public {
        string memory rpcUrl = vm.envOr("BASE_MAINNET_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
        }
        vm.createSelectFork(rpcUrl, FORK_BLOCK);
        generator = new GenerateSafeBatches();

        assertEq(FACTORY.owner(), PLATFORM_SAFE, "factory owner");
        assertEq(ALLOWLIST.owner(), PLATFORM_SAFE, "allowlist owner");
        assertFalse(ALLOWLIST.controllers(PLATFORM_SAFE), "the platform Safe is not a controller");
        assertTrue(ALLOWLIST.controllers(SERVER_WALLET), "the server wallet is a controller");
        assertEq(OfferTokenSaleV1(FACTORY.beacon().implementation()).version(), "1.0.0", "deployed sale version");
    }

    // ------------------------------------------------------------- the batches

    /// @notice The committed files are, byte for byte, what the generator writes at their block.
    function testCommittedBatchesAreWhatTheGeneratorWrites() public view {
        assertEq(generator.upgradePlaceholderBatch(address(FACTORY)), vm.readFile(UPGRADE_PLACEHOLDER));
        assertEq(generator.paymentTermsBatch(FAUC_01_SALE_A, address(BRS)), vm.readFile(TERMS_SALE_A));
        assertEq(generator.paymentTermsBatch(FAUC_01_SALE_B, address(BRS)), vm.readFile(TERMS_SALE_B));
        assertEq(generator.allowlistCapsBatch(address(ALLOWLIST), _buyers()), vm.readFile(ALLOWLIST_CAPS));
    }

    /// @notice Each file targets Base mainnet and names the Safe that owns what it changes.
    function testCommittedBatchesNameTheirChainAndSafe() public view {
        string[4] memory files = [UPGRADE_PLACEHOLDER, ALLOWLIST_CAPS, TERMS_SALE_A, TERMS_SALE_B];
        for (uint256 i = 0; i < files.length; ++i) {
            assertEq(vm.parseJsonString(vm.readFile(files[i]), ".chainId"), "8453", files[i]);
        }
        assertEq(_sender(vm.readFile(UPGRADE_PLACEHOLDER)), PLATFORM_SAFE);
        assertEq(_sender(vm.readFile(ALLOWLIST_CAPS)), PLATFORM_SAFE);
        assertEq(_sender(vm.readFile(TERMS_SALE_A)), SALES_SAFE);
        assertEq(_sender(vm.readFile(TERMS_SALE_B)), SALES_SAFE);
        assertEq(OfferTokenSaleV1(FAUC_01_SALE_A).owner(), SALES_SAFE);
        assertEq(OfferTokenSaleV1(FAUC_01_SALE_B).owner(), SALES_SAFE);
    }

    /// @notice The batch leaves consumed alone. One entry holds a consumed amount at the block, in 18
    ///         decimals, from a purchase in a sale that was finalized. Against its 6-decimal cap the
    ///         buyer has no room until a controller resets it.
    function testEntryWithConsumedAllocationHasNoRoomUntilReset() public {
        address[] memory buyers = _buyers();
        uint256 withConsumed;
        for (uint256 i = 0; i < buyers.length; ++i) {
            (, uint256 consumed,) = generator.readAllocation(address(ALLOWLIST), buyers[i]);
            if (consumed > 0) {
                assertEq(buyers[i], BUYER_WITH_CONSUMED);
                assertEq(consumed, 10 ether);
                ++withConsumed;
            }
        }
        assertEq(withConsumed, 1, "entries with consumed");
        assertEq(ALLOWLIST.remainingAllocation(BUYER_WITH_CONSUMED), 10 ether, "room before, in BRLA");

        _rewriteCaps();
        assertEq(ALLOWLIST.remainingAllocation(BUYER_WITH_CONSUMED), 0, "no room after the rewrite");

        address[] memory reset = new address[](1);
        reset[0] = BUYER_WITH_CONSUMED;
        vm.prank(SERVER_WALLET);
        ALLOWLIST.resetConsumed(reset);
        assertEq(ALLOWLIST.remainingAllocation(BUYER_WITH_CONSUMED), 20e6, "the whole cap, in BRS");
    }

    // ------------------------------------------------------------- the release

    /// @notice The order the fork rehearsal of 1.1.0 used: beacon, caps, payment terms.
    function testReleaseWithTheUpgradeFirst() public {
        _upgradeBeacon();
        _rewriteCaps();
        _switchToBrsThenBuyAndRefund(FAUC_01_SALE_A, TERMS_SALE_A);
        _switchToBrsThenBuyAndRefund(FAUC_01_SALE_B, TERMS_SALE_B);
    }

    /// @notice The order docs/deploy.md gives: caps, beacon, payment terms.
    function testReleaseWithTheCapsFirst() public {
        _rewriteCaps();
        _upgradeBeacon();
        _switchToBrsThenBuyAndRefund(FAUC_01_SALE_A, TERMS_SALE_A);
        _switchToBrsThenBuyAndRefund(FAUC_01_SALE_B, TERMS_SALE_B);
    }

    /// @notice The payment terms cannot go first: the deployed sale has no updatePaymentTerms.
    function testPaymentTermsBatchRevertsBeforeTheUpgrade() public {
        (address to, bytes memory data) = _transaction(vm.readFile(TERMS_SALE_A), 0);
        vm.prank(SALES_SAFE);
        (bool ok,) = to.call(data);
        assertFalse(ok);
    }

    // ------------------------------------------------------------------- steps

    /// @dev The beacon upgrade, as the platform Safe. The committed file is a placeholder, so the
    ///      batch replayed is the one the generator writes for an implementation deployed here.
    function _upgradeBeacon() private {
        address deployed = FACTORY.beacon().implementation();
        (address to, bytes memory data) = _transaction(vm.readFile(UPGRADE_PLACEHOLDER), 0);
        vm.prank(PLATFORM_SAFE);
        (bool ok,) = to.call(data);
        assertFalse(ok, "the placeholder cannot be executed");
        assertEq(FACTORY.beacon().implementation(), deployed);

        address implementation = address(new OfferTokenSale());
        string memory batch = generator.upgradeBatch(address(FACTORY), implementation);
        assertEq(_sender(batch), PLATFORM_SAFE);
        _replay(batch);

        assertEq(FACTORY.beacon().implementation(), implementation, "beacon upgraded");
        assertEq(OfferTokenSale(FAUC_01_SALE_A).version(), "1.1.0");
        assertEq(OfferTokenSale(FAUC_01_SALE_B).version(), "1.1.0");
        assertEq(address(OfferTokenSale(FAUC_01_SALE_A).paymentToken()), address(BRLA), "still on BRLA");
    }

    /// @dev The cap rewrite, as the platform Safe: every cap divided by 1e12, nothing else moved.
    function _rewriteCaps() private {
        address[] memory buyers = _buyers();
        uint256[] memory caps = new uint256[](buyers.length);
        uint256[] memory consumed = new uint256[](buyers.length);
        bool[] memory enabled = new bool[](buyers.length);
        for (uint256 i = 0; i < buyers.length; ++i) {
            (caps[i], consumed[i], enabled[i]) = generator.readAllocation(address(ALLOWLIST), buyers[i]);
        }

        _replay(vm.readFile(ALLOWLIST_CAPS));

        uint256 rewritten;
        for (uint256 i = 0; i < buyers.length; ++i) {
            (uint256 cap, uint256 stillConsumed, bool stillEnabled) =
                generator.readAllocation(address(ALLOWLIST), buyers[i]);
            if (caps[i] >= CENTAVO_OF_BRLA) {
                assertEq(cap * BRLA_TO_BRS, caps[i], "cap restated in 6 decimals, exactly");
                // the value the app computes: floor to centavos, then 4 more decimals
                uint256 centavos = caps[i] / CENTAVO_OF_BRLA;
                assertEq(cap, centavos * 1e4, "the cap the app expects");
                ++rewritten;
            } else {
                assertEq(cap, caps[i], "nothing to rewrite");
            }
            assertEq(stillConsumed, consumed[i], "consumed untouched");
            assertEq(stillEnabled, enabled[i], "enabled as it was");
        }
        assertGt(rewritten, 0);
        // the check to run before any sale changes token: no listed cap is left in 18 decimals
        vm.expectRevert(bytes("No cap to rewrite"));
        generator.allowlistCapsBatch(address(ALLOWLIST), buyers);
        assertFalse(ALLOWLIST.controllers(PLATFORM_SAFE), "the platform Safe leaves as it came");
        assertTrue(ALLOWLIST.controllers(SERVER_WALLET));
    }

    /// @dev updatePaymentTerms as the Safe that owns the sale, then a purchase in the real BRS inside
    ///      a rewritten cap and the way out through a cooling-off refund.
    function _switchToBrsThenBuyAndRefund(address saleAddr, string memory file) private {
        OfferTokenSale sale = OfferTokenSale(saleAddr);
        uint256 price = sale.pricePerToken() / BRLA_TO_BRS;
        uint256 hardCap = sale.hardCap() / BRLA_TO_BRS;
        string memory batch = vm.readFile(file);

        (address to, bytes memory data) = _transaction(batch, 0);
        assertEq(to, saleAddr);
        assertEq(data, abi.encodeCall(OfferTokenSale.updatePaymentTerms, (address(BRS), price, hardCap)));
        vm.prank(PLATFORM_SAFE);
        (bool ok,) = to.call(data);
        assertFalse(ok, "the platform Safe does not own the sale");

        _replay(batch);
        assertEq(address(sale.paymentToken()), address(BRS));
        assertEq(sale.pricePerToken(), price);
        assertEq(sale.hardCap(), hardCap);
        assertEq(price, 1e6, "R$ 1.00 per token");

        address buyer = _buyerWithRoom(price * 2);
        uint256 room = ALLOWLIST.remainingAllocation(buyer);
        deal(address(BRS), buyer, price * 2);
        vm.startPrank(buyer);
        BRS.approve(saleAddr, price * 2);
        assertEq(sale.buy(price * 2), 2, "tokens bought");
        vm.stopPrank();
        assertEq(BRS.balanceOf(saleAddr), price * 2, "sale holds the BRS");
        assertEq(sale.totalRaised(), price * 2);
        assertEq(ALLOWLIST.remainingAllocation(buyer), room - price * 2, "cap consumed in BRS units");

        vm.prank(buyer);
        assertEq(sale.requestCoolingOffRefund(), price * 2);
        assertEq(BRS.balanceOf(buyer), price * 2, "buyer has the BRS back");
        assertEq(sale.soldTokens(), 0);
        assertEq(sale.totalRaised(), 0);
        assertEq(ALLOWLIST.remainingAllocation(buyer), room, "cap restored");
    }

    // ------------------------------------------- the sales that stay on BRLA

    /// @notice Before the release, no buyer of a sale that stays on BRLA can be refunded: the
    ///         allowlist holds zero consumed for them while their purchases stand, and a refund
    ///         restores more than that.
    function testLegacyRefundsAlreadyRevertBeforeTheRelease() public {
        _assertLegacyRefundsRevert();
    }

    /// @notice The release leaves those refunds as they were.
    function testLegacyRefundsRevertTheSameAfterTheRelease() public {
        _upgradeBeacon();
        _rewriteCaps();
        _assertLegacyRefundsRevert();
    }

    /// @notice What unblocks such a refund is a controller consuming again what the buyer paid. That
    ///         fits under the 18-decimal cap and no longer fits once the cap is in 6 decimals.
    function testLegacyRefundCanBeUnblockedOnlyUnderThe18DecimalCap() public {
        (address saleAddr, address[] memory buyers) = _legacySale(0);
        OfferTokenSaleV1 sale = OfferTokenSaleV1(saleAddr);
        uint256[] memory paid = new uint256[](buyers.length);
        for (uint256 i = 0; i < buyers.length; ++i) {
            paid[i] = sale.brlaSpent(buyers[i]);
        }
        uint256 beforeRelease = vm.snapshotState();

        for (uint256 i = 0; i < buyers.length; ++i) {
            vm.prank(SERVER_WALLET);
            ALLOWLIST.consumeAllocation(buyers[i], paid[i]);
        }
        address owner = sale.owner();
        vm.prank(owner);
        sale.enableRefunds();
        uint256 balance = BRLA.balanceOf(buyers[0]);
        sale.processRefunds(buyers);
        assertEq(BRLA.balanceOf(buyers[0]), balance + paid[0], "refunded in BRLA");
        assertEq(sale.totalBrlaRaised(), 0);

        vm.revertToState(beforeRelease);
        _rewriteCaps();
        vm.expectRevert(bytes("Allocation exceeded"));
        vm.prank(SERVER_WALLET);
        ALLOWLIST.consumeAllocation(buyers[0], paid[0]);
    }

    /// @notice Finalizing and paying out never read the allowlist, so a sale on BRLA that met its
    ///         success criteria closes after the release as it would before.
    function testLegacySaleThatSoldOutClosesAfterTheRelease() public {
        _upgradeBeacon();
        _rewriteCaps();
        (address saleAddr, address[] memory buyers) = _legacySale(SOLD_OUT);
        OfferTokenSale sale = OfferTokenSale(saleAddr);
        address owner = sale.owner();
        uint256 raised = sale.totalRaised();
        uint256 bought = sale.tokensPurchased(buyers[0]);

        vm.prank(owner);
        sale.finalizeSale();
        sale.releaseTokens(buyers);
        assertEq(sale.offerToken().balanceOf(buyers[0]), bought, "offer tokens delivered");

        uint256 balance = BRLA.balanceOf(owner);
        vm.prank(owner);
        sale.withdrawPayment(owner, raised);
        assertEq(BRLA.balanceOf(owner), balance + raised, "BRLA withdrawn");
    }

    /// @notice With caps in 6 decimals, a purchase in a sale still priced in BRLA does not fit any cap.
    function testBrlaPurchaseRevertsOnceCapsAreIn6Decimals() public {
        _upgradeBeacon();
        _rewriteCaps();
        (address saleAddr,) = _legacySale(WITH_ROOM);
        OfferTokenSale sale = OfferTokenSale(saleAddr);
        uint256 price = sale.pricePerToken();
        assertEq(address(sale.paymentToken()), address(BRLA));
        assertLt(sale.soldTokens(), sale.totalTokensForSale());

        address buyer = _buyerWithRoom(1e6);
        deal(address(BRLA), buyer, price);
        vm.startPrank(buyer);
        BRLA.approve(saleAddr, price);
        vm.expectRevert(bytes("Allocation exceeded"));
        sale.buy(price);
        vm.stopPrank();
    }

    /// @dev Every refund path of the five sales reverts, and reverting leaves caps and positions alone.
    function _assertLegacyRefundsRevert() private {
        for (uint256 i = 0; i < LEGACY_SALES; ++i) {
            (address saleAddr, address[] memory buyers) = _legacySale(i);
            // selectors shared by 1.0.0 and 1.1.0
            OfferTokenSale sale = OfferTokenSale(saleAddr);
            assertEq(uint8(sale.saleState()), uint8(OfferTokenSale.SaleState.Active), "legacy sale is Active");

            uint256 positions;
            for (uint256 j = 0; j < buyers.length; ++j) {
                (, uint256 consumed,) = generator.readAllocation(address(ALLOWLIST), buyers[j]);
                assertEq(consumed, 0, "consumed was reset while the purchase stood");
                assertGt(sale.tokensPurchased(buyers[j]), 0, "buyer holds a position");
                positions += sale.tokensPurchased(buyers[j]);

                bool coolingOffOpen = block.timestamp <= sale.lastPurchaseTimestamp(buyers[j]) + sale.coolingOffPeriod();
                vm.expectRevert(bytes(coolingOffOpen ? "Restore exceeds consumed" : "Cooling-off expired"));
                vm.prank(buyers[j]);
                sale.requestCoolingOffRefund();
            }
            assertEq(positions, sale.soldTokens(), "every buyer of the sale is listed");

            address owner = sale.owner();
            vm.prank(owner);
            sale.enableRefunds();
            vm.expectRevert(bytes("Restore exceeds consumed"));
            sale.processRefunds(buyers);
            assertEq(sale.soldTokens(), positions, "nothing refunded");
        }
    }

    uint256 private constant LEGACY_SALES = 5;
    uint256 private constant WITH_ROOM = 2;
    uint256 private constant SOLD_OUT = 3;

    /// @dev The five sales that are Active with BRLA purchases, which updatePaymentTerms refuses, and
    ///      every buyer holding a position in each (from TokensPurchased and RefundClaimed).
    function _legacySale(uint256 index) private pure returns (address sale, address[] memory buyers) {
        address investorA = 0x9c850492d7f84A531CFD8E03A4eD83921D9a139d;
        address investorB = 0x3aE8A25997977072fB77256C368aC7ECF6CA7E39;
        address investorC = 0x5cDf6677C782f03635C6301E4a363dC77d7A5E3a;
        address investorD = 0xC8DCA0d3bC9D58785F8a73545D0F09904F831A03;
        if (index == 0) {
            return (0x1C7F6E87725c006eEdaAdDA9a3704be67a110822, _list(investorA));
        }
        if (index == 1) {
            return (0x70da09ea65d552fF4B0Dd58D81808B1FB713037C, _list(investorA));
        }
        if (index == WITH_ROOM) {
            return (0x817Df22bb486A3763E9808dF0eD1c798f41A903D, _list(investorB));
        }
        if (index == SOLD_OUT) {
            return (0x2d70f8bcEF28fcfA237193Cb54B8E863d7880F5F, _list(investorB, investorC));
        }
        return (0x229f3afe1DaB76354351B72846B67D5c360Cd255, _list(investorD));
    }

    function _list(address a) private pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = a;
    }

    function _list(address a, address b) private pure returns (address[] memory list) {
        list = new address[](2);
        (list[0], list[1]) = (a, b);
    }

    // ----------------------------------------------------------------- helpers

    function _buyers() private view returns (address[] memory) {
        return vm.parseJsonAddressArray(vm.readFile(BUYERS), ".buyers");
    }

    /// @dev An investor of the committed batch that can still spend the amount.
    function _buyerWithRoom(uint256 amount) private view returns (address) {
        address[] memory buyers = _buyers();
        for (uint256 i = 0; i < buyers.length; ++i) {
            if (ALLOWLIST.remainingAllocation(buyers[i]) >= amount) {
                return buyers[i];
            }
        }
        revert("no buyer with room");
    }
}
