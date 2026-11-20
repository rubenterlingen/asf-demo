// Step 4 of the composite action: the status comment at the start of a run, and `agent:working`.
import { writeFileSync } from "node:fs";
import { github, readSubject, statusLine } from "./github.ts";
import { diffInput, parseMarker, renderStatus, startRun } from "./marker.ts";
import { STATE_FILE, type State } from "./paths.ts";

const repo = process.env.ASF_REPO!;
const number = Number(process.env.ASF_NUMBER);
const task = process.env.ASF_TASK!;
const gh = github(process.env.GH_TOKEN!);

const { snapshot, status } = await readSubject(gh, repo, number);
const previous = parseMarker(status?.body);
const marker = startRun(previous, snapshot, task, process.env.GITHUB_RUN_ID!);
const body = renderStatus(statusLine(task, "🟡 running"), marker);

const comment = status
  ? await gh.rest<{ id: number }>("PATCH", `/repos/${repo}/issues/comments/${status.id}`, { body })
  : await gh.rest<{ id: number }>("POST", `/repos/${repo}/issues/${number}/comments`, { body });

if (process.env.ASF_INTERRUPTIBLE === "false") {
  await gh.rest("POST", `/repos/${repo}/issues/${number}/labels`, { labels: ["agent:working"] });
}

const state: State = { statusCommentId: comment.id, handled: diffInput(previous, snapshot).handled };
writeFileSync(STATE_FILE, JSON.stringify(state));
console.log(`Run ${marker.runs[task]} of ${task} since the last human input.`);
