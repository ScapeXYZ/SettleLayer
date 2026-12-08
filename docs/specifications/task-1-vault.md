# SettleLayer Task 1 — Consolidated Implementation Specification

This specification restores the autonomous agent model while preserving the accepted accounting, deadline, mandate expiry, and merchant closure decisions. It replaces the prior Task 1 specification where they conflict.

## 1. Contract and configuration

Implement contracts/src/SettleLayerVault.sol using Solidity 0.8.24, Shanghai EVM, OpenZeppelin 5.1.0, and pinned starter-kit dependencies. The vault holds one immutable ERC-20 collateral token.

constructor(
    IERC20 token_,
    uint64 minClaimWindow_,
    uint64 maxClaimWindow_,
    uint64 maxSessionDuration_
)

Reject a zero token address and invalid configuration. Require:

15 minutes <= minClaimWindow_
minClaimWindow_ <= maxClaimWindow_ <= 7 days
maxClaimWindow_ <= maxSessionDuration_ <= 30 days

Store the three timing values as immutables. These bounds allow short testnet claim windows while capping exposure. maxSessionDuration_ bounds the time from session opening through its initial claim deadline.

No administrator, fees, pausing, upgradeability, deployment, or broadcasting.

## 2. Storage

Use equivalent logical storage:

struct Mandate {
    address agent;
    address merchant;
    uint128 limit;
    uint128 perSessionCap;
    uint128 used;
    uint64 expiresAt;
    bool revoked;
}

struct Session {
    address owner;
    address agent;       // Snapshot from mandate at opening.
    address merchant;    // Snapshot from mandate at opening.
    bytes32 mandateId;
    uint128 reservedOutstanding;
    uint128 redeemed;
    uint64 openedAt;
    uint64 claimWindow;  // Snapshot used if owner terminates.
    uint64 claimDeadline;
    bool terminated;
    bool closed;
}

Track owner free balances, owner-and-mandate-specific mandates, sessions by unique bytes32 sessionId, and each session’s highest successfully redeemed cumulative amount in redeemed. Session IDs must be unique and unpredictable or collision-resistant; do not permit reuse.

The mandate’s used is the total redeemed amount plus outstanding reservations committed under it.

## 3. Interface and authorization

Required operations:

deposit(uint256 amount)
withdraw(uint256 amount)

createMandate(
    bytes32 mandateId,
    address agent,
    address merchant,
    uint128 limit,
    uint128 perSessionCap,
    uint64 expiresAt
)
revokeMandate(bytes32 mandateId, address merchant)

openSession(
    bytes32 mandateId,
    address merchant,
    bytes32 sessionId,
    uint128 reservation,
    uint64 claimWindow
)

redeem(bytes32 sessionId, uint256 cumulativeAmount, bool close, bytes calldata signature)
terminateSession(bytes32 sessionId)
releaseUnused(bytes32 sessionId)

- Anyone may deposit for themselves; only the owner may withdraw their free balance.
- Only the owner creates or revokes their mandates.
- Each mandate designates one agent and one merchant. Only that agent may open sessions under it.
- Only the snapshotted agent may sign session vouchers. The owner’s private key is never required for session opening or redemption.
- Only the snapshotted merchant may redeem or close its session.
- Only the owner may terminate a session.
- Anyone may release unused collateral strictly after the claim deadline.
- Mandate revocation and expiry prevent new sessions but do not invalidate existing sessions or their claims.
- Use OpenZeppelin SafeERC20, EIP712, ECDSA, and ReentrancyGuard as appropriate. Reject fee-on-transfer deposits by verifying the vault’s token balance increase equals the deposited amount.

## 4. Mandate and session rules

### Mandates

A mandate is unique for its owner and merchant. Creation requires nonzero agent and merchant, positive limit and perSessionCap, perSessionCap <= limit, and a future expiry. Revocation is irreversible.

### Opening a session

Only the designated agent may open a session. Require an existing, non-revoked mandate for the specified merchant and block.timestamp < expiresAt. Require a unique session ID, positive reservation, and:

reservation <= perSessionCap
mandate.used + reservation <= mandate.limit
owner free balance >= reservation
minClaimWindow <= claimWindow <= maxClaimWindow
claimWindow <= maxSessionDuration

Set claimDeadline = block.timestamp + claimWindow, checking timestamp-width overflow. The session may remain claimable after mandate expiry. Store the agent, merchant, and claim window in the session so later mandate changes cannot change its authority or termination window.

## 5. Voucher and redemption

The voucher type is exactly:

Voucher(bytes32 sessionId,uint256 cumulativeAmount)

Use EIP-712 domain name "SettleLayer", version "1", bound to this contract and the current chain ID. redeem parameters close and signature are not part of the signed voucher. A valid signature must recover the session’s snapshotted agent.

Only the session merchant may call redeem. Require the session exists, is open, and:

block.timestamp <= session.claimDeadline
cumulativeAmount > session.redeemed
cumulativeAmount <= session.redeemed + session.reservedOutstanding

Calculate the incremental payment:

payment = cumulativeAmount - session.redeemed

Update redeemed and reservedOutstanding before transferring payment to the merchant. Mandate used does not change on redemption.

If close == true, the successful redemption is followed by irreversible closure: return all remaining reservedOutstanding to the owner’s free balance, decrement mandate used by that amount, set the reservation to zero, and mark the session closed.

Equal or lower cumulative amounts revert, including when close == true. A merchant may close using a valid submitted voucher even if a higher agent-signed voucher exists off-chain. Unsubmitted signatures are unknowable to the contract; closure voluntarily forfeits any unsubmitted amount above the submitted cumulative amount.

## 6. Termination and release

### Owner termination

The owner may terminate any open session, including after mandate revocation. Termination is irreversible and shortens the deadline to:

newClaimDeadline = min(existingClaimDeadline, block.timestamp + session.claimWindow)

This never extends a deadline. The agent may still redeem valid cumulative vouchers through the shortened deadline, inclusive. Termination does not immediately release collateral; remaining collateral is released by merchant closure or after the shortened deadline.

Termination does not prove when service occurred or when a voucher was signed. With the minimal voucher schema, the contract cannot enforce service timestamps. Instead, the owner’s termination limits how long the delegated agent can submit claims. The per-session cap and reserved collateral bound the agent’s financial authority. A valid agent-signed cumulative voucher remains redeemable until the session’s current claim deadline, subject to remaining reservation.

### Permissionless release

releaseUnused requires:

block.timestamp > session.claimDeadline
session is not already closed

It returns all outstanding reservation to the owner’s free balance, decrements mandate used by the same amount, zeroes the reservation, and closes the session. Repeated release and post-close redemption revert.

Redemption is valid at the exact deadline; release is not. This leaves no overlap or gap.

## 7. Accounting

For every session:

original reservation = redeemed + released unused + reservedOutstanding

For every mandate:

used = sum(redeemed + reservedOutstanding) across its sessions

For the vault:

token balance
  = sum(owner free balances)
  + sum(session reservedOutstanding)
  + unaccounted direct token donations, if any

- Deposit increases free balance and vault token balance equally.
- Withdrawal decreases both equally and cannot access reservations.
- Opening transfers free balance to a session reservation and increases mandate used.
- Redemption decreases reservation and vault balance by the incremental payment, increases redeemed, and leaves mandate used unchanged.
- Termination changes only the session deadline and termination state.
- Closure or release moves remaining reservation back to free balance and decreases mandate used; it does not change vault token balance.
- Revocation changes mandate authorization only.

## 8. Required errors and events

Use explicit custom errors for invalid address/configuration/amount, insufficient free balance, missing/revoked/expired mandate, unauthorized agent/owner/merchant, mandate limit or per-session cap exceeded, invalid session ID, invalid timing, missing/closed session, expired claim, invalid voucher/signature, premature release, and repeated closure/release.

Emit events for deposits, withdrawals, mandate creation/revocation, session opening, redemption (including cumulative amount and incremental payment), termination (including old and new deadline), and closure/release (including reason and unused amount returned).

## 9. Corrected invariants

Tests must verify:

1. Solvency: Vault token balance is at least credited free balances plus outstanding reservations.
2. Reservation conservation: Each reservation equals redeemed plus released unused plus outstanding reservation.
3. Cumulative settlement: Total merchant payments for a session equal its highest successfully redeemed cumulative amount on-chain; unsubmitted signatures are excluded.
4. Mandate accounting: used equals redeemed amounts plus outstanding reservations across its sessions.
5. Delegation and isolation: Only the designated agent can open sessions or authorize vouchers; only the assigned merchant can redeem; owner controls their funds, mandates, and termination; sessions snapshot agent and merchant; signatures cannot replay across sessions, vaults, or chains.
6. Lifecycle safety: Redemption is allowed through the inclusive deadline, release only strictly after it, termination never extends a deadline, and closure/release cannot pay or release collateral twice.

## 10. Required tests

Add unit, fuzz, and stateful invariant tests with handlers and test-only mocks as needed. Cover:

- Deposit, withdrawal, reserved-fund withdrawal rejection, and reentrancy.
- Mandate ownership, agent/merchant binding, limit, per-session cap, expiry, and revocation.
- Agent-only session opening; session snapshots surviving later mandate revocation.
- Timing configuration validation and session claim-window bounds.
- Partial and full cumulative redemption, incremental transfers, reordered vouchers, and equal/lower voucher rejection.
- Wrong signer, owner, merchant, session, chain, and vault domain; replay attempts.
- Redemption/release at deadline − 1, deadline, and deadline + 1.
- Existing sessions surviving mandate expiry/revocation.
- Owner termination after revocation, shortened-deadline calculation, no deadline extension, and redemption/release around the shortened boundary.
- Merchant closure with a submitted lower voucher despite a higher unsubmitted signature; irreversible closure and unused collateral recovery.
- Double release, post-close redemption, and adversarial token callbacks.
- Fuzzed amounts, deadlines, and state transitions.
- Stateful assertions for all six invariants.

## 11. Explicit implementation authorization

Codex is authorized to implement and test exactly this Task 1 specification in contracts/src/SettleLayerVault.sol and relevant unit, fuzz, invariant, handler, and test-mock files. Do not modify unrelated starter-kit files, deploy, or broadcast. Stop after implementation and the requested verification reports for independent verification and approval.