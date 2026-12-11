import { access, copyFile } from "node:fs/promises";
import { join } from "node:path";

export function selectRehearsals<T>(runs: readonly T[], only: string | undefined): T[] {
  if (only === undefined || only === "") return [...runs];
  if (only !== "1" && only !== "2") throw new Error("rehearsal_only_invalid_expected_1_or_2");
  const selected = runs[Number(only) - 1];
  if (!selected) throw new Error("rehearsal_only_out_of_range");
  return [selected];
}

export function shouldResetForkBeforeRun(runIndex: number): boolean {
  return runIndex > 0;
}

export async function assertRehearsalOutputAvailable(rehearsalsRoot: string, id: string): Promise<void> {
  const output = join(rehearsalsRoot, id);
  try {
    await access(output);
    throw new Error("rehearsal_output_already_exists");
  } catch (error) {
    if (error instanceof Error && error.message === "rehearsal_output_already_exists") throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function preserveFailedRehearsalDatabase(databasePath: string, evidenceDir: string): Promise<void> {
  try {
    await copyFile(databasePath, join(evidenceDir, "merchant.sqlite"));
  } catch {
    // The merchant database may not have been created before a rehearsal failed.
  }
}
