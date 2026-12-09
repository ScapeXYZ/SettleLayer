// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SettleLayerVault} from "../../src/SettleLayerVault.sol";

/// @notice Local fork integration against the published frozen vault; no live transaction is sent.
contract SettleLayerMerchantForkTest is Test {
    address internal constant VAULT_ADDRESS = 0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13;
    address internal constant TOKEN_ADDRESS = 0x456569838f1d43009A91ebA4263147Afd7233483;
    bytes32 internal constant EXPECTED_RUNTIME_HASH =
        0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214;
    uint256 internal constant AGENT_PK = 0xA3E71;
    uint64 internal constant MIN_CLAIM_WINDOW = 15 minutes;

    SettleLayerVault internal vault;
    IERC20 internal token;

    function setUp() public {
        vm.createSelectFork("aevum", 5_224_939);
        vault = SettleLayerVault(VAULT_ADDRESS);
        token = IERC20(TOKEN_ADDRESS);
        assertEq(block.chainid, 44005);
        assertEq(keccak256(VAULT_ADDRESS.code), EXPECTED_RUNTIME_HASH);
        assertEq(address(vault.token()), TOKEN_ADDRESS);
    }

    function test_publishedVaultCheckpointThenEqualCloseRejectedThenHigherCloseSucceeds() public {
        address owner = makeAddr("merchant-fork-owner");
        address agent = vm.addr(AGENT_PK);
        address merchant = makeAddr("merchant-fork-payee");
        uint128 reservation = 20_000;
        deal(TOKEN_ADDRESS, owner, reservation);

        vm.startPrank(owner);
        token.approve(VAULT_ADDRESS, reservation);
        vault.deposit(reservation);
        bytes32 mandateId = vault.createMandate(
            agent, merchant, reservation, reservation, uint64(block.timestamp + 2 days)
        );
        vm.stopPrank();

        vm.prank(agent);
        bytes32 sessionId = vault.openSession(
            owner, mandateId, reservation, uint64(block.timestamp + 1 hours), uint32(MIN_CLAIM_WINDOW)
        );

        bytes memory checkpointSignature = _voucherSignature(sessionId, 10_000);
        vm.prank(merchant);
        vault.redeem(sessionId, 10_000, false, checkpointSignature);
        assertEq(vault.getSession(sessionId).redeemed, 10_000);
        assertEq(vault.getMandate(mandateId).used, reservation);

        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.InvalidVoucher.selector);
        vault.redeem(sessionId, 10_000, true, checkpointSignature);
        assertTrue(vault.getSession(sessionId).status == SettleLayerVault.SessionStatus.Open);

        bytes memory higherSignature = _voucherSignature(sessionId, 14_000);
        vm.prank(merchant);
        vault.redeem(sessionId, 14_000, true, higherSignature);
        assertTrue(vault.getSession(sessionId).status == SettleLayerVault.SessionStatus.Closed);
        assertEq(token.balanceOf(merchant), 14_000);
        assertEq(vault.free(owner), 6_000);
        assertEq(vault.getMandate(mandateId).used, 14_000);
        assertEq(token.balanceOf(VAULT_ADDRESS), 6_000);
    }

    function _voucherSignature(bytes32 sessionId, uint256 cumulativeAmount) private returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_PK, vault.voucherDigest(sessionId, cumulativeAmount));
        return abi.encodePacked(r, s, v);
    }
}
