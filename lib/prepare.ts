// What a task collects for its agent before the agent starts, beside the workspace: the runner
// runs a task's preparation as the task begins, and passes its prompt arguments on to the prompt.
// The agent gets no secret from it. Apart from lib/tasks.ts, as the router has no use for it.
import { issueRef, type FactoryRepo, type GitHub } from "./github.ts";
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
  /** Where the factory's runs are, and their logs. */
  runs: FactoryRepo;
  /** The factory's own repo, owner/name: a retro files the factory's tickets there. */
  own: string;
  subject: SubjectRef;
  /** The subject as Begin read it first. */
  view: SubjectView;
  /** A folder of the run's own, for what the agent reads. */
  dir: string;
};

export type Preparation = (context: PrepareContext) => Promise<{ promptArgs: Record<string, string> }>;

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
  return { promptArgs: { TICKETS: tickets.join("\n") || "None: the PR names no ticket." } };
};

const PREPARATIONS: Partial<Record<TaskName, Preparation>> = {
  retro: prepareRetro,
  review: prepareReview,
};

/** The prompt arguments of the task's own preparation, when it has one. */
export async function prepareTask(task: string, context: PrepareContext): Promise<Record<string, string>> {
  const preparation = isTask(task) ? PREPARATIONS[task] : undefined;
  return preparation ? (await preparation(context)).promptArgs : {};
}
