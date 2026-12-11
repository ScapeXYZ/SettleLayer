# Merchant fork integration timeout

Date: 2026-12-11

The opt-in merchant HTTP/SQLite fork integration was run against local Anvil 1.7.1, pinned to the official Aevum RPC at block 5,224,939 and chain ID 44005. It failed after approximately 48.7 seconds with `local_fork_rpc_failed` (1 test, 0 passed, 1 failed, 0 skipped).

When Anvil was stopped, its diagnostic reported a timeout while requesting account state from `https://rpc-test.qday.info`. This is recorded as an RPC-timeout failure; it is not a passing integration result. The test used local fork state only. No transaction was broadcast to Aevum, and this was not a real-model rehearsal.

The two opt-in agent fork integration tests passed separately with the fake model (2 passed, 0 failed, 0 skipped). They do not change the merchant integration's failed status.
