// The prompts of the tasks on the sandbox route (lib/sandbox-route.ts), as a module: the
// receiver's function bundles them, where a prompt file beside it isn't there to read. A task that
// moves to the sandbox route brings its prompt here from runner/tasks/. The `{{KEY}}` values on
// offer are the ones runner/action/action.yml lists, but those only Actions has.
import type { TaskName } from "./tasks.ts";

export const SANDBOX_PROMPTS: Partial<Record<TaskName, string>> = {
  smoke: `This run checks that a run works end to end, through the \`asf\` tools. It reads, and writes one reply.

1. Call \`find_tickets\` with \`label\` set to \`agent:smoke\`.
2. Print how many tickets it found.
3. Reply with \`reply\`, one line: "I finished the smoke test."

Your reply ends the run: the run's tag is added to it for you. The run is done once the reply is posted.
`,
};
