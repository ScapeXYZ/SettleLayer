import { verifyTask2Evidence } from "../packages/settlelayer-merchant/src/evidence-verifier.js";
import { verifyAgentRunArtifact } from "../packages/settlelayer-agent/src/verifier.js";

const merchantRunRequired = process.argv.includes("--merchant-run-required");
function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1];
}
void (async () => {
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
})().catch((error: unknown) => {
  const safeMessage = error instanceof Error ? error.message.replace(/0x[0-9a-fA-F]{64}/g, "[hash]").slice(0, 180) : "unknown_error";
  process.stderr.write(`Evidence verification FAILED (${safeMessage}); no secret values were read or emitted.\n`);
  process.exitCode = 1;
});
