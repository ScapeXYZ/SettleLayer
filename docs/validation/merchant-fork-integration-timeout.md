# Merchant fork integration timeout

Date: 2026-12-11

The opt-in merchant HTTP/SQLite fork integration was run against local Anvil 1.7.1, pinned to the official Aevum RPC at block 5,224,939 and chain ID 44005. It failed after approximately 48.7 seconds with `local_fork_rpc_failed` (1 test, 0 passed, 1 failed, 0 skipped).

When Anvil was stopped, its diagnostic reported a timeout while requesting account state from `https://rpc-test.qday.info`. This is recorded as an RPC-timeout failure; it is not a passing integration result. The test used local fork state only. No transaction was broadcast to Aevum, and this was not a real-model rehearsal.

The two opt-in agent fork integration tests passed separately with the fake model (2 passed, 0 failed, 0 skipped). They do not change the merchant integration's failed status.

## Post-submission targeted rerun

Date: 2026-12-11

Tested source commit: `0fd1b48739656adfa946955108de277ca767fd14` (`post-submission/full-stack-development`). Anvil 1.7.1 was started against the exact official RPC and pinned block 5,224,939; its local endpoint returned chain ID 44005. The opt-in merchant HTTP/SQLite integration was rerun with disposable Anvil actors and failed again after 47.27 seconds (44 tests total: 43 passed, 1 failed, 0 skipped). The failure was `local_fork_rpc_failed` at the initial `anvil_reset`, before any test transaction, merchant registration, paid service request, or settlement occurred.

Anvil's startup diagnostic was `failed to create genesis` while fetching account state for `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`; the request to `https://rpc-test.qday.info/` timed out at Anvil's 45-second default timeout. No transaction was broadcast to Aevum. This remains a failed integration retest and an upstream RPC availability limitation; it is not classified as passing.

Other checks at the same source commit: merchant suite without the opt-in integration, 43 passed / 0 failed / 1 skipped; agent suite, 77 passed / 0 failed / 2 skipped; workspace typecheck, passed for all six selected projects. The skip counts are the two agent fork integrations and the merchant integration in the non-opt-in run. The real-model Rehearsal 2 was not run.

A separate read-only `verifyDeployment` call against the official RPC subsequently passed: chain ID 44005, pinned vault runtime hash, vault token address, six token decimals, and EIP-712 domain all matched. This successful live identity preflight does not change the failed fork integration result.
