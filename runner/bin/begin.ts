// Before the agent runs: the workspace, the state the later steps need, the task's own
// preparation, and the run's ASF tool server.
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  apiUrl,
  ASF_ROOT,
  connectAsf,
  connectFromEnv,
  mask,
  mintToken,
  readRun,
  required,
  stepFiles,
} from "../../lib/env.ts";
import { downloadJournal } from "../../lib/artifacts.ts";
import { begin, readState, runName, runTag, writeState } from "../../lib/base.ts";
import { earlierWrites, journalArtifact, readJournal } from "../../lib/tools/journal.ts";
import { prepareRun } from "../../lib/prepare.ts";
import { runSetup, skipSetup } from "../../lib/setup.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import { describeSubject, repoPath } from "../../lib/subject.ts";
import { handsOff, replyMark, runsSetup, toolsOf } from "../../lib/tasks.ts";
import { writeToolServer } from "../../lib/tools/config.ts";
import { FACTORY_TOKEN, TOOLS_TOKEN } from "../../lib/tools/scope.ts";
import { issueRef } from "../../lib/github.ts";
import { prepare } from "../../lib/workspace.ts";

const run = readRun();
const files = stepFiles();
const { checkout, stateFile, inputs, logFile } = files;
const repo = repoPath(run.subject.repo);
// Begin and End work with the App's full token. The agent's git credential only reads the repo;
// everything else it does goes through the run's ASF tool server.
const { gh, token, login } = await connectFromEnv(run);
const gitToken = await mintToken(repo, { contents: "read" });
mask(gitToken);

const trackers = connectTrackers(gh);
const tracker = trackers.of(run.subject);
const view = await tracker.read(run.subject);
const { branch } = await prepare({
  task: run.task,
  subject: run.subject,
  kind: view.kind,
  headRef: view.headRef,
  serverUrl: required("GITHUB_SERVER_URL"),
  token,
  agentToken: gitToken,
  app: { login, id: await gh.userId(login) },
  checkout,
  home: homedir(),
  asfRoot: ASF_ROOT,
});
const asf = connectAsf();
await writeState(stateFile, await begin(run, tracker, view, asf, branch));
await prepareRun(run, { gh, trackers, asf, dir: inputs, view }, stateFile);

// The agent's only route to the ticket tracker: a server of its own, with a token that can't push.
let state = await readState(stateFile);
if (!state) throw new Error("begin() wrote no state.");
// A retry carries on its own chain's journal, by the working comment it was handed: its prompt
// lists what the earlier tries did, and the tools refuse an exact repeat of it.
const carried =
  run.try > 1 && run.workingComment
    ? await downloadJournal(
        asf,
        journalArtifact(describeSubject(run.subject), run.task, run.workingComment),
      ).catch((error: unknown) => {
        console.error("The earlier try's journal is unknown:", error);
        return undefined;
      })
    : undefined;
if (carried) {
  await writeFile(files.toolsJournal, carried);
  const earlier = earlierWrites(readJournal(files.toolsJournal));
  if (earlier) state = { ...state, earlier };
  await writeState(stateFile, state);
}
const toolsToken = await mintToken(repo, TOOLS_TOKEN);
mask(toolsToken);
// A retro files its factory tickets in ASF's own repo: only its server gets a token there, which
// writes issues and reads nothing the tools offer.
const filesFactoryTickets = toolsOf(run.task).includes("file_retro_ticket");
const factoryToken = filesFactoryTickets ? await mintToken(asf.repo, FACTORY_TOKEN) : undefined;
if (factoryToken) mask(factoryToken);
const runLogs = join(inputs, "logs");
await writeToolServer({
  scope: {
    task: run.task,
    run: runName(run),
    subject: run.subject,
    apiUrl: apiUrl(),
    serverUrl: required("GITHUB_SERVER_URL"),
    replyTag: runTag(run, state, replyMark(run.task)),
    ...(handsOff(run.task) ? { handoffTag: runTag(run, state, "handoff") } : {}),
    ...(state.workingCommentId === undefined
      ? {}
      : {
          workingComment: {
            id: state.workingCommentId,
            ...(state.workingCommentThread === undefined ? {} : { thread: state.workingCommentThread }),
          },
        }),
    branch,
    ...(view.kind === "pr" ? { head: (await gh.pull(issueRef(run.subject))).headOid } : {}),
    runLog: logFile,
    journal: files.toolsJournal,
    failFile: files.toolsFailed,
    ...(existsSync(runLogs) ? { runLogs } : {}),
    ...(factoryToken ? { factory: asf.repo } : {}),
  },
  scopeFile: files.toolsScope,
  configFile: files.mcpConfig,
  token: toolsToken,
  ...(factoryToken ? { factoryToken } : {}),
  secrets: [gitToken],
  env: process.env,
});

// Last, once the state is written: a setup that fails ends the run, and its end replies.
if (runsSetup(run.task)) await runSetup(checkout, logFile, process.env);
else await skipSetup(run.task, logFile);
console.log(`${run.task} on ${describeSubject(run.subject)}, branch ${branch}.`);
