// Before the agent runs: the workspace, the state the later steps need, the task's own
// preparation, and the run's ASF tool server.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  apiUrl,
  ASF_ROOT,
  connectAsf,
  connectFromEnv,
  exportSecret,
  mask,
  mintToken,
  readRun,
  required,
  stepFiles,
} from "../../lib/env.ts";
import { begin, readState, runTag } from "../../lib/base.ts";
import { prepareRun } from "../../lib/prepare.ts";
import { runSetup, skipSetup } from "../../lib/setup.ts";
import { connectTrackers } from "../../lib/trackers.ts";
import { describeSubject, repoPath } from "../../lib/subject.ts";
import { ghPermissionsOf, handsOff, replyMark, runsSetup, toolsOf } from "../../lib/tasks.ts";
import { FACTORY_TOKEN, TOOLS_TOKEN, writeToolServer } from "../../lib/tools/config.ts";
import { issueRef } from "../../lib/github.ts";
import { prepare } from "../../lib/workspace.ts";

const run = readRun();
const files = stepFiles();
const { checkout, stateFile, inputs, logFile } = files;
const repo = repoPath(run.subject.repo);
// Begin and End work with the App's full token. The agent's git credential only reads the repo,
// and its gh, for a task whose prompt still calls gh, gets its task's own token.
const { gh, token, login } = await connectFromEnv(run);
const gitToken = await mintToken(repo, { contents: "read" });
mask(gitToken);
const ghPermissions = ghPermissionsOf(run.task);
const ghToken = ghPermissions && (await mintToken(repo, ghPermissions));
if (ghToken) await exportSecret("GH_TOKEN", ghToken);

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
await begin(run, tracker, view, stateFile, asf, branch);
await prepareRun(run, { gh, trackers, asf, dir: inputs, view }, stateFile);

// The agent's only route to the ticket tracker: a server of its own, with a token that can't push.
const state = await readState(stateFile);
if (!state) throw new Error("begin() wrote no state.");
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
  secrets: [gitToken, ...(ghToken ? [ghToken] : [])],
  env: process.env,
});

// Last, once the state is written: a setup that fails ends the run, and its end replies.
if (runsSetup(run.task)) await runSetup(checkout, logFile, process.env);
else await skipSetup(run.task, logFile);
console.log(`${run.task} on ${describeSubject(run.subject)}, branch ${branch}.`);
