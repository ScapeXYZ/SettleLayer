# SettleLayer merchant runtime

This is a separate off-chain package. It reuses the frozen vault ABI and EIP-712 voucher verifier from `@settlelayer/offchain`; it does not modify or deploy the vault.

## Local configuration

Copy `merchant.config.example.json` to a dedicated merchant configuration file and set `SETTLELAYER_MERCHANT_CONFIG` to its path. The runtime does not load `.env`, dotenv files, or the repository root `.env`. Put the merchant signing key in the separate file named by `signerKeyFile`; only `src/settlement/settler.ts` reads that file. Keep both files outside source control. The SQLite database and its WAL/SHM sidecars are ignored.

The public API is configured for Aevum chain ID 44005, HTTPS RPC, the supplied vault and tUSD8 deployment, and six decimals. The API uses legacy transactions through the settler module. RPC calls use timeouts and polling; no WebSocket transport is used.

## Price schedule

Claude's approved prices are fixed: address summary 2,000, token flows 5,000, and contract inspection 3,000 atomic tUSD8 units. The checkpoint threshold is configurable and defaults to 10,000. Amounts are decimal strings at API and persistence boundaries and `bigint` internally.

## Signed close authorization

The merchant can close a session itself. The signed close protocol authenticates the session's snapshotted agent and its acknowledgement of the final cumulative amount, preventing a third party from prematurely cutting off an active session. It is a merchant API control, not an onchain guarantee: the vault does not know about CloseRequest signatures and independently verifies the agent's voucher and merchant caller for `redeem(..., close=true)`.

The agent signs the exact `CloseRequest` EIP-712 fields and `SettleLayer Merchant API` domain. The merchant configuration supplies the typed-data verifier address. The HTTP close accepts only when `now <= expiresAt <= now + 300` using the injected merchant clock. The stated 60-second clock-skew tolerance is an operational accuracy budget for that clock; it does not widen either expiry bound or create post-expiry grace. If clock error may exceed 60 seconds, synchronize the merchant clock before accepting requests.

Accepted requests and payload hashes are persisted atomically with the `closing` lifecycle. Exact same-payload retries return the stored 202 result; conflicting request-ID reuse is rejected. The close response is `{ "status": "closing" }`. The status endpoint separately reports actual onchain status. If the highest accepted amount is already redeemed, the service records `closed_offchain` and sends no equal-cumulative transaction. Any remainder stays reserved until `claimDeadline`; after that, anyone may call the contract's permissionless `releaseUnused` function.

The owner-controlled `live:run` helper in [LIVE-RUN.md](LIVE-RUN.md) uses a separate agent key file and a separately running merchant process. It is gated by an explicit owner acknowledgment and was prepared but not executed. A produced `evidence/merchant-run.json` contains the six paid ledger records and service responses, the complete signed CloseRequest and original acceptance time, checkpoint and closing transaction receipts, and historical RPC accounting. Service records are offchain evidence; signatures, transactions, receipts, decoded vault events, and historical chain state are independently verifiable onchain evidence. `verify:merchant-run` explicitly requires the file and verifies endpoint prices, unique request IDs, voucher and close digests/signers, cumulative conservation, settlement calldata/receipts/events, historical balances and mandate accounting, and benchmark gas. It evaluates close expiry using the recorded acceptance timestamp, not the verifier's current clock.

When the highest accepted voucher equals on-chain `redeemed`, the settler records the observed amount and status and does not submit an equal-cumulative closing redemption. An open session's remaining reservation can be released after `claimDeadline` by `releaseUnused` (strictly after the deadline); until then it remains reserved.

A session can be closed early only by a closing redemption that includes a new voucher increment. If everything authorized has already been redeemed, unused collateral is released only after claimDeadline through permissionless release.

## License and attribution

MIT license; SettleLayer vault and starter-kit-derived material retains the PQA Labs attribution in the repository `NOTICE.md`. No OpenAI request is made by this runtime.
