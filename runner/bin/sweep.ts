// The sweep, the scheduled job of factory.yml (lib/sweep.ts): every 30 minutes, a run for each
// queue whose pending marks no run took, and a stale agent:working off. Node's own modules only:
// no install, no checkout of the target repo.
import { actionsHost, connectFromEnv, connectRuns, required } from "../../lib/env.ts";
import { refMarks } from "../../lib/pending.ts";
import { attemptName } from "../../lib/runs.ts";
import { queueOfTitle, sweep } from "../../lib/sweep.ts";
import { parseRepo } from "../../lib/subject.ts";
import { connectTrackers } from "../../lib/trackers.ts";

// The repo whose marks it sweeps: the one it runs in, as a team repo's caller does.
const repo = parseRepo(
  [process.env.FACTORY_REPO, process.env.GITHUB_REPOSITORY].find(Boolean) ?? required("GITHUB_REPOSITORY"),
);
const runId = Number(required("GITHUB_RUN_ID"));
const writer = attemptName({ id: runId, attempt: required("GITHUB_RUN_ATTEMPT") });
const { gh, login } = await connectFromEnv({ subject: { repo, key: "1" } });
try {
  const runs = connectRuns();
  const lines = await sweep({
    gh,
    trackers: connectTrackers(gh),
    appLogin: login,
    repo,
    marks: refMarks(gh, repo, writer),
    host: actionsHost(),
    activeQueues: async () => {
      const active = await runs.gh.activeRuns(runs.repo);
      return new Set(active.filter((r) => r.id !== runId).flatMap((r) => queueOfTitle(r.title) ?? []));
    },
  });
  for (const line of lines) console.log(line);
} finally {
  await gh.revokeToken();
}
