# Real-model local fork rehearsals

Both rehearsals use the pinned model `gpt-5.4-mini-2026-03-17`, randomly generated Anvil disposable accounts, and separate evidence roots under `rehearsals/`. Merchant configuration, signer key, and SQLite database are created in an isolated temporary directory. On failure, the database is copied into that rehearsal's evidence directory before temporary files are removed. The harness refuses owner, agent, or merchant signing-key environment variables. Every transaction path checks exact `127.0.0.1`, chain ID 44005, Anvil node identity, fork origin, fork block, and actor membership before sending.

Provide `OPENAI_API_KEY` through the approved secret manager for the process, then run. The harness starts a private Anvil process with a freshly generated in-memory mnemonic and refuses to attach to an existing RPC process.

```powershell
$env:SETTLELAYER_LOCAL_FORK_RPC = 'http://127.0.0.1:18545'
pnpm.cmd --filter @settlelayer/agent-contract rehearse:forks
```

By default, the harness runs two separate reset-and-run cycles: vault activity and bytecode due diligence, then tUSD8 token activity and bytecode due diligence. Set `SETTLELAYER_REHEARSAL_ONLY` to `1` or `2` to run only that rehearsal. The selector validates before Anvil starts and preflights the selected evidence directory; an existing output directory is rejected, never overwritten. Rehearsal 2 uses `checkpointAmount=20001` so its close is exercised through a closing redemption.

The harness requires at least three accepted paid services, three validated findings, signed-close acceptance, a confirmed closing redemption or verified permissionless release as appropriate, reconciled accounting, verified merchant ledger and chain receipts, and nonzero real-model input/output token usage. Each invocation gets a unique batch ID and writes separate artifacts under `rehearsals/`; rerunning after a correction therefore preserves earlier failed rehearsal evidence and creates fresh output. None are added to the live attempts index.

PowerShell command for Rehearsal 2 only:

```powershell
$env:SETTLELAYER_REHEARSAL_ONLY = '2'
pnpm.cmd --filter @settlelayer/agent-contract rehearse:forks
Remove-Item Env:SETTLELAYER_REHEARSAL_ONLY
```
