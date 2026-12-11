import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildEvidenceFieldCatalog, validateReportAgainstEvidence, type RunArtifact } from "../src/index.js";

const fixturePath = new URL("./fixtures/agent-run.synthetic.json", import.meta.url);
const at = (root: unknown, path: string): unknown => path.split(".").reduce<unknown>((value, part) => {
  assert.ok(value !== null && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, part));
  return (value as Record<string, unknown>)[part];
}, root);

test("unsupported findings stay rejected; catalog paths resolve exactly", async () => {
  const artifact = JSON.parse(await readFile(fixturePath, "utf8")) as RunArtifact;
  const unsupported = Array.from({ length: 5 }, (_, index) => ({ findingId: `unsupported-${index}`, title: "Unsupported", statement: "No matching evidence.",
    citations: [{ evidenceId: "missing-evidence", field: "unknown.field", value: index }] }));
  const attempted = validateReportAgainstEvidence({ summary: "Regression fixture", findings: unsupported, rejectedFindings: [] }, artifact.evidence);
  assert.equal(attempted.accepted.length, 0);
  assert.equal(attempted.rejected.length, 5);
  assert.ok(attempted.rejected.every((item) => item.rejectionReasons.includes("unknown_evidence")));

  const catalog = buildEvidenceFieldCatalog(artifact.evidence);
  for (const record of artifact.evidence) {
    const entry = catalog.find((item) => item.evidenceId === record.evidenceId)!;
    assert.ok(entry.fields.length > 0);
    for (const leaf of entry.fields) assert.deepEqual(leaf.value, at(record.result, leaf.field));
  }
  const summary = artifact.evidence.find((record) => record.toolName === "address_summary")!;
  const contract = artifact.evidence.find((record) => record.toolName === "contract_check")!;
  assert.equal(catalog.find((entry) => entry.evidenceId === summary.evidenceId)?.fields.find((leaf) => leaf.field === "tusd8.transferCountInRange")?.value,
    summary.result.kind === "address_summary" ? summary.result.tusd8.transferCountInRange : undefined);
  if (contract.result.kind === "contract_check" && contract.result.indicators.length) {
    assert.equal(catalog.find((entry) => entry.evidenceId === contract.evidenceId)?.fields.find((leaf) => leaf.field === "indicators.0")?.value, contract.result.indicators[0]);
  }
  const pass = validateReportAgainstEvidence({ summary: "Catalog citations", findings: [{ findingId: "catalog", title: "Count", statement: "Recorded transfer count.", citations: [
    { evidenceId: summary.evidenceId, field: "tusd8.transferCountInRange", value: (summary.result as { tusd8: { transferCountInRange: string } }).tusd8.transferCountInRange },
  ] }], rejectedFindings: [] }, artifact.evidence);
  assert.equal(pass.accepted.length, 1);
  const badCitations = [
    { evidenceId: summary.evidenceId, field: "tusd8.transferCountInRange", value: "wrong" },
    { evidenceId: "unknown-evidence", field: "accountClassification", value: "contract" },
    { evidenceId: summary.evidenceId, field: "tusd8.noSuchPath", value: "0" },
    { evidenceId: summary.evidenceId, field: "__proto__.polluted", value: "x" },
  ];
  for (const [index, citation] of badCitations.entries()) {
    const rejected = validateReportAgainstEvidence({ summary: "bad", findings: [{ findingId: `bad-${index}`, title: "Bad", statement: "Bad citation.", citations: [citation] }], rejectedFindings: [] }, artifact.evidence);
    assert.equal(rejected.accepted.length, 0);
    assert.equal(rejected.rejected.length, 1);
  }
});
