import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(app, "..");
const temp = await mkdtemp(join(tmpdir(), "settlelayer-invalid-artifact-copy-"));
const evidenceNames = ["deployment.json", "merchant-run.json", "receipts.json", "decoded-events.generated.json", "historical-states.json",
  "verification-report.json", "initial-approval-receipt.json", "initial-approval-state.json", "raw-receipts.json"];
const originalMerchantRun = await readFile(join(repo, "evidence/merchant-run.json"));

try {
  const copiedWeb = join(temp, "web");
  await mkdir(join(copiedWeb, "scripts"), { recursive: true });
  await mkdir(join(copiedWeb, "src/generated"), { recursive: true });
  await mkdir(join(temp, "evidence"), { recursive: true });
  await mkdir(join(temp, "contracts/test/evidence"), { recursive: true });
  await copyFile(join(app, "scripts/build-data.mjs"), join(copiedWeb, "scripts/build-data.mjs"));
  for (const name of evidenceNames.filter((item) => item !== "merchant-run.json")) {
    await copyFile(join(repo, "evidence", name), join(temp, "evidence", name));
  }
  await writeFile(join(temp, "evidence/merchant-run.json"), '{"version":2,"chainId":1,"session":{},"paidRequests":[],"settlements":[]}');
  await copyFile(join(repo, "contracts/test/evidence/task3-nonfork.log"), join(temp, "contracts/test/evidence/task3-nonfork.log"));

  const result = spawnSync(process.execPath, [join(copiedWeb, "scripts/build-data.mjs")], { cwd: temp, encoding: "utf8",
    env: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" } });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status === 0 || !output.includes("merchant-run.json: schema validation failed")) {
    throw new Error(`FAIL invalid-artifact injection: expected isolated build rejection, status=${result.status}\n${output}`);
  }
  const currentMerchantRun = await readFile(join(repo, "evidence/merchant-run.json"));
  if (!originalMerchantRun.equals(currentMerchantRun)) throw new Error("FAIL invalid-artifact injection: source evidence changed");
  console.log("PASS invalid-artifact injection: isolated temporary evidence copy rejected without changing source evidence");
  console.log(output.trim().split(/\r?\n/).at(-1));
} finally {
  await rm(temp, { recursive: true, force: true });
}
