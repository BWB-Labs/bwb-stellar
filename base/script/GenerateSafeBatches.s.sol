// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20Metadata} from "openzeppelin-contracts/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {OfferTokenSale} from "../src/OfferTokenSale.sol";
import {OfferTokenSaleFactory} from "../src/OfferTokenSaleFactory.sol";
import {OfferSaleAllowlist} from "../src/OfferSaleAllowlist.sol";

/**
 * @title GenerateSafeBatches
 * @notice Writes the Safe Transaction Builder batches of the OfferTokenSale 1.1.0 release into
 *         configs/, from what the chain holds at the forked block. It sends nothing: run it with
 *         --fork-url and --fork-block-number, never with --broadcast.
 *
 *         forge script script/GenerateSafeBatches.s.sol --fork-url $RPC_URL --fork-block-number <block> --sig <entry> <args>
 *
 *         - "upgradePlaceholder(address)" <factory>
 *         - "upgrade(address,address)" <factory> <implementation>
 *         - "paymentTerms(address,address)" <sale> <newPaymentToken>
 *         - "allowlistCaps(address,string)" <allowlist> <buyersFile>, a JSON file { "buyers": [...] }
 *
 *         Each file names, in meta.createdFromSafeAddress, the Safe that must send it.
 */
contract GenerateSafeBatches is Script {
    /// @dev The version the implementation behind the beacon must report. Update it with OfferTokenSale.version().
    string private constant EXPECTED_VERSION = "1.1.0";

    /// @dev 18-decimal units per 6-decimal unit of the same amount in reais.
    uint256 private constant UNIT_SCALE = 1e12;

    /// @dev One centavo in 18 decimals. The app reads a cap below it as already counted in 6 decimals,
    ///      and floors a cap to centavos before converting it.
    uint256 private constant CENTAVO_18_DECIMALS = 1e16;

    uint256 private constant ALLOCATIONS_PER_CALL = 100;

    struct Terms {
        address owner;
        address offerToken;
        string offerSymbol;
        address currentToken;
        address newToken;
        string newSymbol;
        uint256 price;
        uint256 hardCap;
        uint256 scale;
    }

    /// @dev The cap rewrite as it is built: the transactions so far, the setAllocations call being
    ///      filled, and what the description reports.
    struct Rewrite {
        string transactions;
        string buyers;
        string caps;
        string enabled;
        uint256 inCall;
        uint256 rewritten;
        uint256 withConsumed;
    }

    // ------------------------------------------------------------ entry points

    function upgradePlaceholder(address factory) external {
        _write("safe-batch-upgrade-sale-beacon.placeholder.json", upgradePlaceholderBatch(factory));
    }

    function upgrade(address factory, address implementation) external {
        _write("safe-batch-upgrade-sale-beacon.json", upgradeBatch(factory, implementation));
    }

    function paymentTerms(address sale, address newPaymentToken) external {
        _write(
            string.concat("safe-batch-payment-terms-", vm.toString(sale), ".json"),
            paymentTermsBatch(sale, newPaymentToken)
        );
    }

    function allowlistCaps(address allowlist, string calldata buyersFile) external {
        address[] memory buyers = vm.parseJsonAddressArray(vm.readFile(buyersFile), ".buyers");
        _write("safe-batch-allowlist-caps.json", allowlistCapsBatch(allowlist, buyers));
    }

    // ---------------------------------------------------------------- batches

    /// @notice The beacon upgrade before the implementation exists: same batch, zero address, marked.
    function upgradePlaceholderBatch(address factory) public view returns (string memory) {
        return _upgradeBatch(factory, address(0));
    }

    /// @notice The beacon upgrade, sent by the owner of the factory.
    function upgradeBatch(address factory, address implementation) public view returns (string memory) {
        require(implementation != address(0), "Implementation is the zero address");
        require(implementation.code.length > 0, "Implementation is not a contract");
        require(
            keccak256(bytes(OfferTokenSale(implementation).version())) == keccak256(bytes(EXPECTED_VERSION)),
            "Unexpected implementation version"
        );
        return _upgradeBatch(factory, implementation);
    }

    /// @notice updatePaymentTerms on one sale, sent by the owner of the sale: the new token, and the
    ///         price and hard cap restated in the new token's units.
    function paymentTermsBatch(address sale, address newPaymentToken) public view returns (string memory) {
        Terms memory terms = _readTerms(sale, newPaymentToken);
        return _batch(
            string.concat("Payment terms: ", terms.offerSymbol, " sale ", vm.toString(sale), " to ", terms.newSymbol),
            string.concat(_termsSubject(sale, terms), _termsChange(terms)),
            terms.owner,
            _transaction(
                sale,
                "updatePaymentTerms",
                string.concat(
                    _input("newPaymentToken", "address"),
                    ", ",
                    _input("newPricePerToken", "uint256"),
                    ", ",
                    _input("newHardCap", "uint256")
                ),
                _termsValues(terms)
            )
        );
    }

    /// @notice The allowlist caps of the given buyers restated from 18 to 6 decimals, sent by the owner
    ///         of the allowlist. setAllocations is controller-only, so the batch makes the owner a
    ///         controller first and removes it last when it is not one.
    function allowlistCapsBatch(address allowlist, address[] memory buyers) public view returns (string memory) {
        address owner = OfferSaleAllowlist(allowlist).owner();
        bool grant = !OfferSaleAllowlist(allowlist).controllers(owner);

        Rewrite memory rewrite;
        if (grant) {
            rewrite.transactions = _setController(allowlist, owner, true);
        }
        for (uint256 i = 0; i < buyers.length; ++i) {
            _append(rewrite, allowlist, buyers[i]);
            if (rewrite.inCall == ALLOCATIONS_PER_CALL) {
                _closeCall(rewrite, allowlist);
            }
        }
        if (rewrite.inCall > 0) {
            _closeCall(rewrite, allowlist);
        }
        require(rewrite.rewritten > 0, "No cap to rewrite");
        if (grant) {
            rewrite.transactions = _join(rewrite.transactions, _setController(allowlist, owner, false));
        }

        return _batch(
            "Allowlist caps in 6 decimals",
            string.concat(
                "Rewrites ",
                vm.toString(rewrite.rewritten),
                " caps of the allowlist ",
                vm.toString(allowlist),
                " from 18-decimal to 6-decimal units with setAllocations: each maxAllocation as read divided by 10^12 (exact), enabled kept as read, consumed untouched. Entries keeping a consumed amount counted in 18 decimals: ",
                vm.toString(rewrite.withConsumed),
                ". Where it exceeds the new cap, the buyer cannot buy until resetConsumed.",
                grant
                    ? " setAllocations is controller-only and the Safe is not a controller, so the first transaction makes it one and the last removes it."
                    : ""
            ),
            owner,
            rewrite.transactions
        );
    }

    /// @notice The allocation of a buyer. The mapping is private, so it is read from storage (slot 0)
    ///         and checked against what the allowlist reports through its views.
    function readAllocation(address allowlistAddress, address buyer)
        public
        view
        returns (uint256 cap, uint256 consumed, bool enabled)
    {
        uint256 slot = uint256(keccak256(abi.encode(buyer, uint256(0))));
        cap = uint256(vm.load(allowlistAddress, bytes32(slot)));
        consumed = uint256(vm.load(allowlistAddress, bytes32(slot + 1)));
        enabled = uint256(vm.load(allowlistAddress, bytes32(slot + 2))) != 0;

        OfferSaleAllowlist allowlist = OfferSaleAllowlist(allowlistAddress);
        require(
            allowlist.remainingAllocation(buyer) == (enabled && cap > consumed ? cap - consumed : 0)
                && allowlist.canPurchase(buyer, 0) == (enabled && cap >= consumed),
            "Allowlist storage does not match its views"
        );
    }

    // ---------------------------------------------------------------- helpers

    /// @dev What the sale holds, refused unless updatePaymentTerms can still run on it and the price
    ///      and hard cap are exact in the new token's units.
    function _readTerms(address saleAddress, address newPaymentToken) private view returns (Terms memory terms) {
        OfferTokenSale sale = OfferTokenSale(saleAddress);
        OfferTokenSale.SaleState state = sale.saleState();
        require(
            state == OfferTokenSale.SaleState.Preparing || state == OfferTokenSale.SaleState.Active, "Sale not open"
        );
        require(
            sale.soldTokens() == 0 && _readEither(saleAddress, "totalRaised()", "totalBrlaRaised()") == 0,
            "Fundraising started"
        );

        terms.owner = sale.owner();
        terms.offerToken = address(sale.offerToken());
        terms.offerSymbol = IERC20Metadata(terms.offerToken).symbol();
        terms.newToken = newPaymentToken;
        terms.currentToken = address(uint160(_readEither(saleAddress, "paymentToken()", "brlaToken()")));
        require(newPaymentToken != terms.currentToken, "Sale already on the payment token");
        terms.scale = 10 ** (IERC20Metadata(terms.currentToken).decimals() - IERC20Metadata(newPaymentToken).decimals());
        terms.newSymbol = IERC20Metadata(newPaymentToken).symbol();

        terms.price = _readEither(saleAddress, "pricePerToken()", "brlaPerToken()");
        terms.hardCap = sale.hardCap();
        require(terms.price % terms.scale == 0, "Price is not exact in the new token");
        require(terms.hardCap % terms.scale == 0, "Hard cap is not exact in the new token");
    }

    function _termsSubject(address sale, Terms memory terms) private view returns (string memory) {
        return string.concat(
            "Changes the payment terms of the ",
            terms.offerSymbol,
            " sale ",
            vm.toString(sale),
            " (offer token ",
            vm.toString(terms.offerToken),
            ") from ",
            IERC20Metadata(terms.currentToken).symbol(),
            " ",
            vm.toString(terms.currentToken),
            " to ",
            terms.newSymbol,
            " ",
            vm.toString(terms.newToken)
        );
    }

    function _termsValues(Terms memory terms) private pure returns (string memory) {
        return string.concat(
            _value("newPaymentToken", vm.toString(terms.newToken)),
            ", ",
            _value("newPricePerToken", vm.toString(terms.price / terms.scale)),
            ", ",
            _value("newHardCap", vm.toString(terms.hardCap / terms.scale))
        );
    }

    function _termsChange(Terms memory terms) private pure returns (string memory) {
        return string.concat(
            ": pricePerToken ",
            vm.toString(terms.price),
            " -> ",
            vm.toString(terms.price / terms.scale),
            ", hardCap ",
            vm.toString(terms.hardCap),
            " -> ",
            vm.toString(terms.hardCap / terms.scale),
            " (both divided by ",
            vm.toString(terms.scale),
            ", exact). The sale had nothing sold and nothing raised. It reverts unless OfferTokenSale ",
            EXPECTED_VERSION,
            " is behind the beacon and the sale still has nothing sold."
        );
    }

    function _upgradeBatch(address factoryAddress, address implementation) private view returns (string memory) {
        OfferTokenSaleFactory factory = OfferTokenSaleFactory(factoryAddress);
        return _batch(
            string.concat(
                implementation == address(0) ? "PLACEHOLDER, DO NOT SEND: " : "",
                "Upgrade the OfferTokenSale beacon to ",
                EXPECTED_VERSION
            ),
            string.concat(
                implementation == address(0)
                    ? "newImplementation is the zero address, which the beacon refuses. Generate the real batch once the implementation is deployed. It upgrades"
                    : "Upgrades",
                _upgradeSubject(factory),
                implementation == address(0) ? "the new implementation" : vm.toString(implementation),
                " (",
                EXPECTED_VERSION,
                "). Every sale the factory created changes code in this transaction, and the function names of the previous version stop working."
            ),
            factory.owner(),
            _transaction(
                factoryAddress,
                "upgradeImplementation",
                _input("newImplementation", "address"),
                _value("newImplementation", vm.toString(implementation))
            )
        );
    }

    function _upgradeSubject(OfferTokenSaleFactory factory) private view returns (string memory) {
        address current = factory.beacon().implementation();
        return string.concat(
            " the OfferTokenSale beacon ",
            vm.toString(address(factory.beacon())),
            " of the factory ",
            vm.toString(address(factory)),
            " from ",
            vm.toString(current),
            " (",
            OfferTokenSale(current).version(),
            ") to "
        );
    }

    /// @dev Adds the buyer's cap in 6 decimals to the call being filled. Nothing is added for a cap of
    ///      zero, or for one the app already reads as counted in 6 decimals.
    function _append(Rewrite memory rewrite, address allowlist, address buyer) private view {
        (uint256 cap, uint256 consumed, bool enabled) = readAllocation(allowlist, buyer);
        if (cap < CENTAVO_18_DECIMALS) {
            console2.log("skipped, zero or already in 6 decimals:", buyer, cap);
            return;
        }
        require(cap % UNIT_SCALE == 0, string.concat("Cap is not exact in 6 decimals: ", vm.toString(buyer)));
        require(
            cap % CENTAVO_18_DECIMALS == 0,
            string.concat("Cap is not whole centavos, the app would convert it differently: ", vm.toString(buyer))
        );
        string memory newCap = vm.toString(cap / UNIT_SCALE);
        console2.log(
            string.concat(vm.toString(buyer), " cap ", vm.toString(cap), " -> ", newCap),
            enabled ? "enabled, consumed" : "disabled, consumed",
            consumed
        );

        string memory separator = rewrite.inCall == 0 ? "" : ",";
        rewrite.buyers = string.concat(rewrite.buyers, separator, vm.toString(buyer));
        rewrite.caps = string.concat(rewrite.caps, separator, newCap);
        rewrite.enabled = string.concat(rewrite.enabled, separator, enabled ? "true" : "false");
        ++rewrite.inCall;
        ++rewrite.rewritten;
        if (consumed > 0) {
            ++rewrite.withConsumed;
        }
    }

    /// @dev Turns the call being filled into a setAllocations transaction and starts the next one.
    function _closeCall(Rewrite memory rewrite, address allowlist) private pure {
        rewrite.transactions = _join(
            rewrite.transactions,
            _transaction(
                allowlist,
                "setAllocations",
                string.concat(
                    _input("buyers", "address[]"),
                    ", ",
                    _input("maxAllocations", "uint256[]"),
                    ", ",
                    _input("enabled", "bool[]")
                ),
                string.concat(
                    _value("buyers", string.concat("[", rewrite.buyers, "]")),
                    ", ",
                    _value("maxAllocations", string.concat("[", rewrite.caps, "]")),
                    ", ",
                    _value("enabled", string.concat("[", rewrite.enabled, "]"))
                )
            )
        );
        (rewrite.buyers, rewrite.caps, rewrite.enabled, rewrite.inCall) = ("", "", "", 0);
    }

    function _setController(address allowlist, address controller, bool allowed) private pure returns (string memory) {
        return _transaction(
            allowlist,
            "setController",
            string.concat(_input("controller", "address"), ", ", _input("allowed", "bool")),
            string.concat(
                _value("controller", vm.toString(controller)), ", ", _value("allowed", allowed ? "true" : "false")
            )
        );
    }

    /// @dev The file format of configs/safe-batch-set-controllers.json: the builder encodes the
    ///      calldata from contractMethod and contractInputsValues when data is null.
    function _batch(string memory name, string memory description, address sender, string memory transactions)
        private
        view
        returns (string memory)
    {
        _requirePlain(name);
        _requirePlain(description);
        return string.concat(
            '{\n  "version": "1.0",\n  "chainId": "',
            vm.toString(block.chainid),
            '",\n  "createdAt": ',
            vm.toString(block.timestamp * 1000),
            ',\n  "meta": {\n    "name": "',
            name,
            '",\n    "description": "',
            description,
            " Send from the Safe ",
            vm.toString(sender),
            ". Inputs read at block ",
            vm.toString(block.number),
            '.",\n    "createdFromSafeAddress": "',
            vm.toString(sender),
            '"\n  },\n  "transactions": [\n',
            transactions,
            "\n  ]\n}\n"
        );
    }

    /// @dev Token symbols read from the chain end up in the name and description. One that could
    ///      close a JSON string is refused instead of escaped.
    function _requirePlain(string memory text) private pure {
        bytes memory characters = bytes(text);
        for (uint256 i = 0; i < characters.length; ++i) {
            require(
                characters[i] >= 0x20 && characters[i] != '"' && characters[i] != "\\",
                "Unsafe character in a name read from the chain"
            );
        }
    }

    function _transaction(address to, string memory method, string memory inputs, string memory values)
        private
        pure
        returns (string memory)
    {
        return string.concat(
            '    {\n      "to": "',
            vm.toString(to),
            '",\n      "value": "0",\n      "data": null,\n      "contractMethod": {\n        "inputs": [',
            inputs,
            '],\n        "name": "',
            method,
            '",\n        "payable": false\n      },\n      "contractInputsValues": { ',
            values,
            " }\n    }"
        );
    }

    function _input(string memory name, string memory inputType) private pure returns (string memory) {
        return string.concat('{ "name": "', name, '", "type": "', inputType, '" }');
    }

    function _value(string memory name, string memory value) private pure returns (string memory) {
        return string.concat('"', name, '": "', value, '"');
    }

    function _join(string memory transactions, string memory transaction) private pure returns (string memory) {
        return bytes(transactions).length == 0 ? transaction : string.concat(transactions, ",\n", transaction);
    }

    /// @dev Reads a value under its 1.1.0 name, or under the name the previous version gave it.
    function _readEither(address target, string memory current, string memory previous) private view returns (uint256) {
        (bool ok, bytes memory data) = target.staticcall(abi.encodeWithSignature(current));
        if (!ok) {
            (ok, data) = target.staticcall(abi.encodeWithSignature(previous));
        }
        require(ok && data.length == 32, string.concat("Cannot read ", current));
        return abi.decode(data, (uint256));
    }

    function _write(string memory name, string memory json) private {
        string memory path = string.concat("configs/", name);
        vm.writeFile(path, json);
        console2.log("Wrote", path);
    }
}
