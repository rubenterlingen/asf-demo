// Step 6 of the composite action. Runs as a post step, so also after a failure or cancellation.
// Each part runs even when an earlier one fails; the step fails at the end if any did.
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DefaultArtifactClient } from "@actions/artifact";
import { github, statusLine } from "./github.ts";
import { parseMarker, renderStatus } from "./marker.ts";
import { LOG_FILE, RESULT_FILE, STATE_FILE, type Result, type State } from "./paths.ts";

const input = (name: string) => process.env[`INPUT_${name.toUpperCase()}`] ?? "";
const repo = input("repo");
const number = input("number");
const task = input("task");
const interruptible = input("interruptible") === "true";
const gh = github(input("token"));

let failed = false;
async function attempt(what: string, work: () => Promise<unknown>) {
  try {
    await work();
  } catch (error) {
    failed = true;
    console.error(`Couldn't ${what}:`, error);
  }
}

const result = existsSync(RESULT_FILE) ? (readFileSync(RESULT_FILE, "utf8") as Result) : undefined;
const state = existsSync(STATE_FILE) ? (JSON.parse(readFileSync(STATE_FILE, "utf8")) as State) : undefined;

await attempt("upload the log", async () => {
  if (!existsSync(LOG_FILE)) return console.log("No log to upload.");
  const name = `sandcastle-log-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  await new DefaultArtifactClient().uploadArtifact(name, [LOG_FILE], dirname(LOG_FILE), { retentionDays: 30 });
});

// Without a state file, the run stopped before it wrote the status comment or set any label.
if (state) {
  let labels: string[] = [];
  await attempt("read the labels", async () => {
    const found = await gh.rest<{ name: string }[]>("GET", `/repos/${repo}/issues/${number}/labels`);
    labels = found.map((label) => label.name);
  });
  const pending = !interruptible && labels.includes("agent:input-pending");

  await attempt("update the status comment", async () => {
    const path = `/repos/${repo}/issues/comments/${state.statusCommentId}`;
    const comment = await gh.rest<{ body: string }>("GET", path);
    const marker = parseMarker(comment.body);
    // A run that started after this one (a work run cancels a comment response) owns the comment now.
    if (marker.current?.runId !== process.env.GITHUB_RUN_ID) return console.log("Another run owns the status comment.");
    marker.current = null;
    const outcome = result
      ? { success: "✅ done", failed: "❌ failed", cancelled: "⏹ cancelled" }[result]
      : "⏹ stopped before the agent finished";
    const line = statusLine(task, outcome);
    const visible = pending ? `${line}\n\nPicking up the input that came in during this run.` : line;
    await gh.rest("PATCH", path, { body: renderStatus(visible, marker) });
  });

  if (result === "success") {
    await attempt("swap 👀 for 🚀", async () => {
      for (const subjectId of state.handled) {
        await gh.graphql(
          `mutation($id: ID!) {
            removeReaction(input: { subjectId: $id, content: EYES }) { clientMutationId }
            addReaction(input: { subjectId: $id, content: ROCKET }) { clientMutationId }
          }`,
          { id: subjectId },
        );
      }
    });
  }

  // Only a task that isn't interruptible set `agent:working`, and only its input waits for it.
  if (!interruptible) {
    await attempt("remove agent:working", () =>
      gh.rest("DELETE", `/repos/${repo}/issues/${number}/labels/agent%3Aworking`).catch((error: Error) => {
        if (!error.message.includes(": 404 ")) throw error;
      }),
    );
  }
  if (pending) {
    await attempt("dispatch a comment response", async () => {
      await gh.rest("DELETE", `/repos/${repo}/issues/${number}/labels/agent%3Ainput-pending`);
      // GITHUB_TOKEN is enough: a repository_dispatch it sends still starts workflows.
      await github(input("dispatch_token")).rest("POST", `/repos/${process.env.GITHUB_REPOSITORY}/dispatches`, {
        event_type: "asf",
        client_payload: {
          repo,
          number: Number(number),
          kind: input("kind"),
          event: "input-pending",
          action: null,
          actor: `${input("app_slug")}[bot]`,
          label: null,
          comment_id: null,
          review_id: null,
        },
      });
    });
  }
}

process.exit(failed ? 1 : 0);
