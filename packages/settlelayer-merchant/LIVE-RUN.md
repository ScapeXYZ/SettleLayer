# Owner live-run procedure (prepared, not executed)

No live transaction has been broadcast. The helper is owner controlled and has a hard acknowledgment gate. Keep the merchant runtime and agent signer in separate processes and configurations: the merchant uses only its dedicated merchant configuration and signing key; the runner uses the agent key file and never starts or configures the merchant service. Owner deposit, mandate creation, and session opening remain separate Cast operations.

## Preflight

Start the merchant service using the dedicated JSON configuration described in [README.md](README.md). Confirm `/health`, `/v1/pricing`, and `/v1/sessions/<id>` show Aevum chain `44005`, the configured vault and tUSD8 address, prices `2000/5000/3000`, an Open session, the intended snapshotted agent, a `20000` reservation, and zero redeemed. Register the session if required. Confirm the checkpoint and close settler are enabled only after reviewing the dedicated merchant key file and runtime config. Do not proceed if any value differs.

Create a separate live-run JSON file (outside the repository) with this shape. It contains no private key:

```json
{
  "apiUrl": "https://merchant.example",
  "sessionId": "0x<64-hex-session-id>",
  "targetAddress": "0x<40-hex-address>",
  "vaultAddress": "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13",
  "tokenAddress": "0x456569838f1d43009A91ebA4263147Afd7233483",
  "merchantAddress": "0x<configured-merchant-address>",
  "agentKeyFile": "C:\\secure\\settlelayer\\agent-testnet.key",
  "databaseFile": "C:\\secure\\settlelayer\\merchant.sqlite",
  "evidenceFile": "C:\\dev\\settlelayer\\app\\evidence\\merchant-run.json"
}
```

The runner reads its agent key only from `agentKeyFile`; never put the key in command arguments, environment variable values, or logs. Use an isolated agent-controlled shell. The merchant service must already be running separately with its own `SETTLELAYER_MERCHANT_CONFIG`. Do not expose signed raw transactions; this runner does not create or print them.

## Exact execution

The owner starts the helper only after reviewing the preflight. It sends six paid GET requests and waits up to 120 seconds for the checkpoint at `10000` before continuing. It then sends the agent-signed close request and waits up to 120 seconds for the closing redemption at `17000`. Both polls stop on timeout; no additional request is sent after an unsuccessful checkpoint.

```powershell
$env:SETTLELAYER_LIVE_RUN_CONFIG = 'C:\secure\settlelayer\live-run.config.json'
$env:SETTLELAYER_EXECUTE_LIVE_RUN = 'I_REVIEWED_THE_PREFLIGHT'
pnpm.cmd --filter @settlelayer/merchant live:run
Remove-Item Env:\SETTLELAYER_EXECUTE_LIVE_RUN
Remove-Item Env:\SETTLELAYER_LIVE_RUN_CONFIG
```

Sequence: address summary `2000`; token flows `7000`; contract check `10000`; confirm checkpoint receipt; address summary `12000`; address summary `14000`; contract check `17000`; agent-signed close; confirm close redemption. Total merchant payment is `17000` atomic units and unused reservation is `3000` atomic units from the `20000` cap.

After successful closure the helper exports the six actual ledger request rows and service responses (offchain merchant records), the persisted signed close and original acceptance timestamp, the two fetched raw RPC receipts, settlement transaction metadata, block-pinned historical session/mandate/balance snapshots, and measured redemption gas to `evidence/merchant-run.json`. It then calls the same independent verifier. Onchain-verifiable facts are the signatures, transactions, receipts, decoded vault events, and historical RPC state; endpoint service responses and acceptance records remain offchain merchant records. Existing evidence is never overwritten (`wx` create-only behavior).

To verify later, from the repository root:

```powershell
pnpm.cmd --filter @settlelayer/merchant verify:merchant-run
```

This explicit mode fails if `evidence/merchant-run.json` is missing. It fetches all recorded transaction receipts again from Aevum RPC, rechecks their transactions and accounting, and rejects inconsistent evidence. The helper and verification command were prepared only; neither has been run against the live service.
