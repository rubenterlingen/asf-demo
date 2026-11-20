// Uploads the run's log: to Actions on a runner, or to a directory (ASF_ARTIFACT_DIR) in tests.
import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const RETENTION_DAYS = 30;

export async function uploadLog(file: string, name: string): Promise<boolean> {
  if (!existsSync(file)) return false;
  const directory = process.env.ASF_ARTIFACT_DIR;
  if (directory) {
    await mkdir(join(directory, name), { recursive: true });
    await copyFile(file, join(directory, name, basename(file)));
    return true;
  }
  /* c8 ignore next 3: only reachable on an Actions runner */
  const { DefaultArtifactClient } = await import("@actions/artifact");
  await new DefaultArtifactClient().uploadArtifact(name, [file], dirname(file), {
    retentionDays: RETENTION_DAYS,
  });
  return true;
}
