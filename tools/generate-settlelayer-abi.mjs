import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifactPath = resolve(
  repoRoot,
  process.argv[2] ?? "contracts/out/SettleLayerVault.sol/SettleLayerVault.json",
);
const sourcePath = resolve(repoRoot, "contracts/src/SettleLayerVault.sol");
const outputPath = resolve(
  repoRoot,
  "packages/settlelayer-offchain/src/generated/settleLayerVaultAbi.ts",
);

const [artifactText, sourceText] = await Promise.all([
  readFile(artifactPath, "utf8"),
  readFile(sourcePath),
]);
const artifact = JSON.parse(artifactText);
if (!Array.isArray(artifact.abi)) throw new TypeError(`No ABI array in ${artifactPath}`);

const sourceSha256 = createHash("sha256").update(sourceText).digest("hex");
const content = `/* eslint-disable */\n// Generated from ${artifactPath.replaceAll("\\", "/")} by tools/generate-settlelayer-abi.mjs.\n// Frozen Solidity source SHA-256: ${sourceSha256}\nimport type { Abi } from "viem";\n\nexport const settleLayerVaultAbi = ${JSON.stringify(artifact.abi, null, 2)} as const satisfies Abi;\n\nexport type SettleLayerVaultAbi = typeof settleLayerVaultAbi;\n`;

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, content, "utf8");
console.log(`Generated ${outputPath}`);
console.log(`Source SHA-256 ${sourceSha256}`);
