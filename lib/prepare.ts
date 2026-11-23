// What a task collects for its agent before the agent starts, beside the workspace. Begin runs a
// task's preparation after the working comment; run.ts passes the prompt arguments it keeps in the
// run's state on to the prompt, and the agent gets its secrets as environment variables. Apart from
// lib/tasks.ts, as the router and the webhook receiver have no use for it.
import { readState, writeState, type Run } from "./base.ts";
import { connectFactoryTracker, exportSecret } from "./env.ts";
import { issueRef, type Asf, type GitHub } from "./github.ts";
import type { TrackerOf } from "./outbox.ts";
import { prepareRetro } from "./retro-inputs.ts";
import type { SubjectRef } from "./subject.ts";
import type { SubjectView } from "./tracker.ts";
import { ticketsOfPr, type Trackers } from "./trackers.ts";
import { element, escapeText, inline } from "./xml.ts";
import { isTask, type TaskName } from "./tasks.ts";

export type PrepareContext = {
  /** The git host. */
  gh: GitHub;
  /** The target repo's ticket trackers. */
  trackers: Trackers;
  asf: Asf;
  subject: SubjectRef;
  /** The subject as Begin read it first. */
  view: SubjectView;
  /** A folder of the run's own, for what the agent reads. */
  dir: string;
  /** The factory's own ticket tracker, to read: a retro's factory tickets are there. */
  factory: () => Promise<TrackerOf>;
};

export type Preparation = (
  context: PrepareContext,
) => Promise<{ promptArgs: Record<string, string>; secrets: Record<string, string> }>;

/** Triage's: the labels the ticket had as the run began, as `{{LABELS}}`. */
const prepareTriage: Preparation = ({ view }) =>
  Promise.resolve({
    promptArgs: { LABELS: view.labels.length ? view.labels.map((l) => `\`${l}\``).join(", ") : "none" },
    secrets: {},
  });

/**
 * Review's: every ticket the PR names, by each tracker's convention (lib/trackers.ts ticketsOfPr),
 * as its ticket tracker has it, each with its title and body, which holds its plan, as
 * `{{TICKETS}}`.
 */
const prepareReview: Preparation = async ({ gh, trackers, subject }) => {
  const tickets = [];
  for (const ticket of ticketsOfPr(subject.repo, await gh.closingOf(issueRef(subject)))) {
    const view = await trackers.of(ticket).read(ticket);
    const key = ticket.key;
    const body = view.conversation.find((entry) => entry.kind === "ticket body");
    tickets.push(
      element(
        "ticket",
        { number: key, url: body?.url },
        [inline("title", body?.title ?? ""), element("body", {}, escapeText((body?.body ?? "").trim()))].join(
          "\n",
        ),
      ),
    );
  }
  return { promptArgs: { TICKETS: tickets.join("\n") || "None: the PR names no ticket." }, secrets: {} };
};

const PREPARATIONS: Partial<Record<TaskName, Preparation>> = {
  retro: prepareRetro,
  review: prepareReview,
  triage: prepareTriage,
};

/** Runs the task's preparation, if it has one, once begin() has written the run's state. */
export async function prepareRun(
  run: Run,
  context: Omit<PrepareContext, "factory" | "subject">,
  stateFile: string,
): Promise<void> {
  const preparation = isTask(run.task) ? PREPARATIONS[run.task] : undefined;
  const state = await readState(stateFile);
  if (!preparation || !state) return;
  const factory = () => connectFactoryTracker(context.asf.repo, { issues: "read" });
  const { promptArgs, secrets } = await preparation({ ...context, subject: run.subject, factory });
  await writeState(stateFile, { ...state, promptArgs });
  for (const [name, value] of Object.entries(secrets)) await exportSecret(name, value);
}
