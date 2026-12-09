import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

const sha256 = (value) => createHash("sha256").update(value).digest("hex").toUpperCase();
const artifactBytes = await readFile("contracts/out/SettleLayerVault.sol/SettleLayerVault.json");
const sourceBytes = await readFile("contracts/src/SettleLayerVault.sol");
const generatedBytes = await readFile("packages/settlelayer-offchain/src/generated/settleLayerVaultAbi.ts");
const artifact = JSON.parse(artifactBytes.toString("utf8"));
const generatedText = generatedBytes.toString("utf8");
const startToken = "export const settleLayerVaultAbi = ";
const endToken = " as const satisfies Abi;";
const start = generatedText.indexOf(startToken);
const end = generatedText.indexOf(endToken, start + startToken.length);
if (start < 0 || end < 0) throw new Error("generated ABI export not found");
const generatedAbi = JSON.parse(generatedText.slice(start + startToken.length, end));
const frozenSourceSha256 = sha256(sourceBytes);
const expectedSourceSha256 = "E7144DA115C26DF056B03B59CE145E1710F5E2829717884E587497F2214F00E4";
const tagCommit = execFileSync("git", ["rev-parse", "settlelayer-vault-v0.1.0^{commit}"], { encoding: "utf8" }).trim();
const report = {
  frozenSourceSha256,
  expectedFrozenSourceSha256: expectedSourceSha256,
  frozenSourceMatch: frozenSourceSha256 === expectedSourceSha256,
  frozenTagCommit: tagCommit,
  expectedFrozenTagCommit: "ec03c1f185a6d03f0c02e127cb916f6676e014fa",
  frozenTagMatch: tagCommit === "ec03c1f185a6d03f0c02e127cb916f6676e014fa",
  foundryArtifactSha256: sha256(artifactBytes),
  canonicalExtractedAbiSha256: sha256(JSON.stringify(artifact.abi, null, 2)),
  generatedAbiSourceFileSha256: sha256(generatedBytes),
  abiEntryCount: artifact.abi.length,
  abiStructurallyEqual: isDeepStrictEqual(artifact.abi, generatedAbi),
};
console.log(JSON.stringify(report, null, 2));
if (!report.frozenSourceMatch || !report.frozenTagMatch || !report.abiStructurallyEqual) process.exitCode = 1;
