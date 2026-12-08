# SettleLayer Task 1: Authoritative Amendment

This amendment overrides the consolidated specification only on the points below. All other accepted decisions are unchanged.

## A1. Mandate and session keys

- **Mandate key:** `mandateId = keccak256(abi.encode(block.chainid, address(this), owner, ownerMandateNonce[owner]++))`. The mandate is stored in `mapping(bytes32 => Mandate)` and records its `owner`. The caller cannot choose the ID.
- **Session key:** `sessionId = keccak256(abi.encode(block.chainid, address(this), ++sessionCounter))`. The caller cannot choose it. The same `sessionId` is what the EIP-712 voucher signs.
- **Collateral:** free balance is keyed by owner address, `mapping(address => uint256) free`.
- **Interface:** `openSession(address owner, bytes32 mandateId, uint128 maxAmount, uint64 serviceEnd, uint32 claimWindow)`. It must revert unless all of the following hold:
  - `mandates[mandateId].owner == owner` (`OwnerMismatch`).
  - `msg.sender == mandate.agent` (`NotAgent`).
- **Consistent key use:**
  - `createMandate` generates `mandateId`.
  - `revokeMandate(mandateId)` requires `msg.sender == mandate.owner`.
  - `openSession` locates collateral through `mandate.owner`.
  - Each session snapshots `owner`, `agent`, `merchant` and `mandateId`.
  - `redeem`, `terminateSession` and `releaseUnused` take only `sessionId` and read everything from the session snapshot, never from the live mandate, except where termination requires the mandate's `revoked` flag.

## A2. Session storage and open rules

Session fields: `owner, agent, merchant, mandateId, maxAmount, redeemed, serviceEnd, claimWindow, claimDeadline, status`.

`openSession` requires all of the following:

- the mandate is not revoked and `block.timestamp < expiresAt` (mandate expiry blocks new sessions only)
- `0 < maxAmount <= perSessionCap`
- `mandate.used + maxAmount <= cap`
- `owner`'s free balance is at least `maxAmount`
- `serviceEnd > block.timestamp`
- `claimWindow` is within the immutable bounds `[MIN_CLAIM_WINDOW, MAX_CLAIM_WINDOW]`
- `claimDeadline = serviceEnd + claimWindow`
- `claimDeadline - block.timestamp <= MAX_SESSION_DURATION`

All three bounds are immutable constructor arguments. Use `uint64` timestamps with checked arithmetic, and revert on overflow.

## A3. Redemption, termination and release

- **Redeem:** merchant-only, allowed while `block.timestamp <= claimDeadline` (inclusive), session `Open`. Payout is `cumulative - redeemed`, with `cumulative <= maxAmount`.
- **Release:** allowed only when `block.timestamp > claimDeadline` (strictly after), or immediately via `redeem(..., close = true)`.
- **`terminateSession(sessionId)`:**
  - Owner-only, session `Open`.
  - **Requires the mandate to be revoked.** This is unchanged from the original approval.
  - Sets `claimDeadline = min(claimDeadline, block.timestamp + session.claimWindow)`.
  - **Reverts with `DeadlineNotShortened` if the result would equal the existing deadline.** That happens when called at or after `serviceEnd`, where the shortening is a no-op. This prevents the call from implying a protection it doesn't provide.
  - Never increases the deadline.
  - Does not close the session, release funds, or touch `redeemed`. Valid vouchers stay redeemable until the new `claimDeadline` (inclusive).
- **Documentation wording (README and NatSpec):** termination shortens the claim window only. It does not prove when any voucher was signed or when service occurred, and it does not cancel signatures.

## A4. Invariant assertions

The stateful invariant suite must assert at all times, across handlers for open, redeem (partial and closing), revoke, terminate, release, deposit and withdraw:

- `mandate.used <= mandate.cap` for every mandate (the consolidated spec's `limit` field, if named differently; use the consolidated spec's name)
- `session.redeemed <= session.maxAmount` for every session
- `claimDeadline` is never greater than its value at open
- all previously accepted vault-solvency and accounting invariants

## A5. Required new tests

1. Termination before `serviceEnd` strictly shortens `claimDeadline` to `now + claimWindow`, and the stored value is verified.
2. Termination at or after `serviceEnd` reverts with `DeadlineNotShortened`.
3. A valid voucher redeems successfully within the shortened window, at exactly the new `claimDeadline` (inclusive), and fails one second later.
4. Release reverts at exactly `claimDeadline` and succeeds one second after.
5. Termination without prior revocation reverts.
6. Non-owner termination reverts.
7. `openSession` with a mismatched `owner` reverts; a non-agent caller reverts; a revoked or expired mandate reverts.
8. Session IDs are unique across many opens, and an ID cannot be chosen by the caller.
9. All A2 bound violations revert, with boundary cases for `serviceEnd`, `claimWindow` min/max and `MAX_SESSION_DURATION`.

## Authorization

Codex is authorized to implement the consolidated Task 1 specification together with this amendment, effective now. Scope is unchanged: the vault contract and its Foundry tests only, with no deployment, no off-chain code and no UI. Report any residual ambiguity in the delivery notes and do not resolve it silently.
