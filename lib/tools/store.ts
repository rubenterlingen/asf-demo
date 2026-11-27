// Where a run's ASF tools keep what they write beside the ticket tracker: the run log, the journal
// of the run's writes, and the mark of a write that failed the run. On Actions that is files on
// the runner, which End uploads; on the sandbox route, Upstash Redis, keyed by run, as the asf
// function keeps nothing between calls.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { command, type Redis } from "../lock.ts";
import { addToJournal, readJournal, type Done } from "./journal.ts";
import type { RunFiles } from "./scope.ts";

export type RunStore = {
  /** Adds a line to the run log, after its time. */
  log: (line: string) => Promise<void>;
  /** The run's writes, oldest first, its earlier tries' too. */
  journal: () => Promise<Done[]>;
  record: (done: Done) => Promise<void>;
  /** Why the run has failed, when a write failed it. */
  failed: () => Promise<string | undefined>;
  fail: (why: string) => Promise<void>;
};

const stamped = (line: string) => `${new Date().toISOString()} ${line}`;

export function fileStore(files: RunFiles): RunStore {
  return {
    log: (line) => {
      appendFileSync(files.runLog, `${stamped(line)}\n`);
      return Promise.resolve();
    },
    journal: () => Promise.resolve(readJournal(files.journal)),
    record: (done) => {
      addToJournal(files.journal, done);
      return Promise.resolve();
    },
    failed: () =>
      Promise.resolve(existsSync(files.failFile) ? readFileSync(files.failFile, "utf8").trim() : undefined),
    fail: (why) => {
      writeFileSync(files.failFile, `${why}\n`);
      return Promise.resolve();
    },
  };
}

/** How long Redis keeps a run's log and journal: past its retries, and the canary's read. */
const KEEP_MS = 14 * 24 * 3600_000;

/** A run's log in Redis, by its run name. */
export const runLogKey = (run: string): string => `asf-log-${run}`;

/** The run log's lines, each after its time; none when Redis has none. */
export async function readRunLog(redis: Redis, run: string): Promise<string[]> {
  return ((await command(redis, "LRANGE", runLogKey(run), "0", "-1")) as string[] | null) ?? [];
}

/**
 * The store of run `run` in Redis. Its journal goes under `journal`, which a retry shares with
 * the earlier tries of its chain (lib/tools/journal.ts journalArtifact).
 */
export function redisStore(redis: Redis, run: string, journal: string): RunStore {
  const push = async (key: string, value: string) => {
    await command(redis, "RPUSH", key, value);
    await command(redis, "PEXPIRE", key, String(KEEP_MS));
  };
  const failKey = `asf-failed-${run}`;
  return {
    log: (line) => push(runLogKey(run), stamped(line)),
    journal: async () =>
      (((await command(redis, "LRANGE", journal, "0", "-1")) as string[] | null) ?? []).map(
        (line) => JSON.parse(line) as Done,
      ),
    record: (done) => push(journal, JSON.stringify(done)),
    failed: async () => ((await command(redis, "GET", failKey)) as string | null) ?? undefined,
    fail: async (why) => {
      await command(redis, "SET", failKey, why, "PX", String(KEEP_MS));
    },
  };
}
