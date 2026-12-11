import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertRehearsalOutputAvailable, preserveFailedRehearsalDatabase, selectRehearsals, shouldResetForkBeforeRun } from "../src/rehearsal-selection.js";

const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");

test("Rehearsal 2-only selector preserves existing evidence and refuses output collisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "settlelayer-rehearsal-selector-"));
  const r1 = { id: "batch-01-vault-risk", checkpointAmount: 10_000n };
  const r2 = { id: "batch-02-token-activity", checkpointAmount: 20_001n };
  const r1Directory = join(root, r1.id);
  const r2Directory = join(root, r2.id);
  const r1Files = ["agent-run.json", "attempts-index.json", "closing-mode.json"];
  try {
    await mkdir(r1Directory, { recursive: true });
    await mkdir(r2Directory, { recursive: true });
    for (const [index, name] of r1Files.entries()) await writeFile(join(r1Directory, name), `preserved-r1-${index}`, { flag: "wx" });
    await writeFile(join(r2Directory, "existing.json"), "preserved-r2", { flag: "wx" });

    const beforeR1 = await Promise.all(r1Files.map(async (name) => sha256(await readFile(join(r1Directory, name)))));
    const beforeR2 = sha256(await readFile(join(r2Directory, "existing.json")));
    assert.deepEqual(selectRehearsals([r1, r2], "2"), [r2]);
    assert.equal(selectRehearsals([r1, r2], "2")[0]!.checkpointAmount, 20_001n);
    assert.equal(shouldResetForkBeforeRun(0), false, "a selected run starts from the freshly spawned pinned fork");
    assert.equal(shouldResetForkBeforeRun(1), true, "the second run resets to guarantee isolation from the first");
    await assert.rejects(assertRehearsalOutputAvailable(root, r2.id), /rehearsal_output_already_exists/);
    await assert.rejects(assertRehearsalOutputAvailable(root, r1.id), /rehearsal_output_already_exists/);
    assert.deepEqual(await Promise.all(r1Files.map(async (name) => sha256(await readFile(join(r1Directory, name))))), beforeR1);
    assert.equal(sha256(await readFile(join(r2Directory, "existing.json"))), beforeR2);
    assert.deepEqual(selectRehearsals([r1, r2], undefined), [r1, r2]);
    assert.throws(() => selectRehearsals([r1, r2], "3"), /rehearsal_only_invalid/);
    const tempDatabase = join(root, "temporary-merchant.sqlite");
    const preservedDatabase = join(r2Directory, "merchant.sqlite");
    await writeFile(tempDatabase, "failed-run-sqlite-bytes", { flag: "wx" });
    await preserveFailedRehearsalDatabase(tempDatabase, r2Directory);
    assert.equal(sha256(await readFile(preservedDatabase)), sha256(await readFile(tempDatabase)));
    process.stdout.write("REHEARSAL_SELECTOR_PASS only=2 selected=1 checkpointAmount=20001 existing-output-rejected R1-evidence-hashes-unchanged failed-database-copy=PASS\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
