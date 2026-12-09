import { verifyTask2Evidence } from "../packages/settlelayer-merchant/src/evidence-verifier.js";

const merchantRunRequired = process.argv.includes("--merchant-run-required");
void verifyTask2Evidence({ merchantRunRequired }).catch((error: unknown) => {
  const safeMessage = error instanceof Error ? error.message.replace(/0x[0-9a-fA-F]{64}/g, "[hash]").slice(0, 180) : "unknown_error";
  process.stderr.write(`Evidence verification FAILED (${safeMessage}); no secret values were read or emitted.\n`);
  process.exitCode = 1;
});
