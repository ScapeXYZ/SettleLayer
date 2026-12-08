// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title SettleLayerVault
/// @notice Owner-isolated collateral controlled through owner-defined merchant mandates and agents.
/// @dev Based on Aevum Starter Kit (PQA Labs, MIT). See repository LICENSE and NOTICE.md.
contract SettleLayerVault is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant VOUCHER_TYPEHASH =
        keccak256("Voucher(bytes32 sessionId,uint256 cumulativeAmount)");
    uint64 public constant MINIMUM_MIN_CLAIM_WINDOW = 15 minutes;
    uint64 public constant MAXIMUM_MAX_CLAIM_WINDOW = 7 days;
    uint64 public constant MAXIMUM_MAX_SESSION_DURATION = 30 days;

    IERC20 public immutable token;
    uint64 public immutable minClaimWindow;
    uint64 public immutable maxClaimWindow;
    uint64 public immutable maxSessionDuration;

    mapping(address owner => uint256 amount) public free;
    mapping(address owner => uint256 nonce) public ownerMandateNonce;
    uint256 public sessionCounter;

    struct Mandate {
        address owner;
        address agent;
        address merchant;
        uint128 limit;
        uint128 perSessionCap;
        uint128 used;
        uint64 expiresAt;
        bool revoked;
    }

    enum SessionStatus {
        None,
        Open,
        Closed
    }

    struct Session {
        address owner;
        address agent;
        address merchant;
        bytes32 mandateId;
        uint128 maxAmount;
        uint128 redeemed;
        uint64 serviceEnd;
        uint32 claimWindow;
        uint64 claimDeadline;
        SessionStatus status;
        bool terminated;
    }

    mapping(bytes32 mandateId => Mandate) public mandates;
    mapping(bytes32 sessionId => Session) public sessions;

    event Deposited(address indexed owner, uint256 amount);
    event Withdrawn(address indexed owner, uint256 amount);
    event MandateCreated(
        bytes32 indexed mandateId,
        address indexed owner,
        address indexed agent,
        address merchant,
        uint128 limit,
        uint128 perSessionCap,
        uint64 expiresAt
    );
    event MandateRevoked(bytes32 indexed mandateId, address indexed owner);
    event SessionOpened(
        bytes32 indexed sessionId,
        bytes32 indexed mandateId,
        address indexed owner,
        address agent,
        address merchant,
        uint128 maxAmount,
        uint64 serviceEnd,
        uint64 claimDeadline
    );
    event Redeemed(
        bytes32 indexed sessionId, address indexed merchant, uint256 cumulativeAmount, uint256 payment
    );
    event SessionTerminated(bytes32 indexed sessionId, uint64 oldDeadline, uint64 newDeadline);
    event SessionClosed(bytes32 indexed sessionId, uint8 reason, uint256 unusedReturned);

    error ZeroAddress();
    error InvalidConfiguration();
    error InvalidAmount();
    error InsufficientFreeBalance();
    error MandateNotFound();
    error OwnerMismatch();
    error MandateIsRevoked();
    error MandateExpired();
    error NotOwner();
    error NotAgent();
    error NotMerchant();
    error MandateLimitExceeded();
    error PerSessionCapExceeded();
    error InvalidSessionId();
    error InvalidTiming();
    error SessionNotFound();
    error SessionClosedAlready();
    error ClaimExpired();
    error InvalidVoucher();
    error InvalidSignature();
    error ReleaseTooEarly();
    error DeadlineNotShortened();
    error ExactTransferRequired();

    constructor(IERC20 token_, uint64 minClaimWindow_, uint64 maxClaimWindow_, uint64 maxSessionDuration_)
        EIP712("SettleLayer", "1")
    {
        if (address(token_) == address(0)) revert ZeroAddress();
        if (
            minClaimWindow_ < MINIMUM_MIN_CLAIM_WINDOW || minClaimWindow_ > maxClaimWindow_
                || maxClaimWindow_ > MAXIMUM_MAX_CLAIM_WINDOW || maxSessionDuration_ < maxClaimWindow_
                || maxSessionDuration_ > MAXIMUM_MAX_SESSION_DURATION
        ) revert InvalidConfiguration();
        token = token_;
        minClaimWindow = minClaimWindow_;
        maxClaimWindow = maxClaimWindow_;
        maxSessionDuration = maxSessionDuration_;
    }

    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidAmount();
        uint256 beforeBalance = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        if (token.balanceOf(address(this)) - beforeBalance != amount) revert ExactTransferRequired();
        free[msg.sender] += amount;
        emit Deposited(msg.sender, amount);
    }

    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidAmount();
        uint256 balance = free[msg.sender];
        if (amount > balance) revert InsufficientFreeBalance();
        unchecked {
            free[msg.sender] = balance - amount;
        }
        token.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function createMandate(
        address agent,
        address merchant,
        uint128 limit,
        uint128 perSessionCap,
        uint64 expiresAt
    ) external returns (bytes32 mandateId) {
        if (agent == address(0) || merchant == address(0)) revert ZeroAddress();
        if (limit == 0 || perSessionCap == 0) revert InvalidAmount();
        if (perSessionCap > limit || expiresAt <= block.timestamp) revert InvalidTiming();
        uint256 nonce = ownerMandateNonce[msg.sender]++;
        mandateId = keccak256(abi.encode(block.chainid, address(this), msg.sender, nonce));
        if (mandates[mandateId].owner != address(0)) revert InvalidSessionId();
        mandates[mandateId] = Mandate({
            owner: msg.sender,
            agent: agent,
            merchant: merchant,
            limit: limit,
            perSessionCap: perSessionCap,
            used: 0,
            expiresAt: expiresAt,
            revoked: false
        });
        emit MandateCreated(mandateId, msg.sender, agent, merchant, limit, perSessionCap, expiresAt);
    }

    function revokeMandate(bytes32 mandateId) external {
        Mandate storage mandate = mandates[mandateId];
        if (mandate.owner == address(0)) revert MandateNotFound();
        if (mandate.owner != msg.sender) revert NotOwner();
        if (!mandate.revoked) {
            mandate.revoked = true;
            emit MandateRevoked(mandateId, msg.sender);
        }
    }

    function openSession(
        address owner,
        bytes32 mandateId,
        uint128 maxAmount,
        uint64 serviceEnd,
        uint32 claimWindow
    ) external returns (bytes32 sessionId) {
        Mandate storage mandate = mandates[mandateId];
        if (mandate.owner == address(0)) revert MandateNotFound();
        if (mandate.owner != owner) revert OwnerMismatch();
        if (msg.sender != mandate.agent) revert NotAgent();
        if (mandate.revoked) revert MandateIsRevoked();
        if (block.timestamp >= mandate.expiresAt) revert MandateExpired();
        if (maxAmount == 0) revert InvalidAmount();
        if (maxAmount > mandate.perSessionCap) revert PerSessionCapExceeded();
        if (uint256(mandate.used) + maxAmount > mandate.limit) revert MandateLimitExceeded();
        if (free[owner] < maxAmount) revert InsufficientFreeBalance();
        if (serviceEnd <= block.timestamp) revert InvalidTiming();
        if (claimWindow < minClaimWindow || claimWindow > maxClaimWindow) revert InvalidTiming();
        uint256 deadline = uint256(serviceEnd) + claimWindow;
        if (deadline > type(uint64).max || deadline - block.timestamp > maxSessionDuration) {
            revert InvalidTiming();
        }
        // Safe because the deadline was explicitly checked against uint64.max above.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 deadline64 = uint64(deadline);

        uint256 nextCounter = sessionCounter + 1;
        sessionId = keccak256(abi.encode(block.chainid, address(this), nextCounter));
        if (sessions[sessionId].status != SessionStatus.None) revert InvalidSessionId();
        sessionCounter = nextCounter;
        free[owner] -= maxAmount;
        mandate.used += maxAmount;
        sessions[sessionId] = Session({
            owner: owner,
            agent: mandate.agent,
            merchant: mandate.merchant,
            mandateId: mandateId,
            maxAmount: maxAmount,
            redeemed: 0,
            serviceEnd: serviceEnd,
            claimWindow: claimWindow,
            claimDeadline: deadline64,
            status: SessionStatus.Open,
            terminated: false
        });
        emit SessionOpened(
            sessionId, mandateId, owner, mandate.agent, mandate.merchant, maxAmount, serviceEnd, deadline64
        );
    }

    function redeem(bytes32 sessionId, uint256 cumulativeAmount, bool close, bytes calldata signature)
        external
        nonReentrant
    {
        Session storage session = sessions[sessionId];
        if (session.status == SessionStatus.None) revert SessionNotFound();
        if (session.status != SessionStatus.Open) revert SessionClosedAlready();
        if (msg.sender != session.merchant) revert NotMerchant();
        if (block.timestamp > session.claimDeadline) revert ClaimExpired();
        if (cumulativeAmount <= session.redeemed || cumulativeAmount > session.maxAmount) {
            revert InvalidVoucher();
        }
        bytes32 structHash = keccak256(abi.encode(VOUCHER_TYPEHASH, sessionId, cumulativeAmount));
        if (ECDSA.recover(_hashTypedDataV4(structHash), signature) != session.agent) {
            revert InvalidSignature();
        }

        uint256 payment = cumulativeAmount - session.redeemed;
        // Safe because cumulativeAmount was bounded by uint128 session.maxAmount above.
        // forge-lint: disable-next-line(unsafe-typecast)
        session.redeemed = uint128(cumulativeAmount);
        Mandate storage mandate = mandates[session.mandateId];
        uint256 unused;
        if (close) {
            unused = uint256(session.maxAmount) - cumulativeAmount;
            session.status = SessionStatus.Closed;
            // Safe because unused <= session.maxAmount (uint128).
            // forge-lint: disable-next-line(unsafe-typecast)
            mandate.used -= uint128(unused);
            free[session.owner] += unused;
        }
        token.safeTransfer(session.merchant, payment);
        emit Redeemed(sessionId, session.merchant, cumulativeAmount, payment);
        if (close) emit SessionClosed(sessionId, 1, unused);
    }

    /// @notice Shortens only the claim deadline after the owner has revoked the source mandate.
    /// @dev Does not prove voucher creation or service time and does not cancel signatures.
    function terminateSession(bytes32 sessionId) external {
        Session storage session = sessions[sessionId];
        if (session.status == SessionStatus.None) revert SessionNotFound();
        if (session.status != SessionStatus.Open) revert SessionClosedAlready();
        if (msg.sender != session.owner) revert NotOwner();
        Mandate storage mandate = mandates[session.mandateId];
        if (!mandate.revoked) revert MandateIsRevoked();
        uint64 oldDeadline = session.claimDeadline;
        uint256 proposed = block.timestamp + session.claimWindow;
        // Safe because this cast is used only when proposed < oldDeadline (a uint64).
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 newDeadline = proposed < oldDeadline ? uint64(proposed) : oldDeadline;
        if (newDeadline == oldDeadline) revert DeadlineNotShortened();
        session.claimDeadline = newDeadline;
        session.terminated = true;
        emit SessionTerminated(sessionId, oldDeadline, newDeadline);
    }

    function releaseUnused(bytes32 sessionId) external nonReentrant {
        Session storage session = sessions[sessionId];
        if (session.status == SessionStatus.None) revert SessionNotFound();
        if (session.status != SessionStatus.Open) revert SessionClosedAlready();
        if (block.timestamp <= session.claimDeadline) revert ReleaseTooEarly();
        _closeAndRelease(sessionId, session, 2);
    }

    function _closeAndRelease(bytes32 sessionId, Session storage session, uint8 reason) private {
        uint256 unused = uint256(session.maxAmount) - session.redeemed;
        session.status = SessionStatus.Closed;
        Mandate storage mandate = mandates[session.mandateId];
        // Safe because unused <= session.maxAmount (uint128).
        // forge-lint: disable-next-line(unsafe-typecast)
        mandate.used -= uint128(unused);
        free[session.owner] += unused;
        emit SessionClosed(sessionId, reason, unused);
    }

    function voucherDigest(bytes32 sessionId, uint256 cumulativeAmount) external view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(VOUCHER_TYPEHASH, sessionId, cumulativeAmount)));
    }

    function getSession(bytes32 sessionId) external view returns (Session memory) {
        return sessions[sessionId];
    }

    function getMandate(bytes32 mandateId) external view returns (Mandate memory) {
        return mandates[mandateId];
    }
}
