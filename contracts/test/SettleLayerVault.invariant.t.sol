// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";
import {SettleLayerVault} from "../src/SettleLayerVault.sol";

/// @dev Stateful adversarial driver with independently maintained accounting ledgers.
contract VaultHandler is Test {
    uint8 public constant DEPOSIT = 1;
    uint8 public constant WITHDRAW = 2;
    uint8 public constant CREATE_MANDATE = 3;
    uint8 public constant OPEN_SESSION = 4;
    uint8 public constant REVOKE_MANDATE = 5;
    uint8 public constant REDEEM_PARTIAL = 6;
    uint8 public constant REDEEM_CLOSE = 7;
    uint8 public constant TERMINATE = 8;
    uint8 public constant RELEASE = 9;
    uint8 public constant UNAUTHORIZED_WITHDRAW = 10;
    uint8 public constant UNAUTHORIZED_REVOKE = 11;
    uint8 public constant UNAUTHORIZED_OPEN = 12;
    uint8 public constant UNAUTHORIZED_REDEEM = 13;
    uint8 public constant UNAUTHORIZED_TERMINATE = 14;

    uint256 private constant OWNER_PK_0 = 0xCAFE;
    uint256 private constant OWNER_PK_1 = 0xCAFF;
    uint256 private constant OWNER_PK_2 = 0xCB00;
    uint256 private constant AGENT_PK_0 = 0xA11CE;
    uint256 private constant AGENT_PK_1 = 0xB0B;
    uint256 private constant AGENT_PK_2 = 0xD00D;
    uint256 private constant INITIAL_OWNER_TOKENS = 1e24;
    uint256 private constant INITIAL_DEPOSIT = 1e22;
    uint128 private constant MANDATE_LIMIT = 1e20;
    uint128 private constant PER_SESSION_CAP = 1e19;
    uint64 private constant MIN_WINDOW = 15 minutes;
    uint32 private constant MIN_WINDOW_32 = 15 minutes;
    uint64 private constant MAX_WINDOW = 7 days;
    uint64 private constant MAX_DURATION = 30 days;

    MockUSD8 public immutable token;
    SettleLayerVault public immutable vault;
    address[3] public owners;
    address[3] public agents;
    address[2] public merchants;
    address public immutable outsider;

    struct MandateGhost {
        bytes32 id;
        uint8 ownerIndex;
        uint8 agentIndex;
        uint8 merchantIndex;
        bool createdAfterRevocation;
    }

    struct SessionGhost {
        bytes32 mandateId;
        uint128 maxAmount;
        uint128 redeemed;
        uint128 released;
        uint64 deadlineAtOpen;
        uint64 currentDeadline;
        uint8 ownerIndex;
        uint8 agentIndex;
        uint8 merchantIndex;
        bool closed;
        bool terminated;
    }

    MandateGhost[] private _mandates;
    bytes32[] public sessionIds;
    mapping(bytes32 mandateId => uint128 amount) public ghostMandateUsed;
    mapping(bytes32 sessionId => SessionGhost) public ghostSessions;
    mapping(address owner => uint256 amount) public ghostFree;
    mapping(address owner => uint256 amount) public ghostOwnerWallet;
    mapping(address merchant => uint256 amount) public ghostMerchantPaid;
    mapping(uint8 action => uint256 count) public successful;
    mapping(uint8 action => uint256 count) public expectedRejections;
    mapping(uint8 action => uint256 count) public unexpectedFailures;
    uint256 public ghostDeposited;
    uint256 public ghostWithdrawn;
    uint256 public ghostPaid;
    bool public trackingOutcomes;

    error UnexpectedVaultFailure(uint8 action, bytes4 selector);

    constructor() {
        token = new MockUSD8();
        vault = new SettleLayerVault(IERC20(address(token)), MIN_WINDOW, MAX_WINDOW, MAX_DURATION);
        owners = [vm.addr(OWNER_PK_0), vm.addr(OWNER_PK_1), vm.addr(OWNER_PK_2)];
        agents = [vm.addr(AGENT_PK_0), vm.addr(AGENT_PK_1), vm.addr(AGENT_PK_2)];
        merchants = [makeAddr("invariant-merchant-a"), makeAddr("invariant-merchant-b")];
        outsider = makeAddr("invariant-outsider");

        for (uint8 i; i < 3; ++i) {
            token.mint(owners[i], INITIAL_OWNER_TOKENS);
            ghostOwnerWallet[owners[i]] = INITIAL_OWNER_TOKENS;
            vm.startPrank(owners[i]);
            token.approve(address(vault), type(uint256).max);
            vault.deposit(INITIAL_DEPOSIT);
            vm.stopPrank();
            ghostOwnerWallet[owners[i]] -= INITIAL_DEPOSIT;
            ghostFree[owners[i]] = INITIAL_DEPOSIT;
            ghostDeposited += INITIAL_DEPOSIT;

            _createMandate(i, i, i % 2, false);
            _createMandate(i, (i + 1) % 3, (i + 1) % 2, false);
        }

        // Start with sessions for every owner so redemption, termination, and release are reachable early.
        for (uint8 i; i < 3; ++i) {
            bytes32 mandateId = _firstMandateForOwner(i);
            _openForOwner(i, mandateId, 1e15, 1 hours);
        }
        trackingOutcomes = true;
    }

    function mandateCount() external view returns (uint256) {
        return _mandates.length;
    }

    function sessionCount() external view returns (uint256) {
        return sessionIds.length;
    }

    function mandateAt(uint256 index) external view returns (MandateGhost memory) {
        return _mandates[index];
    }

    function getGhostSession(bytes32 id) external view returns (SessionGhost memory) {
        return ghostSessions[id];
    }

    function deposit(uint8 ownerRaw, uint96 amountRaw) external {
        uint8 ownerIndex = ownerRaw % 3;
        uint256 amount = bound(amountRaw, 1, 1e18);
        _deposit(ownerIndex, amount);
    }

    function _deposit(uint8 ownerIndex, uint256 amount) private {
        address owner = owners[ownerIndex];
        token.mint(owner, amount);
        ghostOwnerWallet[owner] += amount;
        vm.prank(owner);
        (bool ok, bytes memory result) = address(vault).call(abi.encodeCall(vault.deposit, (amount)));
        _finish(DEPOSIT, ok, result);
        ghostOwnerWallet[owner] -= amount;
        ghostFree[owner] += amount;
        ghostDeposited += amount;
    }

    function withdraw(uint8 ownerRaw, uint96 amountRaw) external {
        uint8 ownerIndex = ownerRaw % 3;
        address owner = owners[ownerIndex];
        uint256 freeAmount = ghostFree[owner];
        if (freeAmount == 0) {
            _deposit(ownerIndex, 1e6);
            freeAmount = ghostFree[owner];
        }
        uint256 amount = bound(amountRaw, 1, freeAmount);
        vm.prank(owner);
        (bool ok, bytes memory result) = address(vault).call(abi.encodeCall(vault.withdraw, (amount)));
        _finish(WITHDRAW, ok, result);
        ghostFree[owner] -= amount;
        ghostOwnerWallet[owner] += amount;
        ghostWithdrawn += amount;
    }

    /// @notice Ensures a fresh internally generated mandate is created after an owner revocation.
    function createFreshMandate(uint8 ownerRaw, uint8 choiceRaw) public {
        uint8 ownerIndex = ownerRaw % 3;
        bytes32 revokedId;
        for (uint256 i; i < _mandates.length; ++i) {
            MandateGhost storage record = _mandates[i];
            if (record.ownerIndex != ownerIndex) continue;
            if (vault.getMandate(record.id).revoked) {
                revokedId = record.id;
                break;
            }
        }
        if (revokedId == bytes32(0)) {
            revokedId = _firstMandateForOwner(ownerIndex);
            _revoke(revokedId, owners[ownerIndex]);
        }
        uint8 agentIndex = choiceRaw % 3;
        uint8 merchantIndex = (choiceRaw >> 2) % 2;
        _createMandate(ownerIndex, agentIndex, merchantIndex, true);
    }

    function openSession(uint8 ownerRaw, uint96 amountRaw, uint8 pickRaw) external {
        uint8 ownerIndex = ownerRaw % 3;
        if (ghostFree[owners[ownerIndex]] == 0) _deposit(ownerIndex, 1e18);
        bytes32 id = _availableMandate(ownerIndex, pickRaw);
        if (id == bytes32(0)) {
            createFreshMandate(ownerIndex, pickRaw);
            id = _availableMandate(ownerIndex, pickRaw);
        }
        SettleLayerVault.Mandate memory mandate = vault.getMandate(id);
        uint256 availableCommitment = uint256(mandate.limit) - mandate.used;
        uint256 high = mandate.perSessionCap;
        if (high > 1e18) high = 1e18;
        if (high > availableCommitment) high = availableCommitment;
        if (high > ghostFree[owners[ownerIndex]]) high = ghostFree[owners[ownerIndex]];
        uint128 amount = uint128(bound(amountRaw, 1, high));
        _openForOwner(ownerIndex, id, amount, 1 hours);
    }

    function revokeMandate(uint256 pickRaw) external {
        MandateGhost storage record = _mandates[pickRaw % _mandates.length];
        _revoke(record.id, owners[record.ownerIndex]);
    }

    function redeemPartial(uint256 pickRaw, uint96 amountRaw) external {
        bytes32 id = _choosePartialRedeemableSession(pickRaw);
        if (id == bytes32(0)) id = _createFreshSession(uint8(pickRaw % 3), uint8(pickRaw));
        SessionGhost storage ghost = ghostSessions[id];
        uint256 cumulative = bound(amountRaw, uint256(ghost.redeemed) + 1, uint256(ghost.maxAmount) - 1);
        _redeemAndAccount(id, ghost, cumulative, false, REDEEM_PARTIAL);
    }

    function redeemAndClose(uint256 pickRaw, uint96 amountRaw) external {
        bytes32 id = _chooseRedeemableSession(pickRaw);
        if (id == bytes32(0)) id = _createFreshSession(uint8(pickRaw % 3), uint8(pickRaw));
        SessionGhost storage ghost = ghostSessions[id];
        uint256 cumulative = bound(amountRaw, uint256(ghost.redeemed) + 1, ghost.maxAmount);
        _redeemAndAccount(id, ghost, cumulative, true, REDEEM_CLOSE);
    }

    function _redeemAndAccount(
        bytes32 id,
        SessionGhost storage ghost,
        uint256 cumulative,
        bool close,
        uint8 action
    ) private {
        bytes memory signature = _signature(id, cumulative, ghost.agentIndex);
        vm.prank(merchants[ghost.merchantIndex]);
        (bool success_, bytes memory returnData) =
            address(vault).call(abi.encodeCall(vault.redeem, (id, cumulative, close, signature)));
        _finish(action, success_, returnData);

        // Safe because cumulative <= ghost.maxAmount (uint128) and cumulative > redeemed.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 payment = uint128(cumulative - ghost.redeemed);
        // Safe because cumulative is bounded by the session's uint128 maxAmount.
        // forge-lint: disable-next-line(unsafe-typecast)
        ghost.redeemed = uint128(cumulative);
        ghostPaid += payment;
        ghostMerchantPaid[merchants[ghost.merchantIndex]] += payment;
        if (close) _ghostRelease(ghost);
    }

    function terminateSession(uint256 pickRaw) external {
        bytes32 id = _chooseTerminationCandidate(pickRaw);
        if (id == bytes32(0)) id = _createFreshSession(uint8(pickRaw % 3), uint8(pickRaw));
        SessionGhost storage ghost = ghostSessions[id];
        SettleLayerVault.Mandate memory mandate = vault.getMandate(ghost.mandateId);
        if (!mandate.revoked) _revoke(ghost.mandateId, owners[ghost.ownerIndex]);

        uint64 oldDeadline = ghost.currentDeadline;
        // Session claimWindow is snapshotted in storage; calculate directly from that snapshot.
        SettleLayerVault.Session memory actual = vault.getSession(id);
        uint256 candidate = block.timestamp + actual.claimWindow;
        // Safe because this cast is used only when candidate is below the uint64 old deadline.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 expected = candidate < oldDeadline ? uint64(candidate) : oldDeadline;
        vm.prank(owners[ghost.ownerIndex]);
        (bool ok, bytes memory result) = address(vault).call(abi.encodeCall(vault.terminateSession, (id)));
        _finish(TERMINATE, ok, result);
        ghost.currentDeadline = expected;
        ghost.terminated = true;
    }

    function releaseUnused(uint256 pickRaw) external {
        bytes32 id = _chooseOpenSession(pickRaw);
        if (id == bytes32(0)) id = _createFreshSession(uint8(pickRaw % 3), uint8(pickRaw));
        SessionGhost storage ghost = ghostSessions[id];
        if (block.timestamp <= ghost.currentDeadline) {
            _warpForward(uint256(ghost.currentDeadline) + 1);
        }
        (bool ok, bytes memory result) = address(vault).call(abi.encodeCall(vault.releaseUnused, (id)));
        _finish(RELEASE, ok, result);
        _ghostRelease(ghost);
    }

    /// @dev Every unauthorized entrypoint is separately fuzzed and must preserve all modeled vault state.
    function unauthorizedWithdraw() external {
        bytes32 beforeState = _stateHash();
        vm.prank(outsider);
        (bool ok, bytes memory result) = address(vault).call(abi.encodeCall(vault.withdraw, (uint256(1))));
        _finish(
            UNAUTHORIZED_WITHDRAW, ok, result, SettleLayerVault.InsufficientFreeBalance.selector, bytes4(0)
        );
        assertEq(_stateHash(), beforeState, "unauthorized call changed state");
    }

    function unauthorizedRevoke(uint256 pickRaw) external {
        MandateGhost storage m = _mandates[pickRaw % _mandates.length];
        _unauthorizedCall(
            UNAUTHORIZED_REVOKE,
            abi.encodeCall(vault.revokeMandate, (m.id)),
            SettleLayerVault.NotOwner.selector
        );
    }

    function unauthorizedOpen(uint256 pickRaw) external {
        MandateGhost storage m = _mandates[pickRaw % _mandates.length];
        _unauthorizedCall(
            UNAUTHORIZED_OPEN,
            abi.encodeCall(
                vault.openSession,
                (owners[m.ownerIndex], m.id, uint128(1), uint64(block.timestamp + 1 hours), MIN_WINDOW_32)
            ),
            SettleLayerVault.NotAgent.selector
        );
    }

    function unauthorizedRedeem(uint256 pickRaw) external {
        bytes32 id = _chooseRedeemableSession(pickRaw);
        if (id == bytes32(0)) id = _createFreshSession(uint8(pickRaw % 3), uint8(pickRaw));
        SessionGhost storage ghost = ghostSessions[id];
        uint256 amount = uint256(ghost.redeemed) + 1;
        bytes memory signature = _signature(id, amount, ghost.agentIndex);
        address wrongMerchant = merchants[(ghost.merchantIndex + 1) % 2];
        bytes32 beforeState = _stateHash();
        vm.prank(wrongMerchant);
        (bool ok, bytes memory result) =
            address(vault).call(abi.encodeCall(vault.redeem, (id, amount, false, signature)));
        _finish(UNAUTHORIZED_REDEEM, ok, result, SettleLayerVault.NotMerchant.selector, bytes4(0));
        assertEq(_stateHash(), beforeState, "unauthorized call changed state");
    }

    function unauthorizedTerminate(uint256 pickRaw) external {
        bytes32 id = _chooseOpenSession(pickRaw);
        if (id == bytes32(0)) id = _createFreshSession(uint8(pickRaw % 3), uint8(pickRaw));
        _unauthorizedCall(
            UNAUTHORIZED_TERMINATE,
            abi.encodeCall(vault.terminateSession, (id)),
            SettleLayerVault.NotOwner.selector
        );
    }

    function _unauthorizedCall(uint8 action, bytes memory callData, bytes4 expectedSelector) private {
        bytes32 beforeState = _stateHash();
        vm.prank(outsider);
        (bool ok, bytes memory result) = address(vault).call(callData);
        _finish(action, ok, result, expectedSelector, bytes4(0));
        assertEq(_stateHash(), beforeState, "unauthorized call changed state");
    }

    function _choosePartialRedeemableSession(uint256 pickRaw) private view returns (bytes32) {
        if (sessionIds.length == 0) return bytes32(0);
        uint256 start = pickRaw % sessionIds.length;
        for (uint256 offset; offset < sessionIds.length; ++offset) {
            bytes32 id = sessionIds[(start + offset) % sessionIds.length];
            SessionGhost storage ghost = ghostSessions[id];
            if (
                !ghost.closed && uint256(ghost.redeemed) + 1 < ghost.maxAmount
                    && block.timestamp <= ghost.currentDeadline
            ) return id;
        }
        return bytes32(0);
    }

    function _createMandate(uint8 ownerIndex, uint8 agentIndex, uint8 merchantIndex, bool afterRevocation)
        private
        returns (bytes32 id)
    {
        vm.prank(owners[ownerIndex]);
        (bool ok, bytes memory result) = address(vault)
            .call(
                abi.encodeCall(
                    vault.createMandate,
                    (
                        agents[agentIndex],
                        merchants[merchantIndex],
                        MANDATE_LIMIT,
                        PER_SESSION_CAP,
                        type(uint64).max
                    )
                )
            );
        _finish(CREATE_MANDATE, ok, result);
        id = abi.decode(result, (bytes32));
        _mandates.push(MandateGhost(id, ownerIndex, agentIndex, merchantIndex, afterRevocation));
        ghostMandateUsed[id] = 0;
    }

    function _revoke(bytes32 id, address owner) private {
        vm.prank(owner);
        (bool ok, bytes memory result) = address(vault).call(abi.encodeCall(vault.revokeMandate, (id)));
        _finish(REVOKE_MANDATE, ok, result);
    }

    function _openForOwner(uint8 ownerIndex, bytes32 mandateId, uint128 amount, uint32 duration)
        private
        returns (bytes32 id)
    {
        MandateGhost storage record = _mandateRecord(mandateId);
        uint256 serviceEndWide = block.timestamp + duration;
        require(serviceEndWide <= type(uint64).max, "test timestamp exceeds stored width");
        // Safe because serviceEndWide is explicitly constrained to uint64.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 serviceEnd = uint64(serviceEndWide);
        vm.prank(agents[record.agentIndex]);
        (bool ok, bytes memory result) = address(vault)
            .call(
                abi.encodeCall(
                    vault.openSession, (owners[ownerIndex], mandateId, amount, serviceEnd, MIN_WINDOW_32)
                )
            );
        _finish(OPEN_SESSION, ok, result);
        id = abi.decode(result, (bytes32));
        uint64 deadline = uint64(serviceEnd + MIN_WINDOW);
        sessionIds.push(id);
        ghostSessions[id] = SessionGhost({
            mandateId: mandateId,
            maxAmount: amount,
            redeemed: 0,
            released: 0,
            deadlineAtOpen: deadline,
            currentDeadline: deadline,
            ownerIndex: ownerIndex,
            agentIndex: record.agentIndex,
            merchantIndex: record.merchantIndex,
            closed: false,
            terminated: false
        });
        ghostFree[owners[ownerIndex]] -= amount;
        ghostMandateUsed[mandateId] += amount;
    }

    function _ghostRelease(SessionGhost storage ghost) private {
        uint128 unused = ghost.maxAmount - ghost.redeemed - ghost.released;
        ghost.released += unused;
        ghost.closed = true;
        ghostFree[owners[ghost.ownerIndex]] += unused;
        ghostMandateUsed[ghost.mandateId] -= unused;
    }

    function _availableMandate(uint8 ownerIndex, uint8 pickRaw) private view returns (bytes32) {
        if (_mandates.length == 0) return bytes32(0);
        uint256 start = pickRaw % _mandates.length;
        for (uint256 offset; offset < _mandates.length; ++offset) {
            MandateGhost storage record = _mandates[(start + offset) % _mandates.length];
            if (record.ownerIndex != ownerIndex) continue;
            SettleLayerVault.Mandate memory mandate = vault.getMandate(record.id);
            if (
                !mandate.revoked && block.timestamp < mandate.expiresAt && mandate.used < mandate.limit
                    && mandate.perSessionCap != 0 && ghostFree[owners[ownerIndex]] != 0
            ) return record.id;
        }
        return bytes32(0);
    }

    function _createFreshSession(uint8 ownerIndex, uint8 choiceRaw) private returns (bytes32) {
        uint256 amount = 1e15;
        if (ghostFree[owners[ownerIndex]] < amount) {
            _deposit(ownerIndex, amount - ghostFree[owners[ownerIndex]]);
        }
        createFreshMandate(ownerIndex, choiceRaw);
        bytes32 mandateId = _mandates[_mandates.length - 1].id;
        return _openForOwner(ownerIndex, mandateId, uint128(amount), 1 hours);
    }

    function _chooseRedeemableSession(uint256 pickRaw) private view returns (bytes32) {
        if (sessionIds.length == 0) return bytes32(0);
        uint256 start = pickRaw % sessionIds.length;
        for (uint256 offset; offset < sessionIds.length; ++offset) {
            bytes32 id = sessionIds[(start + offset) % sessionIds.length];
            SessionGhost storage ghost = ghostSessions[id];
            if (!ghost.closed && ghost.redeemed < ghost.maxAmount && block.timestamp <= ghost.currentDeadline)
            {
                return id;
            }
        }
        return bytes32(0);
    }

    function _firstMandateForOwner(uint8 ownerIndex) private view returns (bytes32) {
        for (uint256 i; i < _mandates.length; ++i) {
            if (_mandates[i].ownerIndex == ownerIndex) return _mandates[i].id;
        }
        revert("missing setup mandate");
    }

    function _chooseOpenSession(uint256 pickRaw) private view returns (bytes32) {
        if (sessionIds.length == 0) return bytes32(0);
        uint256 start = pickRaw % sessionIds.length;
        for (uint256 offset; offset < sessionIds.length; ++offset) {
            bytes32 id = sessionIds[(start + offset) % sessionIds.length];
            if (!ghostSessions[id].closed) return id;
        }
        return bytes32(0);
    }

    function _chooseTerminationCandidate(uint256 pickRaw) private view returns (bytes32) {
        if (sessionIds.length == 0) return bytes32(0);
        uint256 start = pickRaw % sessionIds.length;
        for (uint256 offset; offset < sessionIds.length; ++offset) {
            bytes32 id = sessionIds[(start + offset) % sessionIds.length];
            SessionGhost storage ghost = ghostSessions[id];
            if (ghost.closed || ghost.terminated) continue;
            if (block.timestamp < vault.getSession(id).serviceEnd) return id;
        }
        return bytes32(0);
    }

    function _mandateRecord(bytes32 id) private view returns (MandateGhost storage record) {
        for (uint256 i; i < _mandates.length; ++i) {
            if (_mandates[i].id == id) return _mandates[i];
        }
        revert("unknown ghost mandate");
    }

    function _signature(bytes32 id, uint256 cumulative, uint8 agentIndex)
        private
        view
        returns (bytes memory)
    {
        uint256 pk = agentIndex == 0 ? AGENT_PK_0 : agentIndex == 1 ? AGENT_PK_1 : AGENT_PK_2;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, vault.voucherDigest(id, cumulative));
        return abi.encodePacked(r, s, v);
    }

    function _finish(uint8 action, bool ok, bytes memory result) private {
        _finish(action, ok, result, bytes4(0), bytes4(0));
    }

    function _finish(uint8 action, bool ok, bytes memory result, bytes4 expectedA, bytes4 expectedB) private {
        if (ok) {
            if (trackingOutcomes) {
                successful[action]++;
                console2.log(string.concat("OUTCOME ", vm.toString(uint256(action)), " SUCCESS"));
            }
            return;
        }
        bytes4 selector;
        if (result.length >= 4) {
            assembly ("memory-safe") {
                selector := mload(add(result, 0x20))
            }
        }
        if (
            selector == expectedA && expectedA != bytes4(0) || selector == expectedB && expectedB != bytes4(0)
        ) {
            if (trackingOutcomes) {
                expectedRejections[action]++;
                console2.log(
                    string.concat(
                        "OUTCOME ",
                        vm.toString(uint256(action)),
                        " EXPECTED_REJECTION ",
                        vm.toString(selector)
                    )
                );
            }
            return;
        }
        unexpectedFailures[action]++;
        revert UnexpectedVaultFailure(action, selector);
    }

    function _stateHash() private view returns (bytes32 state) {
        state = keccak256(abi.encode(token.balanceOf(address(vault))));
        for (uint256 i; i < 3; ++i) {
            address owner = owners[i];
            state = keccak256(abi.encode(state, owner, vault.free(owner), token.balanceOf(owner)));
        }
        for (uint256 i; i < 2; ++i) {
            address merchant = merchants[i];
            state = keccak256(abi.encode(state, merchant, token.balanceOf(merchant)));
        }
        for (uint256 i; i < _mandates.length; ++i) {
            MandateGhost storage record = _mandates[i];
            SettleLayerVault.Mandate memory mandate = vault.getMandate(record.id);
            state = keccak256(abi.encode(state, record.id, mandate));
        }
        for (uint256 i; i < sessionIds.length; ++i) {
            bytes32 id = sessionIds[i];
            state = keccak256(abi.encode(state, id, vault.getSession(id)));
        }
    }

    function _warpForward(uint256 timestamp) private {
        if (timestamp > block.timestamp) vm.warp(timestamp);
    }
}

contract SettleLayerVaultInvariantTest is StdInvariant, Test {
    VaultHandler internal handler;

    function setUp() public {
        handler = new VaultHandler();
        targetContract(address(handler));
    }

    function afterInvariant() public view {
        for (uint8 action = handler.DEPOSIT(); action <= handler.UNAUTHORIZED_TERMINATE(); ++action) {
            console2.log(
                string.concat(
                    "ACTION_OUTCOMES action=",
                    vm.toString(uint256(action)),
                    " successful=",
                    vm.toString(handler.successful(action)),
                    " expected_rejections=",
                    vm.toString(handler.expectedRejections(action)),
                    " unexpected_failures=",
                    vm.toString(handler.unexpectedFailures(action))
                )
            );
        }
    }

    function invariant_independentGhostAccountingAndAuthorization() public view {
        SettleLayerVault vault = handler.vault();
        MockUSD8 token = handler.token();
        uint256 ghostFreeTotal;
        uint256 ghostOutstandingTotal;
        uint256 ghostSessionPayments;
        uint256 grossOutstandingAssets =
            handler.ghostDeposited() - handler.ghostWithdrawn() - handler.ghostPaid();

        for (uint256 i; i < 3; ++i) {
            address owner = handler.owners(i);
            assertEq(vault.free(owner), handler.ghostFree(owner), "owner free ledger mismatch");
            assertEq(token.balanceOf(owner), handler.ghostOwnerWallet(owner), "owner wallet ledger mismatch");
            ghostFreeTotal += handler.ghostFree(owner);
        }

        for (uint256 i; i < 2; ++i) {
            address merchant = handler.merchants(i);
            assertEq(
                token.balanceOf(merchant),
                handler.ghostMerchantPaid(merchant),
                "merchant payment ledger mismatch"
            );
        }

        for (uint256 i; i < handler.mandateCount(); ++i) {
            VaultHandler.MandateGhost memory record = handler.mandateAt(i);
            SettleLayerVault.Mandate memory actual = vault.getMandate(record.id);
            assertEq(actual.used, handler.ghostMandateUsed(record.id), "mandate ghost usage mismatch");
            assertLe(actual.used, actual.limit, "mandate cap exceeded");
            uint256 sessionContribution;
            for (uint256 j; j < handler.sessionCount(); ++j) {
                VaultHandler.SessionGhost memory ghost = handler.getGhostSession(handler.sessionIds(j));
                if (ghost.mandateId != record.id) continue;
                sessionContribution += ghost.redeemed;
                if (!ghost.closed) {
                    sessionContribution += uint256(ghost.maxAmount) - ghost.redeemed - ghost.released;
                }
            }
            assertEq(actual.used, sessionContribution, "mandate/session accounting mismatch");
        }

        for (uint256 i; i < handler.sessionCount(); ++i) {
            bytes32 id = handler.sessionIds(i);
            VaultHandler.SessionGhost memory ghost = handler.getGhostSession(id);
            SettleLayerVault.Session memory actual = vault.getSession(id);
            assertEq(actual.maxAmount, ghost.maxAmount, "session max amount mismatch");
            assertEq(actual.redeemed, ghost.redeemed, "session redeemed amount mismatch");
            assertEq(actual.claimDeadline, ghost.currentDeadline, "session deadline mismatch");
            assertLe(actual.claimDeadline, ghost.deadlineAtOpen, "termination extended deadline");
            assertEq(
                actual.status == SettleLayerVault.SessionStatus.Closed,
                ghost.closed,
                "session status mismatch"
            );
            assertLe(actual.redeemed, actual.maxAmount, "redeemed above session maximum");
            assertLe(
                actual.maxAmount, vault.getMandate(ghost.mandateId).perSessionCap, "per-session cap exceeded"
            );
            assertEq(
                uint256(ghost.redeemed) + ghost.released
                    + (ghost.closed ? 0 : uint256(ghost.maxAmount) - ghost.redeemed - ghost.released),
                ghost.maxAmount,
                "independent reservation conservation mismatch"
            );
            if (!ghost.closed) ghostOutstandingTotal += ghost.maxAmount - ghost.redeemed - ghost.released;
            ghostSessionPayments += ghost.redeemed;
        }

        assertEq(handler.ghostPaid(), ghostSessionPayments, "global payment ghost mismatch");
        assertEq(
            ghostFreeTotal + ghostOutstandingTotal, grossOutstandingAssets, "ghost vault assets mismatch"
        );
        assertEq(token.balanceOf(address(vault)), grossOutstandingAssets, "vault token balance mismatch");
    }

    function test_handlerCreatesFreshMandateAfterRevocation() public {
        VaultHandler freshHandler = new VaultHandler();
        uint256 beforeCount = freshHandler.mandateCount();
        freshHandler.createFreshMandate(0, 7);
        assertEq(freshHandler.mandateCount(), beforeCount + 1);
        bool foundRevoked;
        bool foundFresh;
        for (uint256 i; i < freshHandler.mandateCount(); ++i) {
            VaultHandler.MandateGhost memory record = freshHandler.mandateAt(i);
            if (record.ownerIndex != 0) continue;
            SettleLayerVault.Mandate memory mandate = freshHandler.vault().getMandate(record.id);
            if (mandate.revoked) foundRevoked = true;
            if (record.createdAfterRevocation && !mandate.revoked) foundFresh = true;
        }
        assertTrue(foundRevoked);
        assertTrue(foundFresh);
    }
}
