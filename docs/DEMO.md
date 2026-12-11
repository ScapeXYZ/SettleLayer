# SettleLayer demo storyboard

**Format:** 90-second concise walkthrough. The official Aevum Builder Challenge page specifies a 3 to 5-minute live demo for invited finalists; use this storyboard as a short cutdown or expand it to meet the organizer's assigned slot. A recording does not replace required live attendance. Check the [official challenge page](https://qday.io/builder-challenge) for current instructions. This task does not include recording or publishing a video.

**Core rule:** show the demonstrated result within ten seconds. The six-request workflow is recorded project-operated testnet evidence, not a successful autonomous live AI run.

| Time | Screen action | Narration | Suggested caption |
|---|---|---|---|
| 0-10s | Open the Overview page. Point to six paid requests and two settlement transactions. | AI agents need paid services, but an onchain payment for every request adds friction, and an unrestricted wallet gives an agent too much power. SettleLayer recorded six paid requests and settled them in two transactions. | **6 paid requests / 2 settlement transactions** |
| 10-22s | Keep Overview open; point to the collateral and mandate steps in the lifecycle. | SettleLayer is for agent developers, service merchants, and owners who need bounded delegated spending. The owner reserves collateral and sets a merchant-specific mandate; the authorized agent opens a capped session. | **Owner-funded. Agent-authorized. Merchant-specific.** |
| 22-40s | Open Execution. Show six service requests, the 0.020 tUSD8 reservation, 0.017 tUSD8 redeemed, and 0.003 tUSD8 released. Expand Attempt 1. | The recorded workflow reserved 0.020 tUSD8. Six service requests accumulated 0.017 tUSD8 in payment, and 0.003 tUSD8 was released. This page also shows the recorded AI attempt and its actual status. | **Recorded Task 3 testnet workflow** |
| 40-55s | Open Verification. Show checkpoint and closing receipt rows, then the linked explorer transactions. | The merchant accepted cumulative vouchers. The checkpoint increment was 0.010 tUSD8; the closing increment was 0.007. Together they produce a final cumulative redemption of 0.017 tUSD8. | **0.010 + 0.007 increments = 0.017 cumulative** |
| 55-68s | On Verification, show replay, over-cap, post-close, and agent-budget regression results. Then switch to the README performance table and linked RPC receipt supplement; the accepted frontend still carries the earlier unverified setup label. | Regression tests reject replay, over-cap, post-close, and over-budget cases; these are not live refusal receipts. The full recorded lifecycle used 662,346 gas versus 271,626 for six direct transfers. At fixed two-redemption cost, crossover calculates to 15 requests, not a measured break-even; extra checkpoints can raise it. | **662,346 full lifecycle · 15 calculated requests; checkpoints excluded** |
| 68-80s | Return to Execution and expand Attempt 1. Show its failed status and reconciliation record. | The OpenAI Responses API integration is implemented. Attempt 1 selected and paid for services, but report validation failed. There is no validated live AI report, and autonomous live execution remains blocked by the RPC compatibility issue. | **AI integration implemented; live execution pending** |
| 80-90s | End on the approved SettleLayer mark and tagline. Briefly name the planned next steps. | Next we will complete safe RPC compatibility, improve onboarding, and measure the full lifecycle. SettleLayer: Consume now. Settle securely. | **SettleLayer - Consume now. Settle securely.** |

## Recording notes

- Use the accepted application pages and screenshots in the [README preview](../README.md#application-preview); do not create mock payment data.
- Keep the opening result visible long enough to read. Avoid wallet dialogs, credentials, private environment files, or signing configuration.
- On Verification, keep payment increments and cumulative redemption legible. At narrow widths, the table may scroll within its container.
- Identify live blockchain reads as read-only values captured at that moment. Prefer recorded evidence if RPC reads are unavailable.
- Describe the security panel as regression-test evidence, not an independent audit or a new attack transaction. Show the updated README benchmark table for the verified setup total; the accepted frontend predates the supplemental receipts.
- The vault is deployed on Aevum Testnet. Explorer source verification is unavailable; runtime bytecode was reproduced and matched on a local fork.
- Do not present Attempt 1 or the six-request merchant workflow as successful autonomous live AI execution. Do not imply independent customer adoption.
- No recording or publication is part of this documentation task.
