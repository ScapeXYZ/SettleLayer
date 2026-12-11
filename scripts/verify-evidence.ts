import { resolve } from "node:path";
import { verifyTask2Evidence } from "../packages/settlelayer-merchant/src/evidence-verifier.js";
import { verifyAgentRunArtifact } from "../packages/settlelayer-agent/src/verifier.js";
import { verifyAttempt1ReconciliationEvidence } from "../packages/settlelayer-agent/src/attempt-1-reconciliation.js";
import { verifyAttempt1OriginalAndReconciliation, verifyOfflineTask3Evidence, verifyTask3SetupReceiptsLive } from "../packages/settlelayer-merchant/src/offline-evidence-verifier.js";

const merchantRunRequired = process.argv.includes("--merchant-run-required");
// This script is launched by the merchant workspace package script.
const repositoryRoot = resolve(process.cwd(), "../..");
function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1];
}
void (async () => {
  if (process.argv.includes("--offline")) {
    const result = await verifyOfflineTask3Evidence();
    process.stdout.write(`Offline evidence verification PASS\n${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (process.argv.includes("--live")) {
    const rpcUrl = process.env.SETTLELAYER_RPC_URL ?? "https://rpc-test.qday.info";
    const task3Setup = await verifyTask3SetupReceiptsLive(rpcUrl);
    const attempt1 = await verifyAttempt1ReconciliationEvidence({
      evidencePath: resolve(repositoryRoot, "evidence/attempts/attempt-1-reconciliation.json"),
      originalArtifactPath: resolve(repositoryRoot, "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json"),
      rpcUrl,
      vault: "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13",
      token: "0x456569838f1d43009A91ebA4263147Afd7233483",
      expectedVaultRuntimeHash: "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214",
    });
    const offline = await verifyAttempt1OriginalAndReconciliation();
    await verifyTask2Evidence({ merchantRunRequired: true, writeReports: false });
    process.stdout.write(`RPC-backed evidence verification PASS\n${JSON.stringify({ task3Setup, attempt1: { ...offline, rpcVerified: attempt1 } }, null, 2)}\n`);
    return;
  }
  await verifyTask2Evidence({ merchantRunRequired });
  const artifactPath = arg("--agent-run");
  if (artifactPath) {
    const attemptIndexPath = arg("--agent-attempt-index"); const ledgerPath = arg("--agent-ledger");
    const rpcUrl = arg("--agent-rpc") ?? process.env.SETTLELAYER_RPC_URL;
    const vault = arg("--agent-vault") ?? process.env.SETTLELAYER_VAULT_ADDRESS;
    const expectedVaultRuntimeHash = arg("--agent-vault-hash") ?? process.env.SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH;
    if (!attemptIndexPath || !ledgerPath || !rpcUrl || !vault || !expectedVaultRuntimeHash) throw new Error("agent_verifier_configuration_missing");
    if (!/^0x[\da-fA-F]{40}$/.test(vault)) throw new Error("agent_vault_address_invalid");
    const result = await verifyAgentRunArtifact({ artifactPath, attemptIndexPath, merchantLedgerPath: ledgerPath, rpcUrl,
      vault: vault as `0x${string}`, expectedVaultRuntimeHash: expectedVaultRuntimeHash as `0x${string}` });
    process.stdout.write(`Agent evidence verification PASS\n${JSON.stringify(result, null, 2)}\n`);
  }
  const reconciliationPath = arg("--attempt-1-reconciliation");
  if (reconciliationPath) {
    const rpcUrl = arg("--agent-rpc") ?? process.env.SETTLELAYER_RPC_URL;
    const vault = arg("--agent-vault") ?? process.env.SETTLELAYER_VAULT_ADDRESS;
    const token = arg("--agent-token") ?? process.env.SETTLELAYER_TOKEN_ADDRESS;
    const expectedVaultRuntimeHash = arg("--agent-vault-hash") ?? process.env.SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH;
    const originalArtifactPath = arg("--attempt-1-original") ?? "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json";
    if (!rpcUrl || !vault || !token || !expectedVaultRuntimeHash) throw new Error("reconciliation_verifier_configuration_missing");
    const result = await verifyAttempt1ReconciliationEvidence({ evidencePath: reconciliationPath, originalArtifactPath, rpcUrl,
      vault: vault as `0x${string}`, token: token as `0x${string}`, expectedVaultRuntimeHash: expectedVaultRuntimeHash as `0x${string}` });
    process.stdout.write(`Attempt 1 reconciliation evidence verification PASS\n${JSON.stringify(result, null, 2)}\n`);
  }
})().catch((error: unknown) => {
  const safeMessage = error instanceof Error ? error.message.replace(/0x[0-9a-fA-F]{64}/g, "[hash]").slice(0, 180) : "unknown_error";
  process.stderr.write(`Evidence verification FAILED (${safeMessage}); no secret values were read or emitted.\n`);
  process.exitCode = 1;
});
