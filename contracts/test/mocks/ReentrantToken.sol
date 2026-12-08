// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Test-only callback token used to attempt a nested vault call during transferFrom.
contract ReentrantToken is ERC20 {
    address public callbackTarget;
    bytes public callbackData;
    bool public callbackEnabled;
    bool public callbackSucceeded;
    bytes4 public callbackRevertSelector;

    constructor() ERC20("Callback Token", "CALL") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function configure(address target, bytes calldata data, bool enabled) external {
        callbackTarget = target;
        callbackData = data;
        callbackEnabled = enabled;
        callbackSucceeded = false;
        callbackRevertSelector = bytes4(0);
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (callbackEnabled && from != address(0)) {
            bytes memory result;
            (callbackSucceeded, result) = callbackTarget.call(callbackData);
            if (!callbackSucceeded && result.length >= 4) {
                bytes4 selector;
                assembly ("memory-safe") {
                    selector := mload(add(result, 0x20))
                }
                callbackRevertSelector = selector;
            }
        }
    }
}
