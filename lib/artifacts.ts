// Uploads the run's log and its tool server's journal: to Actions on a runner, or to a directory
// (FACTORY_ARTIFACT_DIR) in tests. Downloads an earlier run's log from Actions, for a retro, and an
// earlier try's journal, for its retry.
import { existsSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { FactoryRepo } from "./github.ts";
import { unzip } from "./zip.ts";

/** The artifact that holds a run attempt's Sandcastle log, by its name in the replies' tags. */
export const logArtifact = (run: string): string => `sandcastle-log-${run}`;

const RETENTION_DAYS = 30;

export async function uploadLog(file: string, name: string): Promise<boolean> {
  if (!existsSync(file)) return false;
  const directory = process.env.FACTORY_ARTIFACT_DIR;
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

/** Puts the log of run attempt `run` in `dir`; false when Actions has none, as after its retention. */
export async function downloadLog(factory: FactoryRepo, run: string, dir: string): Promise<boolean> {
  const zip = await factory.gh.downloadArtifact(factory.repo, logArtifact(run));
  if (!zip) return false;
  await mkdir(dir, { recursive: true });
  for (const file of unzip(zip)) await writeFile(join(dir, basename(file.name)), file.data);
  return true;
}

/** The journal the newest run of artifact `name` uploaded, as its text; undefined when there is none. */
export async function downloadJournal(factory: FactoryRepo, name: string): Promise<string | undefined> {
  const zip = await factory.gh.downloadArtifact(factory.repo, name);
  return zip ? unzip(zip)[0]?.data.toString("utf8") : undefined;
}
