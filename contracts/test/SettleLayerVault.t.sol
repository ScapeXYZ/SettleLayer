// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";
import {SettleLayerVault} from "../src/SettleLayerVault.sol";
import {AuthorizedAgentCallback} from "./mocks/AuthorizedAgentCallback.sol";
import {ReentrantToken} from "./mocks/ReentrantToken.sol";

contract SettleLayerVaultTest is Test {
    uint256 internal constant OWNER_PK = 0xA11CE;
    uint256 internal constant AGENT_PK = 0xB0B;
    address internal owner;
    address internal agent;
    address internal merchant = makeAddr("merchant");
    address internal stranger = makeAddr("stranger");
    MockUSD8 internal token;
    SettleLayerVault internal vault;
    bytes32 internal mandateId;
    bytes32 internal sessionId;
    uint32 internal constant MIN_WINDOW = 15 minutes;
    uint32 internal constant MAX_WINDOW = 7 days;
    uint64 internal constant MAX_DURATION = 30 days;

    struct ReentrantFixture {
        ReentrantToken token;
        SettleLayerVault vault;
        bytes32 mandate;
        address agent;
        address merchant;
    }

    function setUp() public {
        owner = vm.addr(OWNER_PK);
        agent = vm.addr(AGENT_PK);
        token = new MockUSD8();
        vault = new SettleLayerVault(IERC20(address(token)), MIN_WINDOW, MAX_WINDOW, MAX_DURATION);
        token.mint(owner, 1_000e6);
        vm.startPrank(owner);
        token.approve(address(vault), type(uint256).max);
        vault.deposit(500e6);
        mandateId = vault.createMandate(agent, merchant, 400e6, 100e6, uint64(block.timestamp + 60 days));
        vm.stopPrank();
        sessionId = _open(100e6, uint64(block.timestamp + 2 days), uint32(MIN_WINDOW));
    }

    function _open(uint128 amount, uint64 serviceEnd, uint32 window) internal returns (bytes32 id) {
        vm.prank(agent);
        id = vault.openSession(owner, mandateId, amount, serviceEnd, window);
    }

    function _sig(bytes32 id, uint256 cumulative, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, vault.voucherDigest(id, cumulative));
        return abi.encodePacked(r, s, v);
    }

    function _redeem(bytes32 id, uint256 cumulative, bool close, uint256 pk) internal {
        bytes memory signature = _sig(id, cumulative, pk);
        vm.prank(merchant);
        vault.redeem(id, cumulative, close, signature);
    }

    function test_constructorConfigurationBounds() public {
        vm.expectRevert(SettleLayerVault.InvalidConfiguration.selector);
        new SettleLayerVault(IERC20(address(token)), MIN_WINDOW - 1, MAX_WINDOW, MAX_DURATION);
        vm.expectRevert(SettleLayerVault.InvalidConfiguration.selector);
        new SettleLayerVault(IERC20(address(token)), MIN_WINDOW, MAX_WINDOW + 1, MAX_DURATION);
        vm.expectRevert(SettleLayerVault.InvalidConfiguration.selector);
        new SettleLayerVault(IERC20(address(token)), MIN_WINDOW, MAX_WINDOW, MAX_DURATION + 1);
        vm.expectRevert(SettleLayerVault.InvalidConfiguration.selector);
        new SettleLayerVault(IERC20(address(token)), MIN_WINDOW, MAX_WINDOW, MIN_WINDOW);
        SettleLayerVault minimalDuration =
            new SettleLayerVault(IERC20(address(token)), MIN_WINDOW, MIN_WINDOW, MIN_WINDOW);
        assertEq(minimalDuration.maxSessionDuration(), MIN_WINDOW);
        vm.expectRevert(SettleLayerVault.ZeroAddress.selector);
        new SettleLayerVault(IERC20(address(0)), MIN_WINDOW, MAX_WINDOW, MAX_DURATION);
    }

    function test_depositWithdrawAndReservedFundsIsolation() public {
        assertEq(vault.free(owner), 400e6);
        assertEq(token.balanceOf(address(vault)), 500e6);
        vm.prank(owner);
        vault.withdraw(400e6);
        assertEq(vault.free(owner), 0);
        vm.prank(owner);
        vm.expectRevert(SettleLayerVault.InsufficientFreeBalance.selector);
        vault.withdraw(1);
        assertEq(token.balanceOf(address(vault)), 100e6);
    }

    function test_freeCollateralIsOwnerSpecific() public {
        address secondOwner = makeAddr("second-owner");
        token.mint(secondOwner, 7e6);
        vm.startPrank(secondOwner);
        token.approve(address(vault), 7e6);
        vault.deposit(7e6);
        vm.stopPrank();
        assertEq(vault.free(secondOwner), 7e6);
        assertEq(vault.free(owner), 400e6);
        vm.prank(secondOwner);
        vm.expectRevert(SettleLayerVault.InsufficientFreeBalance.selector);
        vault.withdraw(8e6);
    }

    function test_ownerAndAgentIsolationAndInternalIds() public {
        bytes32 expectedMandate = keccak256(abi.encode(block.chainid, address(vault), owner, uint256(1)));
        vm.prank(owner);
        bytes32 nextMandate =
            vault.createMandate(agent, merchant, 10e6, 5e6, uint64(block.timestamp + 1 days));
        assertEq(nextMandate, expectedMandate);
        bytes32 expectedSession = keccak256(abi.encode(block.chainid, address(vault), uint256(2)));
        vm.prank(agent);
        bytes32 second =
            vault.openSession(owner, mandateId, 20e6, uint64(block.timestamp + 1 days), MIN_WINDOW);
        assertEq(second, expectedSession);
        assertTrue(second != sessionId);
        vm.prank(stranger);
        vm.expectRevert(SettleLayerVault.NotAgent.selector);
        vault.openSession(owner, mandateId, 1e6, uint64(block.timestamp + 1 days), MIN_WINDOW);
        vm.prank(stranger);
        vm.expectRevert(SettleLayerVault.OwnerMismatch.selector);
        vault.openSession(stranger, mandateId, 1e6, uint64(block.timestamp + 1 days), MIN_WINDOW);
        vm.prank(stranger);
        vm.expectRevert(SettleLayerVault.NotOwner.selector);
        vault.revokeMandate(mandateId);
    }

    function test_sessionIdsUniqueAcrossManyOpensAndNotCallerChosen() public {
        bytes32[32] memory seen;
        seen[0] = sessionId;
        for (uint256 i = 1; i < seen.length; ++i) {
            seen[i] = _open(1e6, uint64(block.timestamp + 1 days), uint32(MIN_WINDOW));
            for (uint256 j; j < i; ++j) {
                assertTrue(seen[i] != seen[j]);
            }
        }
    }

    function test_sessionSnapshotsAgentMerchantAndSurvivesRevocationExpiry() public {
        SettleLayerVault.Session memory s = vault.getSession(sessionId);
        assertEq(s.owner, owner);
        assertEq(s.agent, agent);
        assertEq(s.merchant, merchant);
        vm.prank(owner);
        vault.revokeMandate(mandateId);
        _redeem(sessionId, 5e6, false, AGENT_PK);
        assertEq(token.balanceOf(merchant), 5e6);
    }

    function test_redeemIncrementalAndReplayOutOfOrderRejected() public {
        _redeem(sessionId, 30e6, false, AGENT_PK);
        assertEq(token.balanceOf(merchant), 30e6);
        _redeem(sessionId, 50e6, false, AGENT_PK);
        assertEq(token.balanceOf(merchant), 50e6);
        bytes memory lowerSignature = _sig(sessionId, 30e6, AGENT_PK);
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.InvalidVoucher.selector);
        vault.redeem(sessionId, 30e6, false, lowerSignature);
        bytes memory equalSignature = _sig(sessionId, 50e6, AGENT_PK);
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.InvalidVoucher.selector);
        vault.redeem(sessionId, 50e6, true, equalSignature);
    }

    function test_wrongSignerMerchantAndSessionDomain() public {
        bytes memory wrongSigner = _sig(sessionId, 1e6, OWNER_PK);
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.InvalidSignature.selector);
        vault.redeem(sessionId, 1e6, false, wrongSigner);
        bytes memory validSignature = _sig(sessionId, 1e6, AGENT_PK);
        vm.prank(stranger);
        vm.expectRevert(SettleLayerVault.NotMerchant.selector);
        vault.redeem(sessionId, 1e6, false, validSignature);
        bytes memory wrongSession = _sig(keccak256("other"), 1e6, AGENT_PK);
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.InvalidSignature.selector);
        vault.redeem(sessionId, 1e6, false, wrongSession);
        bytes32 otherSession = _open(10e6, uint64(block.timestamp + 1 days), uint32(MIN_WINDOW));
        bytes memory replayedVoucher = _sig(sessionId, 1e6, AGENT_PK);
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.InvalidSignature.selector);
        vault.redeem(otherSession, 1e6, false, replayedVoucher);
        SettleLayerVault other =
            new SettleLayerVault(IERC20(address(token)), MIN_WINDOW, MAX_WINDOW, MAX_DURATION);
        (uint8 v, bytes32 r, bytes32 ss) = vm.sign(AGENT_PK, other.voucherDigest(sessionId, 1e6));
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.InvalidSignature.selector);
        vault.redeem(sessionId, 1e6, false, abi.encodePacked(r, ss, v));
        bytes memory originalChainSignature = _sig(sessionId, 1e6, AGENT_PK);
        uint256 oldChain = block.chainid;
        vm.chainId(oldChain + 1);
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.InvalidSignature.selector);
        vault.redeem(sessionId, 1e6, false, originalChainSignature);
        vm.chainId(oldChain);
    }

    function test_claimDeadlineInclusiveAndReleaseStrictlyAfter() public {
        SettleLayerVault.Session memory s = vault.getSession(sessionId);
        vm.warp(s.claimDeadline - 1);
        _redeem(sessionId, 1e6, false, AGENT_PK);
        vm.warp(s.claimDeadline);
        _redeem(sessionId, 2e6, false, AGENT_PK);
        vm.prank(stranger);
        vm.expectRevert(SettleLayerVault.ReleaseTooEarly.selector);
        vault.releaseUnused(sessionId);
        vm.warp(s.claimDeadline + 1);
        vm.prank(stranger);
        vault.releaseUnused(sessionId);
        assertEq(vault.free(owner), 400e6 + 98e6);
        vm.prank(stranger);
        vm.expectRevert(SettleLayerVault.SessionClosedAlready.selector);
        vault.releaseUnused(sessionId);
    }

    function test_terminationRequiresRevocationAndShortensOnlyBeforeServiceEnd() public {
        SettleLayerVault.Session memory s = vault.getSession(sessionId);
        vm.prank(owner);
        vm.expectRevert(SettleLayerVault.MandateIsRevoked.selector);
        vault.terminateSession(sessionId);
        vm.prank(owner);
        vault.revokeMandate(mandateId);
        vm.warp(s.serviceEnd - 1 hours);
        uint64 shortened = uint64(block.timestamp + s.claimWindow);
        vm.prank(owner);
        vault.terminateSession(sessionId);
        assertEq(vault.getSession(sessionId).claimDeadline, shortened);
        _redeem(sessionId, 10e6, false, AGENT_PK);
        vm.warp(shortened);
        _redeem(sessionId, 20e6, false, AGENT_PK);
        vm.warp(shortened + 1);
        bytes memory expiredSignature = _sig(sessionId, 30e6, AGENT_PK);
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.ClaimExpired.selector);
        vault.redeem(sessionId, 30e6, false, expiredSignature);
    }

    function test_terminationAtOrAfterServiceEndNoopReverts() public {
        SettleLayerVault.Session memory s = vault.getSession(sessionId);
        vm.prank(owner);
        vault.revokeMandate(mandateId);
        vm.warp(s.serviceEnd);
        vm.prank(owner);
        vm.expectRevert(SettleLayerVault.DeadlineNotShortened.selector);
        vault.terminateSession(sessionId);
        vm.warp(s.serviceEnd + 1);
        vm.prank(owner);
        vm.expectRevert(SettleLayerVault.DeadlineNotShortened.selector);
        vault.terminateSession(sessionId);
    }

    function test_terminationNonOwnerAndReleaseAtBoundary() public {
        SettleLayerVault.Session memory s = vault.getSession(sessionId);
        vm.prank(owner);
        vault.revokeMandate(mandateId);
        vm.prank(stranger);
        vm.expectRevert(SettleLayerVault.NotOwner.selector);
        vault.terminateSession(sessionId);
        vm.warp(s.claimDeadline);
        vm.expectRevert(SettleLayerVault.ReleaseTooEarly.selector);
        vault.releaseUnused(sessionId);
        vm.warp(s.claimDeadline + 1);
        vault.releaseUnused(sessionId);
    }

    function test_merchantCloseForfeitsUnsubmittedHigherVoucherAndIsIrreversible() public {
        bytes memory signedButUnsubmittedHigherVoucher = _sig(sessionId, 80e6, AGENT_PK);
        assertEq(signedButUnsubmittedHigherVoucher.length, 65);
        _redeem(sessionId, 20e6, true, AGENT_PK);
        assertEq(token.balanceOf(merchant), 20e6);
        assertEq(vault.free(owner), 480e6);
        assertEq(vault.getMandate(mandateId).used, 20e6);
        bytes memory laterSignature = _sig(sessionId, 21e6, AGENT_PK);
        vm.prank(merchant);
        vm.expectRevert(SettleLayerVault.SessionClosedAlready.selector);
        vault.redeem(sessionId, 21e6, false, laterSignature);
    }

    function test_openRulesAndMandateRevokedOrExpired() public {
        vm.prank(agent);
        vm.expectRevert(SettleLayerVault.InvalidTiming.selector);
        vault.openSession(owner, mandateId, 1e6, uint64(block.timestamp), MIN_WINDOW);
        vm.prank(agent);
        vm.expectRevert(SettleLayerVault.InvalidTiming.selector);
        vault.openSession(owner, mandateId, 1e6, uint64(block.timestamp + 1 days), uint32(MIN_WINDOW - 1));
        vm.prank(agent);
        vm.expectRevert(SettleLayerVault.InvalidTiming.selector);
        vault.openSession(owner, mandateId, 1e6, uint64(block.timestamp + 1 days), uint32(MAX_WINDOW + 1));
        vm.prank(agent);
        vm.expectRevert(SettleLayerVault.PerSessionCapExceeded.selector);
        vault.openSession(owner, mandateId, 100e6 + 1, uint64(block.timestamp + 1 days), MIN_WINDOW);
        vm.prank(owner);
        vault.revokeMandate(mandateId);
        vm.prank(agent);
        vm.expectRevert(SettleLayerVault.MandateIsRevoked.selector);
        vault.openSession(owner, mandateId, 1e6, uint64(block.timestamp + 1 days), MIN_WINDOW);
    }

    function test_lifetimeMandateLimitIncludesOpenReservationsAndRedeemedValue() public {
        _open(100e6, uint64(block.timestamp + 1 days), MIN_WINDOW);
        _open(100e6, uint64(block.timestamp + 1 days), MIN_WINDOW);
        _open(100e6, uint64(block.timestamp + 1 days), MIN_WINDOW);
        vm.prank(agent);
        vm.expectRevert(SettleLayerVault.MandateLimitExceeded.selector);
        vault.openSession(owner, mandateId, 1, uint64(block.timestamp + 1 days), MIN_WINDOW);
    }

    function test_openBoundsAtMinMaxAndMaxDuration() public {
        bytes32 maxWindowSession = _open(1e6, uint64(block.timestamp + 1 days), uint32(MAX_WINDOW));
        SettleLayerVault.Session memory atMaxWindow = vault.getSession(maxWindowSession);
        assertEq(atMaxWindow.claimWindow, MAX_WINDOW);
        uint64 serviceEnd = uint64(block.timestamp + MAX_DURATION - MIN_WINDOW);
        bytes32 durationEdge = _open(1e6, serviceEnd, uint32(MIN_WINDOW));
        assertEq(vault.getSession(durationEdge).claimDeadline, uint64(block.timestamp + MAX_DURATION));
        vm.prank(agent);
        vm.expectRevert(SettleLayerVault.InvalidTiming.selector);
        vault.openSession(owner, mandateId, 1e6, uint64(block.timestamp + MAX_DURATION), MIN_WINDOW);
    }

    function test_expiredMandateBlocksNewSessionsButExistingRemainClaimable() public {
        vm.prank(owner);
        bytes32 shortMandate =
            vault.createMandate(agent, merchant, 20e6, 10e6, uint64(block.timestamp + 1 hours));
        vm.prank(agent);
        bytes32 activeSession = vault.openSession(
            owner, shortMandate, 10e6, uint64(block.timestamp + 2 days), uint32(MIN_WINDOW)
        );
        uint64 expiry = vault.getMandate(shortMandate).expiresAt;
        vm.warp(expiry);
        vm.prank(agent);
        vm.expectRevert(SettleLayerVault.MandateExpired.selector);
        vault.openSession(owner, shortMandate, 1e6, uint64(block.timestamp + 1 days), MIN_WINDOW);
        vm.warp(block.timestamp + 1);
        _redeem(activeSession, 1e6, false, AGENT_PK);
    }

    function testFuzz_cumulativeSettlementAndConservation(uint128 maxAmount, uint128 first, uint128 second)
        public
    {
        maxAmount = uint128(bound(maxAmount, 1, 100e6));
        first = uint128(bound(first, 1, maxAmount));
        second = uint128(bound(second, first, maxAmount));
        bytes32 id = _open(maxAmount, uint64(block.timestamp + 2 days), uint32(MIN_WINDOW));
        _redeem(id, first, false, AGENT_PK);
        if (second > first) _redeem(id, second, false, AGENT_PK);
        SettleLayerVault.Session memory s = vault.getSession(id);
        assertEq(s.redeemed, second);
        assertEq(token.balanceOf(merchant), second);
        assertEq(uint256(s.maxAmount) - s.redeemed + s.redeemed, s.maxAmount);
    }

    function testFuzz_openSessionTimingBounds(uint32 windowOffset, uint64 serviceOffset) public {
        uint32 window = uint32(bound(windowOffset, MIN_WINDOW, MAX_WINDOW));
        uint64 service = uint64(bound(serviceOffset, 1, 20 days));
        vm.prank(agent);
        bytes32 id = vault.openSession(owner, mandateId, 1e6, uint64(block.timestamp + service), window);
        SettleLayerVault.Session memory s = vault.getSession(id);
        assertLe(s.claimDeadline - block.timestamp, MAX_DURATION);
        assertGe(s.claimDeadline, s.serviceEnd);
    }

    function test_reentrantCallbacksBlockedForDepositAndOpenSession() public {
        ReentrantFixture memory f = _newReentrantFixture();

        // transferFrom callback: nested deposit is rejected; the outer deposit is fully accounted.
        f.token.configure(address(f.vault), abi.encodeCall(f.vault.deposit, (1)), true);
        f.vault.deposit(10);
        _assertCallbackRejected(f.token, ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(f.vault.free(address(this)), 10);
        assertEq(f.token.balanceOf(address(f.vault)), 10);

        // openSession has no token transfer itself; attempt it from a transferFrom callback.
        bytes memory openCall = abi.encodeCall(
            f.vault.openSession,
            (address(this), f.mandate, uint128(5), uint64(block.timestamp + 1 hours), uint32(MIN_WINDOW))
        );
        f.token.configure(address(f.vault), openCall, true);
        f.vault.deposit(1);
        _assertCallbackRejected(f.token, SettleLayerVault.NotAgent.selector);
        assertEq(f.vault.free(address(this)), 11);
        assertEq(f.vault.getMandate(f.mandate).used, 0);
        assertEq(f.token.balanceOf(address(f.vault)), 11);
    }

    function test_reentrantCallbacksBlockedForWithdrawalAndReleaseUnused() public {
        ReentrantFixture memory f = _newReentrantFixture();
        f.vault.deposit(10);
        bytes32 id = _openFixtureSession(f, 5);

        // transfer callback: nested withdrawal is rejected while the outer withdrawal is active.
        f.token.configure(address(f.vault), abi.encodeCall(f.vault.withdraw, (1)), true);
        f.vault.withdraw(1);
        _assertReentrantCallbackRejected(f.token);
        assertEq(f.vault.free(address(this)), 4);
        assertEq(f.token.balanceOf(address(this)), 91);
        assertEq(f.token.balanceOf(address(f.vault)), 9);

        SettleLayerVault.Session memory s = f.vault.getSession(id);
        vm.warp(uint256(s.claimDeadline) + 1);

        // releaseUnused has no token transfer itself; attempt it from a transfer callback.
        f.token.configure(address(f.vault), abi.encodeCall(f.vault.releaseUnused, (id)), true);
        f.vault.withdraw(1);
        _assertReentrantCallbackRejected(f.token);
        assertEq(f.vault.free(address(this)), 3);
        assertTrue(f.vault.getSession(id).status == SettleLayerVault.SessionStatus.Open);
        assertEq(f.vault.getMandate(f.mandate).used, 5);
        assertEq(f.token.balanceOf(address(f.vault)), 8);
    }

    function test_reentrantCallbacksBlockedForPartialAndClosingRedemption() public {
        ReentrantFixture memory f = _newReentrantFixture();
        f.vault.deposit(10);
        bytes32 id = _openFixtureSession(f, 5);

        // transfer callback: nested partial redemption is rejected; only the outer payment is credited.
        bytes memory nestedPartial = _sigFor(f.vault, id, 2, AGENT_PK);
        bytes memory outerPartial = _sigFor(f.vault, id, 1, AGENT_PK);
        f.token
            .configure(
                address(f.vault), abi.encodeCall(f.vault.redeem, (id, uint256(2), false, nestedPartial)), true
            );
        vm.prank(f.merchant);
        f.vault.redeem(id, 1, false, outerPartial);
        _assertReentrantCallbackRejected(f.token);
        assertEq(f.token.balanceOf(f.merchant), 1);
        assertEq(f.vault.getSession(id).redeemed, 1);
        assertTrue(f.vault.getSession(id).status == SettleLayerVault.SessionStatus.Open);
        assertEq(f.vault.free(address(this)), 5);
        assertEq(f.vault.getMandate(f.mandate).used, 5);
        assertEq(f.token.balanceOf(address(f.vault)), 9);

        // transfer callback: close=true redemption rejects a nested redemption before a second payment.
        bytes memory nestedClose = _sigFor(f.vault, id, 3, AGENT_PK);
        bytes memory outerClose = _sigFor(f.vault, id, 2, AGENT_PK);
        f.token
            .configure(
                address(f.vault), abi.encodeCall(f.vault.redeem, (id, uint256(3), true, nestedClose)), true
            );
        vm.prank(f.merchant);
        f.vault.redeem(id, 2, true, outerClose);
        _assertReentrantCallbackRejected(f.token);
        assertEq(f.token.balanceOf(f.merchant), 2);
        assertEq(f.vault.getSession(id).redeemed, 2);
        assertTrue(f.vault.getSession(id).status == SettleLayerVault.SessionStatus.Closed);
        assertEq(f.vault.free(address(this)), 8);
        assertEq(f.vault.getMandate(f.mandate).used, 2);
        assertEq(f.token.balanceOf(address(f.vault)), 8);
    }

    function test_authorizedAgentCanOpenSessionDuringWithdrawalCallback() public {
        (
            ReentrantToken callbackToken,
            SettleLayerVault callbackVault,
            AuthorizedAgentCallback callbackAgent,
            bytes32 callbackMandate
        ) = _newAuthorizedCallbackFixture();
        callbackVault.deposit(30);

        assertEq(callbackVault.free(address(this)), 30);
        assertEq(callbackVault.getMandate(callbackMandate).used, 0);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 30);

        callbackToken.configure(
            address(callbackAgent),
            abi.encodeCall(
                callbackAgent.openSessionDuringCallback,
                (
                    address(this),
                    callbackMandate,
                    uint128(5),
                    uint64(block.timestamp + 1 hours),
                    uint32(MIN_WINDOW)
                )
            ),
            true
        );
        callbackVault.withdraw(1);

        bytes32 nestedId = callbackAgent.lastOpenedSession();
        assertTrue(callbackToken.callbackSucceeded());
        assertEq(callbackToken.callbackRevertSelector(), bytes4(0));
        assertEq(callbackVault.free(address(this)), 24);
        assertEq(callbackVault.getMandate(callbackMandate).used, 5);
        assertTrue(callbackVault.getSession(nestedId).status == SettleLayerVault.SessionStatus.Open);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 29);
        assertEq(callbackVault.free(address(this)) + callbackVault.getSession(nestedId).maxAmount, 29);
    }

    function test_authorizedAgentOpenSessionRevertDuringWithdrawalPreservesAccounting() public {
        (
            ReentrantToken callbackToken,
            SettleLayerVault callbackVault,
            AuthorizedAgentCallback callbackAgent,
            bytes32 callbackMandate
        ) = _newAuthorizedCallbackFixture();
        callbackVault.deposit(1);
        callbackToken.configure(
            address(callbackAgent),
            abi.encodeCall(
                callbackAgent.openSessionDuringCallback,
                (
                    address(this),
                    callbackMandate,
                    uint128(5),
                    uint64(block.timestamp + 1 hours),
                    uint32(MIN_WINDOW)
                )
            ),
            true
        );

        callbackVault.withdraw(1);

        assertFalse(callbackToken.callbackSucceeded());
        assertEq(callbackToken.callbackRevertSelector(), SettleLayerVault.InsufficientFreeBalance.selector);
        assertEq(callbackVault.free(address(this)), 0);
        assertEq(callbackVault.getMandate(callbackMandate).used, 0);
        assertEq(callbackVault.sessionCounter(), 0);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 0);
    }

    function test_authorizedAgentCanOpenSessionDuringPartialRedemptionCallback() public {
        (
            ReentrantToken callbackToken,
            SettleLayerVault callbackVault,
            AuthorizedAgentCallback callbackAgent,
            bytes32 callbackMandate,
            bytes32 outerMandate,
            bytes32 outerId,
            address outerMerchant
        ) = _newAuthorizedCallbackRedemptionFixture(30);

        assertEq(callbackVault.free(address(this)), 25);
        assertEq(callbackVault.getMandate(outerMandate).used, 5);
        assertEq(callbackVault.getMandate(callbackMandate).used, 0);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 30);

        callbackToken.configure(
            address(callbackAgent),
            abi.encodeCall(
                callbackAgent.openSessionDuringCallback,
                (
                    address(this),
                    callbackMandate,
                    uint128(5),
                    uint64(block.timestamp + 1 hours),
                    uint32(MIN_WINDOW)
                )
            ),
            true
        );
        bytes memory signature = _sigFor(callbackVault, outerId, 1, AGENT_PK);
        vm.prank(outerMerchant);
        callbackVault.redeem(outerId, 1, false, signature);

        bytes32 nestedId = callbackAgent.lastOpenedSession();
        assertTrue(callbackToken.callbackSucceeded());
        assertEq(callbackToken.callbackRevertSelector(), bytes4(0));
        assertEq(callbackVault.free(address(this)), 20);
        assertEq(callbackVault.getMandate(outerMandate).used, 5);
        assertEq(callbackVault.getMandate(callbackMandate).used, 5);
        assertEq(callbackVault.getSession(outerId).redeemed, 1);
        assertTrue(callbackVault.getSession(outerId).status == SettleLayerVault.SessionStatus.Open);
        assertTrue(callbackVault.getSession(nestedId).status == SettleLayerVault.SessionStatus.Open);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 29);
        assertEq(
            callbackVault.free(address(this)) + (5 - callbackVault.getSession(outerId).redeemed)
                + callbackVault.getSession(nestedId).maxAmount,
            29
        );
    }

    function test_authorizedAgentOpenSessionRevertDuringPartialRedemptionPreservesAccounting() public {
        (
            ReentrantToken callbackToken,
            SettleLayerVault callbackVault,
            AuthorizedAgentCallback callbackAgent,
            bytes32 callbackMandate,
            bytes32 outerMandate,
            bytes32 outerId,
            address outerMerchant
        ) = _newAuthorizedCallbackRedemptionFixture(5);
        callbackToken.configure(
            address(callbackAgent),
            abi.encodeCall(
                callbackAgent.openSessionDuringCallback,
                (
                    address(this),
                    callbackMandate,
                    uint128(5),
                    uint64(block.timestamp + 1 hours),
                    uint32(MIN_WINDOW)
                )
            ),
            true
        );
        bytes memory signature = _sigFor(callbackVault, outerId, 1, AGENT_PK);
        vm.prank(outerMerchant);
        callbackVault.redeem(outerId, 1, false, signature);

        assertFalse(callbackToken.callbackSucceeded());
        assertEq(callbackToken.callbackRevertSelector(), SettleLayerVault.InsufficientFreeBalance.selector);
        assertEq(callbackVault.free(address(this)), 0);
        assertEq(callbackVault.getMandate(outerMandate).used, 5);
        assertEq(callbackVault.getMandate(callbackMandate).used, 0);
        assertEq(callbackVault.getSession(outerId).redeemed, 1);
        assertTrue(callbackVault.getSession(outerId).status == SettleLayerVault.SessionStatus.Open);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 4);
        assertEq(callbackVault.free(address(this)) + (5 - callbackVault.getSession(outerId).redeemed), 4);
    }

    function test_authorizedAgentCanOpenSessionDuringClosingRedemptionCallback() public {
        (
            ReentrantToken callbackToken,
            SettleLayerVault callbackVault,
            AuthorizedAgentCallback callbackAgent,
            bytes32 callbackMandate,
            bytes32 outerMandate,
            bytes32 outerId,
            address outerMerchant
        ) = _newAuthorizedCallbackRedemptionFixture(30);

        assertEq(callbackVault.free(address(this)), 25);
        assertEq(callbackVault.getMandate(outerMandate).used, 5);
        assertEq(callbackVault.getMandate(callbackMandate).used, 0);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 30);

        callbackToken.configure(
            address(callbackAgent),
            abi.encodeCall(
                callbackAgent.openSessionDuringCallback,
                (
                    address(this),
                    callbackMandate,
                    uint128(5),
                    uint64(block.timestamp + 1 hours),
                    uint32(MIN_WINDOW)
                )
            ),
            true
        );
        bytes memory signature = _sigFor(callbackVault, outerId, 1, AGENT_PK);
        vm.prank(outerMerchant);
        callbackVault.redeem(outerId, 1, true, signature);

        bytes32 nestedId = callbackAgent.lastOpenedSession();
        assertTrue(callbackToken.callbackSucceeded());
        assertEq(callbackToken.callbackRevertSelector(), bytes4(0));
        assertEq(callbackVault.free(address(this)), 24);
        assertEq(callbackVault.getMandate(outerMandate).used, 1);
        assertEq(callbackVault.getMandate(callbackMandate).used, 5);
        assertEq(callbackVault.getSession(outerId).redeemed, 1);
        assertTrue(callbackVault.getSession(outerId).status == SettleLayerVault.SessionStatus.Closed);
        assertTrue(callbackVault.getSession(nestedId).status == SettleLayerVault.SessionStatus.Open);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 29);
        assertEq(callbackVault.free(address(this)) + callbackVault.getSession(nestedId).maxAmount, 29);
    }

    function test_authorizedAgentOpenSessionRevertDuringClosingRedemptionPreservesAccounting() public {
        (
            ReentrantToken callbackToken,
            SettleLayerVault callbackVault,
            AuthorizedAgentCallback callbackAgent,
            bytes32 callbackMandate,
            bytes32 outerMandate,
            bytes32 outerId,
            address outerMerchant
        ) = _newAuthorizedCallbackRedemptionFixture(5);
        callbackToken.configure(
            address(callbackAgent),
            abi.encodeCall(
                callbackAgent.openSessionDuringCallback,
                (
                    address(this),
                    callbackMandate,
                    uint128(5),
                    uint64(block.timestamp + 1 hours),
                    uint32(MIN_WINDOW)
                )
            ),
            true
        );
        bytes memory signature = _sigFor(callbackVault, outerId, 1, AGENT_PK);
        vm.prank(outerMerchant);
        callbackVault.redeem(outerId, 1, true, signature);

        assertFalse(callbackToken.callbackSucceeded());
        assertEq(callbackToken.callbackRevertSelector(), SettleLayerVault.InsufficientFreeBalance.selector);
        assertEq(callbackVault.free(address(this)), 4);
        assertEq(callbackVault.getMandate(outerMandate).used, 1);
        assertEq(callbackVault.getMandate(callbackMandate).used, 0);
        assertEq(callbackVault.getSession(outerId).redeemed, 1);
        assertTrue(callbackVault.getSession(outerId).status == SettleLayerVault.SessionStatus.Closed);
        assertEq(callbackToken.balanceOf(address(callbackVault)), 4);
        assertEq(callbackVault.free(address(this)), callbackToken.balanceOf(address(callbackVault)));
    }

    function _newAuthorizedCallbackFixture()
        internal
        returns (
            ReentrantToken callbackToken,
            SettleLayerVault callbackVault,
            AuthorizedAgentCallback callbackAgent,
            bytes32 callbackMandate
        )
    {
        callbackToken = new ReentrantToken();
        callbackVault =
            new SettleLayerVault(IERC20(address(callbackToken)), MIN_WINDOW, MAX_WINDOW, MAX_DURATION);
        callbackAgent = new AuthorizedAgentCallback(callbackVault);
        callbackToken.mint(address(this), 100);
        callbackToken.approve(address(callbackVault), 100);
        callbackMandate = callbackVault.createMandate(
            address(callbackAgent), makeAddr("callback-merchant"), 20, 10, uint64(block.timestamp + 10 days)
        );
    }

    function _newAuthorizedCallbackRedemptionFixture(uint256 depositAmount)
        internal
        returns (
            ReentrantToken callbackToken,
            SettleLayerVault callbackVault,
            AuthorizedAgentCallback callbackAgent,
            bytes32 callbackMandate,
            bytes32 outerMandate,
            bytes32 outerId,
            address outerMerchant
        )
    {
        (callbackToken, callbackVault, callbackAgent, callbackMandate) = _newAuthorizedCallbackFixture();
        outerMerchant = makeAddr("outer-merchant");
        outerMandate = callbackVault.createMandate(
            vm.addr(AGENT_PK), outerMerchant, 10, 5, uint64(block.timestamp + 10 days)
        );
        callbackVault.deposit(depositAmount);
        vm.prank(vm.addr(AGENT_PK));
        outerId = callbackVault.openSession(
            address(this), outerMandate, 5, uint64(block.timestamp + 1 hours), MIN_WINDOW
        );
    }

    function _newReentrantFixture() internal returns (ReentrantFixture memory f) {
        f.token = new ReentrantToken();
        f.vault = new SettleLayerVault(IERC20(address(f.token)), MIN_WINDOW, MAX_WINDOW, MAX_DURATION);
        f.token.mint(address(this), 100);
        f.token.approve(address(f.vault), 100);
        f.agent = vm.addr(AGENT_PK);
        f.merchant = makeAddr("reentrant-merchant");
        f.mandate = f.vault.createMandate(f.agent, f.merchant, 20, 10, uint64(block.timestamp + 10 days));
    }

    function _openFixtureSession(ReentrantFixture memory f, uint128 amount) internal returns (bytes32 id) {
        vm.prank(f.agent);
        id = f.vault
            .openSession(
                address(this), f.mandate, amount, uint64(block.timestamp + 1 hours), uint32(MIN_WINDOW)
            );
    }

    function _assertReentrantCallbackRejected(ReentrantToken rt) internal view {
        _assertCallbackRejected(rt, ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
    }

    function _assertCallbackRejected(ReentrantToken rt, bytes4 expectedSelector) internal view {
        assertFalse(rt.callbackSucceeded());
        assertEq(rt.callbackRevertSelector(), expectedSelector);
    }

    function _sigFor(SettleLayerVault target, bytes32 id, uint256 cumulative, uint256 pk)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, target.voucherDigest(id, cumulative));
        return abi.encodePacked(r, s, v);
    }
}
