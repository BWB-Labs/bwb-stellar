// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "openzeppelin-contracts/contracts/token/ERC20/utils/SafeERC20.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {OfferSaleAllowlist} from "./OfferSaleAllowlist.sol";

/**
 * @title OfferTokenSale
 * @notice Allows investors to reserve Offer ERC20 tokens by paying the payment token.
 *         Tokens are delivered only after the entire allocation is sold and the
 *         sale is finalized. The owner can also cancel the sale and enable
 *         refunds that return the payment token to every buyer.
 *
 *
 * @dev the ReentrancyGuardTransient only works for chains that implement the EIP-1153.
 * Keep that in mind when choosing a network to deploy this contract. In the case of the
 * main choice for network of this project, BASE does implement EIP-1153
 * @custom:oz-upgrades-unsafe-allow constructor
 */
contract OfferTokenSale is Initializable, OwnableUpgradeable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 private constant PERCENT_SCALE = 100;
    uint256 private constant DEFAULT_MIN_SUCCESS_PERCENT = 75;
    uint256 private constant DEFAULT_COOLING_OFF_PERIOD = 5 days;
    uint256 private constant MAX_OFFCHAIN_BATCH = 200;

    /// @notice Lifecycle states defined for CVM 88 compliance
    enum SaleState {
        Preparing,
        Active,
        Successful,
        Failed
    }

    /// @notice Offer ERC20 token distributed by this sale
    IERC20 public offerToken;

    /// @notice ERC20 token used as the payment currency
    IERC20 public paymentToken;

    /// @notice Payment token base units required to purchase exactly one offer token
    uint256 public pricePerToken;

    /// @notice Global allowlist contract gating who can purchase offer tokens
    OfferSaleAllowlist public allowlist;

    /// @notice Total number of offer tokens being sold in this sale (entire token supply)
    uint256 public totalTokensForSale;

    /// @notice Aggregate amount of offer tokens reserved by buyers
    uint256 public soldTokens;

    /// @notice True once all tokens are sold and the sale is finalized (legacy flag)
    bool public isFinalized;

    /// @notice True if the owner has cancelled the sale and enabled refunds (legacy flag)
    bool public refundsEnabled;

    /// @notice True after the inventory provider has transferred the entire token supply into the contract
    bool public inventorySeeded;

    /// @notice Address that supplies tokens to seed the sale inventory
    address public inventoryProvider;

    /// @notice Tracks the overall sale lifecycle
    SaleState public saleState; // appended — no byte offset shift

    /// @notice Maximum payment token base units the sale can raise
    uint256 public hardCap;

    /// @notice Cooling-off window investors have to request refunds
    uint256 public coolingOffPeriod;

    /// @notice Minimum percentage of tokens that must be sold to finalize successfully
    uint256 public minSuccessPercent;

    /// @notice Aggregate payment token raised (net of refunds), in base units
    uint256 public totalRaised;

    struct SaleConfig {
        uint256 hardCap;
        uint256 coolingOffPeriod;
        uint256 minSuccessPercent;
    }

    struct BuyerPosition {
        uint256 tokens;
        uint256 paid;
        uint256 lastPurchaseAt;
    }

    mapping(address => BuyerPosition) private buyerPositions;

    /// @notice Emitted when a buyer swaps the payment token for Offer tokens (reservation only)
    event TokensPurchased(address indexed buyer, uint256 paymentSpent, uint256 tokensBought);

    /// @notice Emitted when the owner seeds the sale with the full token inventory
    event InventorySeeded(uint256 amount);

    /// @notice Emitted when the inventory provider address changes
    event InventoryProviderUpdated(address indexed newProvider);

    /// @notice Emitted when the sale is finalized after selling out
    event SaleFinalized(uint256 totalTokensSold);

    /// @notice Emitted when refunds are enabled by the owner
    event RefundsEnabled();

    /// @notice Emitted when a buyer receives their offer tokens after finalization
    event TokensClaimed(address indexed buyer, uint256 amount);

    /// @notice Emitted when a buyer reclaims their payment after refunds are enabled
    event RefundClaimed(address indexed buyer, uint256 paymentAmount, uint256 tokensCancelled);

    /// @notice emmited when the state of the offerSale changes
    event SaleStateChanged(SaleState previousState, SaleState newState);

    /// @notice Emitted when the owner changes the payment token, price or hard cap
    event PaymentTermsUpdated(address indexed paymentToken, uint256 pricePerToken, uint256 hardCap);

    /// @notice Emitted when the factory owner records a purchase that was paid outside the contract.
    ///         `value` is tokens times the price; `ref` points to the off-chain record and is not stored.
    event OffchainPurchaseRegistered(address indexed investor, uint256 tokens, uint256 value, bytes32 ref);

    /// @notice Emitted when the factory owner removes a purchase recorded with {registerOffchainPurchases}
    event OffchainPurchaseCancelled(address indexed investor, uint256 tokens, uint256 value);

    /// @dev The owner of the factory that deployed this sale: the same party that can upgrade it.
    modifier onlyFactoryOwner() {
        address factoryOwner = _factoryOwner();
        require(factoryOwner != address(0) && msg.sender == factoryOwner, "Not factory owner");
        _;
    }

    function tokensPurchased(address buyer) external view returns (uint256) {
        return buyerPositions[buyer].tokens;
    }

    function paymentSpent(address buyer) external view returns (uint256) {
        return buyerPositions[buyer].paid;
    }

    function lastPurchaseTimestamp(address buyer) external view returns (uint256) {
        return buyerPositions[buyer].lastPurchaseAt;
    }

    constructor() {
        _disableInitializers();
    }

    function initialize(
        address offerToken_,
        address paymentToken_,
        uint256 pricePerToken_,
        address allowlist_,
        address owner_,
        SaleConfig calldata saleConfig
    ) external initializer {
        require(offerToken_ != address(0), "Offer token required");
        require(paymentToken_ != address(0), "Payment token required");
        require(allowlist_ != address(0), "Allowlist required");
        require(owner_ != address(0), "Owner required");
        require(pricePerToken_ > 0, "Price must be positive");
        require(saleConfig.hardCap > 0, "Hard cap required");

        __Ownable_init(owner_);

        IERC20 offerTokenInstance = IERC20(offerToken_);
        uint256 supplyForSale = offerTokenInstance.totalSupply();
        require(supplyForSale > 0, "Offer token supply zero");

        offerToken = offerTokenInstance;
        paymentToken = IERC20(paymentToken_);
        pricePerToken = pricePerToken_;
        allowlist = OfferSaleAllowlist(allowlist_);
        totalTokensForSale = supplyForSale;
        inventoryProvider = owner_;
        hardCap = saleConfig.hardCap;
        coolingOffPeriod = saleConfig.coolingOffPeriod == 0 ? DEFAULT_COOLING_OFF_PERIOD : saleConfig.coolingOffPeriod;
        uint256 percent = saleConfig.minSuccessPercent == 0 ? DEFAULT_MIN_SUCCESS_PERCENT : saleConfig.minSuccessPercent;
        require(percent <= PERCENT_SCALE, "Percent above 100");
        minSuccessPercent = percent;
        saleState = SaleState.Preparing;
        totalRaised = 0;
        isFinalized = false;
        refundsEnabled = false;
        inventorySeeded = false;
    }

    /**
     * @notice Seed the sale with the entire offer token supply so buyers can start reserving.
     *         Pulls tokens from the configured inventory provider after they grant allowance.
     */
    function seedInventory() external onlyOwner nonReentrant {
        require(saleState == SaleState.Preparing, "Sale not preparing");
        require(!inventorySeeded, "Inventory seeded");
        address provider = inventoryProvider;
        require(provider != address(0), "Inventory provider missing");
        uint256 amount = totalTokensForSale;
        offerToken.safeTransferFrom(provider, address(this), amount);
        require(offerToken.balanceOf(address(this)) >= amount, "Inventory incomplete");
        inventorySeeded = true;
        _setSaleState(SaleState.Active);
        emit InventorySeeded(amount);
    }

    /**
     * @notice Update the wallet that supplies tokens during the seeding process.
     *         Can only be changed before inventory is seeded.
     * @param newProvider Address that holds the offer token supply.
     */
    function updateInventoryProvider(address newProvider) external onlyOwner {
        require(!inventorySeeded, "Inventory seeded");
        require(newProvider != address(0), "Provider required");
        inventoryProvider = newProvider;
        emit InventoryProviderUpdated(newProvider);
    }

    /**
     * @notice Reserve offer tokens by paying the payment token. Tokens are claimable only after
     *         the sale is finalized.
     * @param paymentAmount Amount of payment token base units to spend.
     * @return tokensBought Offer tokens reserved for the buyer.
     */
    function buy(uint256 paymentAmount) external nonReentrant returns (uint256 tokensBought) {
        require(inventorySeeded, "Inventory not seeded");
        require(saleState == SaleState.Active, "Sale not active");
        require(paymentAmount > 0, "Payment amount is zero");
        BuyerPosition storage position = buyerPositions[msg.sender];
        // An investor registered off-chain (tokens without payment) cannot also buy in this sale
        require(position.tokens == 0 || position.paid > 0, "Off-chain position");

        // Measure actual payment received (to support fee-on-transfer tokens)
        uint256 balanceBefore = paymentToken.balanceOf(address(this));
        // Note: still attempt to transfer the requested payment amount; if the
        // token takes a fee, the contract will receive less than paymentAmount.
        paymentToken.safeTransferFrom(msg.sender, address(this), paymentAmount);
        uint256 balanceAfter = paymentToken.balanceOf(address(this));
        uint256 actualReceived = balanceAfter - balanceBefore;
        require(actualReceived > 0, "Insufficient payment received");
        require(actualReceived % pricePerToken == 0, "Payment must match whole tokens");
        tokensBought = actualReceived / pricePerToken;
        require(tokensBought > 0, "Insufficient payment for tokens");
        require(soldTokens + tokensBought <= totalTokensForSale, "Exceeds allocation");
        require(totalRaised + actualReceived <= hardCap, "Hard cap exceeded");

        // Update allowlist and internal accounting using the actual received payment
        allowlist.consumeAllocation(msg.sender, actualReceived);

        position.paid += actualReceived;
        position.tokens += tokensBought;
        position.lastPurchaseAt = block.timestamp;
        totalRaised += actualReceived;
        soldTokens += tokensBought;

        emit TokensPurchased(msg.sender, actualReceived, tokensBought);
    }

    /**
     * @notice Preview how many offer tokens will be received for a payment amount.
     * @param paymentAmount Amount of payment token base units to spend.
     * @return Offer tokens dispensed for the provided payment amount.
     */
    function previewTokens(uint256 paymentAmount) external view returns (uint256) {
        return _convertPaymentToTokens(paymentAmount);
    }

    /**
     * @notice Finalize the sale once every offer token has been sold.
     *         Requires the contract to hold the entire allocation for delivery.
     */
    function finalizeSale() external onlyOwner nonReentrant {
        require(inventorySeeded, "Inventory not seeded");
        require(saleState == SaleState.Active, "Sale not active");
        require(_hasMetSuccessCriteria() || soldTokens == totalTokensForSale, "Success criteria unmet");
        require(offerToken.balanceOf(address(this)) >= soldTokens, "Insufficient offer balance");

        isFinalized = true;
        refundsEnabled = false;
        _setSaleState(SaleState.Successful);

        emit SaleFinalized(soldTokens);
    }

    /**
     * @notice Mark the sale as failed when the success criteria has not been met.
     */
    function markSaleFailed() external onlyOwner {
        require(saleState == SaleState.Active, "Sale not active");
        require(!_hasMetSuccessCriteria(), "Success criteria met");
        refundsEnabled = true;
        isFinalized = false;
        _setSaleState(SaleState.Failed);
        emit RefundsEnabled();
    }

    /**
     * @notice Batch helper that releases tokens for multiple buyers after finalization.
     * @param recipients List of buyers to receive their tokens.
     */
    function releaseTokens(address[] calldata recipients) external nonReentrant {
        require(saleState == SaleState.Successful, "Sale not successful");
        uint256 length = recipients.length;
        for (uint256 i = 0; i < length; ++i) {
            _releaseTokens(recipients[i]);
        }
    }

    /**
     * @notice Enable refunds, cancelling the sale and allowing each buyer to reclaim their payment.
     *         Refunds can only be enabled before the sale is finalized.
     */
    function enableRefunds() external onlyOwner {
        require(saleState == SaleState.Active, "Sale not active");
        require(!refundsEnabled, "Refunds active");
        refundsEnabled = true;
        isFinalized = false;
        _setSaleState(SaleState.Failed);
        emit RefundsEnabled();
    }

    /**
     * @notice Batch helper that processes refunds for multiple buyers.
     * @param recipients List of buyers to refund.
     */
    function processRefunds(address[] calldata recipients) external nonReentrant {
        require(refundsEnabled && saleState == SaleState.Failed, "Refunds disabled");
        uint256 length = recipients.length;
        for (uint256 i = 0; i < length; ++i) {
            _refundBuyer(recipients[i]);
        }
    }

    /**
     * @notice Allows buyers to exercise their 5-day cooling-off right while the sale is active or has just concluded successfully.
     *         Even after the owner finalizes the sale, buyers retain this right for five days after their last purchase.
     * @return refunded Amount of payment token returned to the caller.
     */
    function requestCoolingOffRefund() external nonReentrant returns (uint256 refunded) {
        bool coolingOffOpen = saleState == SaleState.Active || saleState == SaleState.Successful;
        require(coolingOffOpen, "Cooling-off closed");
        BuyerPosition storage position = buyerPositions[msg.sender];
        uint256 lastPurchase = position.lastPurchaseAt;
        require(lastPurchase != 0, "Cooling-off unavailable");
        require(block.timestamp <= lastPurchase + coolingOffPeriod, "Cooling-off expired");
        refunded = _refundBuyer(msg.sender);
        require(refunded > 0, "Nothing to refund");
    }

    /**
     * @notice Withdraw collected payment token to a destination wallet after the sale is finalized.
     * @param to Recipient address.
     * @param amount Amount of payment token base units to withdraw.
     */
    function withdrawPayment(address to, uint256 amount) external onlyOwner {
        require(to != address(0), "Invalid recipient");
        require(saleState == SaleState.Successful, "Sale not successful");
        paymentToken.safeTransfer(to, amount);
    }

    /**
     * @notice Change the payment token, price per token and hard cap while nothing has been sold.
     *         Only allowed in Preparing or Active, with no purchases outstanding.
     * @param newPaymentToken ERC20 used as the payment currency.
     * @param newPricePerToken Payment token base units required for one offer token.
     * @param newHardCap Maximum payment token base units the sale can raise.
     */
    function updatePaymentTerms(address newPaymentToken, uint256 newPricePerToken, uint256 newHardCap)
        external
        onlyOwner
    {
        require(saleState == SaleState.Preparing || saleState == SaleState.Active, "Sale not open");
        require(soldTokens == 0 && totalRaised == 0, "Fundraising started");
        require(newPaymentToken != address(0), "Payment token required");
        require(newPricePerToken > 0, "Price must be positive");
        require(newHardCap >= newPricePerToken, "Hard cap below one token");
        require(
            newPaymentToken != address(paymentToken) || newPricePerToken != pricePerToken || newHardCap != hardCap,
            "Nothing to update"
        );

        paymentToken = IERC20(newPaymentToken);
        pricePerToken = newPricePerToken;
        hardCap = newHardCap;

        emit PaymentTermsUpdated(newPaymentToken, newPricePerToken, newHardCap);
    }

    /**
     * @notice Record purchases that were paid outside this contract. No token and no payment moves:
     *         each investor gets a position with tokens and nothing paid, delivered later through
     *         {finalizeSale} and {releaseTokens} like any other. Such a position has no refund and
     *         no cooling-off, because the contract never received its payment.
     * @dev Only the owner of the factory. The sale counters and the investor's allowlist limit
     *      move by tokens times the price, as in {buy}.
     * @param investors Investors to register; each must be enabled on the allowlist and have no position.
     * @param tokens Offer tokens bought by each investor.
     * @param refs Identifier of each off-chain record; emitted only.
     */
    function registerOffchainPurchases(address[] calldata investors, uint256[] calldata tokens, bytes32[] calldata refs)
        external
        onlyFactoryOwner
        nonReentrant
    {
        uint256 length = investors.length;
        require(length > 0 && length <= MAX_OFFCHAIN_BATCH, "Invalid batch size");
        require(length == tokens.length && length == refs.length, "Array length mismatch");
        require(saleState == SaleState.Active, "Sale not active");

        uint256 price = pricePerToken;
        uint256 tokensTotal = 0;
        uint256 valueTotal = 0;
        for (uint256 i = 0; i < length; ++i) {
            address investor = investors[i];
            uint256 amount = tokens[i];
            require(investor != address(0), "Invalid investor");
            require(amount > 0, "Token amount is zero");
            BuyerPosition storage position = buyerPositions[investor];
            require(position.tokens == 0, "Position exists");

            uint256 value = amount * price;
            position.tokens = amount;
            tokensTotal += amount;
            valueTotal += value;

            allowlist.consumeAllocation(investor, value);
            emit OffchainPurchaseRegistered(investor, amount, value, refs[i]);
        }

        require(soldTokens + tokensTotal <= totalTokensForSale, "Exceeds allocation");
        require(totalRaised + valueTotal <= hardCap, "Hard cap exceeded");
        soldTokens += tokensTotal;
        totalRaised += valueTotal;
    }

    /**
     * @notice Remove positions recorded with {registerOffchainPurchases}, giving the allowlist limit back.
     *         Allowed while the sale is Active (to correct an entry) or Failed (to free the limit).
     * @param investors Investors whose off-chain position is removed.
     */
    function cancelOffchainPurchases(address[] calldata investors) external onlyFactoryOwner nonReentrant {
        uint256 length = investors.length;
        require(length > 0 && length <= MAX_OFFCHAIN_BATCH, "Invalid batch size");
        require(saleState == SaleState.Active || saleState == SaleState.Failed, "Sale not active or failed");

        uint256 price = pricePerToken;
        uint256 tokensTotal = 0;
        uint256 valueTotal = 0;
        for (uint256 i = 0; i < length; ++i) {
            address investor = investors[i];
            BuyerPosition storage position = buyerPositions[investor];
            uint256 amount = position.tokens;
            require(amount > 0 && position.paid == 0, "No off-chain position");

            uint256 value = amount * price;
            position.tokens = 0;
            tokensTotal += amount;
            valueTotal += value;

            allowlist.restoreAllocation(investor, value);
            emit OffchainPurchaseCancelled(investor, amount, value);
        }

        soldTokens -= tokensTotal;
        totalRaised -= valueTotal;
    }

    /**
     * @notice Recover remaining Offer tokens back to the owner once refunds are enabled.
     * @param to Recipient address.
     * @param amount Amount of Offer tokens to withdraw.
     */
    function withdrawOfferTokens(address to, uint256 amount) external onlyOwner {
        require(to != address(0), "Invalid recipient");
        require(saleState == SaleState.Failed, "Sale not failed");
        offerToken.safeTransfer(to, amount);
    }

    function _convertPaymentToTokens(uint256 paymentAmount) private view returns (uint256) {
        require(paymentAmount % pricePerToken == 0, "Payment must match whole tokens");
        return paymentAmount / pricePerToken;
    }

    /// @dev Sales are BeaconProxies whose beacon is owned by the factory. Returns address(0) for a
    ///      sale that is not behind a beacon, so nobody passes {onlyFactoryOwner} there.
    function _factoryOwner() private view returns (address) {
        address beacon = ERC1967Utils.getBeacon();
        if (beacon == address(0)) {
            return address(0);
        }
        return Ownable(Ownable(beacon).owner()).owner();
    }

    function _hasMetSuccessCriteria() private view returns (bool) {
        return soldTokens * PERCENT_SCALE >= totalTokensForSale * minSuccessPercent;
    }

    function _setSaleState(SaleState newState) private {
        if (saleState == newState) {
            return;
        }
        SaleState previous = saleState;
        saleState = newState;
        emit SaleStateChanged(previous, newState);
    }

    function _releaseTokens(address buyer) private returns (uint256 amount) {
        BuyerPosition storage position = buyerPositions[buyer];
        amount = position.tokens;
        if (amount == 0) {
            return 0;
        }

        position.tokens = 0;
        position.paid = 0;
        position.lastPurchaseAt = 0;

        offerToken.safeTransfer(buyer, amount);
        emit TokensClaimed(buyer, amount);
    }

    function _refundBuyer(address buyer) private returns (uint256 refunded) {
        BuyerPosition storage position = buyerPositions[buyer];
        refunded = position.paid;
        if (refunded == 0) {
            return 0;
        }

        uint256 tokensCancelled = position.tokens;

        position.paid = 0;
        position.tokens = 0;
        position.lastPurchaseAt = 0;

        if (refunded > 0) {
            soldTokens -= tokensCancelled;
            allowlist.restoreAllocation(buyer, refunded);
        }

        totalRaised -= refunded;
        paymentToken.safeTransfer(buyer, refunded);
        emit RefundClaimed(buyer, refunded, tokensCancelled);
    }

    function version() external pure returns (string memory) {
        return "1.2.0";
    }

    /// @dev shrink the gap when adding next updates
    /// Do not add variables after the gap.
    /// Do not reorder existing ones.
    uint256[50] private __gap;
}
