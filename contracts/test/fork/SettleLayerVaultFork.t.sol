// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SettleLayerVault} from "../../src/SettleLayerVault.sol";

/// @notice Fork integration against live Aevum state; all calls are simulated and never broadcast.
/// @dev `deal` provisions tUSD8 balances in this local fork only; it does not submit a chain transaction.
contract SettleLayerVaultForkTest is Test {
    IERC20Metadata internal constant TUSD8 = IERC20Metadata(0x456569838f1d43009A91ebA4263147Afd7233483);
    uint64 internal constant MIN_WINDOW = 15 minutes;
    uint32 internal constant MIN_WINDOW_32 = 15 minutes;
    uint64 internal constant MAX_WINDOW = 7 days;
    uint64 internal constant MAX_DURATION = 30 days;
    uint256 internal constant AGENT_PK = 0xA3E71;

    struct ForkContext {
        SettleLayerVault vault;
        address owner;
        address agent;
        address merchant;
        bytes32 mandateId;
        bytes32 sessionId;
    }

    function test_aevumTusd8DepositMandateRedeemCloseAndWithdraw() public {
        assertEq(block.chainid, 44005, "must execute on Aevum fork");
        assertGt(address(TUSD8).code.length, 0, "tUSD8 contract code missing");
        assertEq(TUSD8.decimals(), 6, "unexpected tUSD8 decimals");

        ForkContext memory c = _fundAndOpenSession();
        bytes32 digest = c.vault.voucherDigest(c.sessionId, 20e6);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_PK, digest);
        bytes memory signature = abi.encodePacked(r, s, v);
        vm.prank(c.merchant);
        c.vault.redeem(c.sessionId, 20e6, true, signature);

        assertEq(TUSD8.balanceOf(c.merchant), 20e6, "merchant increment incorrect");
        assertEq(c.vault.free(c.owner), 80e6, "unused session collateral not released");
        assertEq(c.vault.getMandate(c.mandateId).used, 20e6, "mandate used accounting incorrect");
        assertEq(TUSD8.balanceOf(address(c.vault)), 80e6, "vault balance after settlement incorrect");

        vm.prank(c.owner);
        c.vault.withdraw(80e6);
        assertEq(TUSD8.balanceOf(c.owner), 80e6, "owner withdrawal incorrect");
        assertEq(TUSD8.balanceOf(c.merchant), 20e6, "merchant final balance incorrect");
        assertEq(TUSD8.balanceOf(address(c.vault)), 0, "vault should be empty after withdrawal");
        assertEq(
            TUSD8.balanceOf(c.owner) + TUSD8.balanceOf(c.merchant) + TUSD8.balanceOf(address(c.vault)),
            100e6,
            "final token accounting mismatch"
        );
    }

    function _fundAndOpenSession() private returns (ForkContext memory c) {
        c.owner = makeAddr("settlelayer-fork-owner");
        c.agent = vm.addr(AGENT_PK);
        c.merchant = makeAddr("settlelayer-fork-merchant");
        uint256 initial = 100e6;

        // Fork-only storage provisioning for a simulated account; no source-chain balance is changed.
        deal(address(TUSD8), c.owner, initial);
        c.vault = new SettleLayerVault(IERC20(address(TUSD8)), MIN_WINDOW, MAX_WINDOW, MAX_DURATION);
        vm.startPrank(c.owner);
        TUSD8.approve(address(c.vault), initial);
        uint256 ownerBefore = TUSD8.balanceOf(c.owner);
        uint256 vaultBefore = TUSD8.balanceOf(address(c.vault));
        c.vault.deposit(initial);
        vm.stopPrank();
        assertEq(ownerBefore - TUSD8.balanceOf(c.owner), initial, "owner transfer mismatch");
        assertEq(TUSD8.balanceOf(address(c.vault)) - vaultBefore, initial, "deposit not exact");
        assertEq(c.vault.free(c.owner), initial, "free balance not credited exactly");

        vm.prank(c.owner);
        c.mandateId = c.vault
            .createMandate(
                c.agent, c.merchant, uint128(80e6), uint128(50e6), uint64(block.timestamp + 3 days)
            );
        vm.prank(c.agent);
        c.sessionId = c.vault
            .openSession(c.owner, c.mandateId, uint128(50e6), uint64(block.timestamp + 1 days), MIN_WINDOW_32);
    }
}
