// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";
import {TokenDistributorByHoldingsFactory} from "../src/TokenDistributorByHoldingsFactory.sol";
import {TokenDistributorByHoldings} from "../src/TokenDistributorByHoldings.sol";

/**
 * @title CreateAndRunTokenDistributorByHoldings
 * @notice Deploys a TokenDistributorByHoldings via its factory, funds it with the payment token, and executes a distribution.
 */
contract CreateAndRunTokenDistributorByHoldings is Script {
    /**
     * @notice Reads configuration from env vars, deploys a distributor, funds it, and runs a proportional distribution.
     */
    function run() external {
        address factoryAddress = vm.envAddress("TOKEN_DISTRIBUTOR_BY_HOLDINGS_FACTORY_ADDRESS");
        address paymentTokenAddress = vm.envAddress("PAYMENT_TOKEN_ADDRESS");
        address offerTokenAddress = vm.envAddress("OFFER_TOKEN_ADDRESS");
        address ownerAddress = vm.envAddress("DEPLOYER_ADDRESS");
        uint256 totalPayment = vm.envUint("BRLA_DISTRIBUTION_TOTAL");
        string memory holdersJson = vm.envString("HOLDERS_JSON");
        address[] memory holders = abi.decode(vm.parseJson(holdersJson), (address[]));
        require(holders.length > 0, "Holders required");

        TokenDistributorByHoldingsFactory factory = TokenDistributorByHoldingsFactory(factoryAddress);
        IERC20 token = IERC20(paymentTokenAddress);

        uint256[] memory balancesBefore = new uint256[](holders.length);
        for (uint256 i = 0; i < holders.length; ++i) {
            balancesBefore[i] = token.balanceOf(holders[i]);
        }

        vm.startBroadcast();
        address distributorAddress = factory.createDistributor(ownerAddress, paymentTokenAddress, offerTokenAddress);
        console2.log("TokenDistributorByHoldings deployed at:", distributorAddress);

        token.approve(distributorAddress, totalPayment);
        console2.log("Funded distributor with", totalPayment, "base units");

        TokenDistributorByHoldings distributor = TokenDistributorByHoldings(distributorAddress);
        distributor.distribute(msg.sender, totalPayment);
        distributor.claimMany(holders);
        vm.stopBroadcast();

        bool equalShares = true;
        uint256 referenceShare = 0;

        for (uint256 i = 0; i < holders.length; ++i) {
            uint256 afterBalance = token.balanceOf(holders[i]);
            uint256 distributed = afterBalance - balancesBefore[i];
            console2.log("Holder", holders[i]);
            console2.log("Distributed payment token (base units)", distributed);
            if (i == 0) {
                referenceShare = distributed;
            } else if (distributed != referenceShare) {
                equalShares = false;
            }
        }

        console2.log("Equal distribution across holders:", equalShares);
    }
}
