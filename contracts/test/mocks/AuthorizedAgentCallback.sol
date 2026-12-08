// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SettleLayerVault} from "../../src/SettleLayerVault.sol";

/// @dev Test-only authorized agent contract that opens a session when called by the token callback.
contract AuthorizedAgentCallback {
    SettleLayerVault public immutable vault;
    bytes32 public lastOpenedSession;

    constructor(SettleLayerVault vault_) {
        vault = vault_;
    }

    function openSessionDuringCallback(
        address owner,
        bytes32 mandateId,
        uint128 maxAmount,
        uint64 serviceEnd,
        uint32 claimWindow
    ) external returns (bytes32 sessionId) {
        sessionId = vault.openSession(owner, mandateId, maxAmount, serviceEnd, claimWindow);
        lastOpenedSession = sessionId;
    }
}
