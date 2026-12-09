# Merchant API contract

JSON requests are limited by `requestBodyLimitBytes` (default 32 KiB). Paid GET signatures and identifiers are passed in request headers, never the URL. Addresses are `0x` plus 40 hex characters. Block numbers and token quantities are canonical unsigned decimal strings; amounts are atomic tUSD8 units. Unknown query parameters are rejected.

## Session registration

`POST /v1/sessions/register`

Request: `{ "sessionId": "0x<64 hex>" }`.

Response `201`: `{ sessionId, status: "open", lifecycleState: "open", agent, merchant, maxAmount, redeemed, registeredAtBlock }`. Registration enforces a minimum 5,000-unit cap and at least 300 seconds remaining to both `serviceEnd` and `claimDeadline`. Values are read at one pinned block.

`GET /v1/sessions/:id` reports local status, actual onchain status, service/deadline values, highest cumulative amount, current onchain redeemed amount, unused reservation and settlement transaction hashes. It omits voucher and close signatures. `closed_offchain` explicitly means the merchant has stopped service while the onchain session remains Open.

## Paid intelligence requests

All three paid GET endpoints carry voucher metadata in headers so signatures never appear in URL query strings. The query string carries only intelligence parameters (`address`, and where supported `fromBlock` / `toBlock`). Send `X-SettleLayer-Request-Id`, `X-SettleLayer-Session-Id`, `X-SettleLayer-Cumulative-Amount`, and `X-SettleLayer-Voucher-Signature`.

```http
GET /v1/address-summary?address=0x<40-hex-address>
X-SettleLayer-Request-Id: client-generated-id-0001
X-SettleLayer-Session-Id: 0x<64-hex-session-id>
X-SettleLayer-Cumulative-Amount: 2000
X-SettleLayer-Voucher-Signature: 0x<65-byte-EIP-712-signature>
```

`fromBlock` and `toBlock` are optional for address summary and token flows; each transfer-log range is inclusive and limited to 1,000 blocks. Token flows defaults to the configured first Aevum block through the current pinned head. Contract check accepts only `address`.

- `GET /v1/address-summary` costs `2000` atomic units and returns `{ requestId, sessionId, endpoint, price, cumulativeAmount, voucherDigest, observedAtBlock, result, settlement }`. `result` contains the normalized address, pinned block number and hash, native balance (wei decimal string), tUSD8 balance (atomic decimal string), outgoing transaction count, and `accountClassification` (`contract` when nonempty bytecode exists at that block, otherwise `eoa`). This is a code-presence observation at `observedAtBlock`, not definitive account ownership.
- `GET /v1/token-flows` costs `5000` atomic units; `result` contains address, inclusive `fromBlock`/`toBlock`, token address and decimals, `observedAtBlock` and its hash, aggregated inbound/outbound atomic amounts, transfer count, and up to ten top counterparties. Counterparties are ranked by aggregate tUSD8 transfer amount and derived from actual token Transfer logs within the requested block-pinned range. Integer fields are decimal strings.
- `GET /v1/contract-check` costs `3000` atomic units; its query accepts only `address`. `result` contains address, pinned block, `isContract`, bytecode length, bytecode Keccak-256, and opcode risk indicators. PUSH payload bytes are skipped. Indicators are not vulnerability diagnoses.

Prices are fixed by authorization: address summary `2000`, token flows `5000`, contract check `3000` atomic tUSD8 units. `/v1/pricing` publishes these prices and session policy values.

`GET /health` and `GET /v1/pricing` expose chain ID, RPC URL, vault, token, configured merchant, six-decimal token precision and the session policy. Pricing also includes the checkpoint threshold and forced-close margin.

Successful exact retries return the original stored response and `idempotent-replay: true`. Reusing a request ID with a different binding returns `409 request_id_conflict`. Invalid amount/signature, expired session, missing registration, unavailable RPC, and invalid range have structured error objects; credentials and provider error text are never returned.

## Signed closure

`POST /v1/sessions/:id/close` accepts this exact JSON body. `requestId` is bytes32, amounts are decimal strings, `expiresAt` is a safe integer Unix timestamp in seconds, and `signature` is a 65-byte EIP-712 signature. Merchant address is taken from runtime configuration, never from the body.

```json
{
  "requestId": "0x<64 hex characters>",
  "finalCumulativeAmount": "17000",
  "expiresAt": 1765000000,
  "signature": "0x<130 hex characters>"
}
```

The typed message is `CloseRequest(bytes32 sessionId,address merchant,uint256 finalCumulativeAmount,bytes32 requestId,uint64 expiresAt)` in the `SettleLayer Merchant API` version `1`, chain `44005`, configured vault domain. The session agent must sign it. Only EOA recovery is supported. `expiresAt` must be between the injected merchant `now` and `now + 300` inclusive. The 60-second clock-skew tolerance is the allowed operational clock accuracy budget; it does not widen those bounds or permit expired requests.

Verification order is: registered session; expiry; recovered snapshotted agent; current onchain session Open and merchant match; final amount equals current `highestAccepted`; replay/payload check. An unregistered session returns `404`; expiry or signer failures return `401`; amount mismatch, conflicting reuse, already-closed-without-record, or a session already closing return `409`; RPC unavailability returns `503`. On success, the complete signed request and payload hash are persisted atomically with lifecycle `closing`, settlement starts, and the API returns HTTP `202` `{ "status": "closing" }`. Exact replay returns that stored result without another redemption; request-ID reuse with a different payload returns `409`.

If `highestAccepted` equals onchain `redeemed`, no equal-cumulative redemption is submitted and local status becomes `closed_offchain`; the onchain session remains Open. Remaining collateral can be released by anyone with the contract's permissionless `releaseUnused` only after `claimDeadline`. The status endpoint distinguishes this from actual onchain `closed`.

These signed close requests are merchant API controls, not onchain guarantees. They prevent an unauthorized third party from using the merchant API to cut off the agent's active session. The vault does not validate CloseRequest signatures.
