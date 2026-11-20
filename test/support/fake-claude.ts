// Stands in for the `claude` CLI that Sandcastle starts. It prints Claude Code's stream-json
// and acts out the scenario in FAKE_CLAUDE (JSON, see Scenario), in the directory it runs in.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

export type Scenario = {
  /** Commit this file and push it to the current branch. */
  commit?: { file: string; content: string };
  /** Emit the completion signal (default true). */
  complete?: boolean;
  /** Write this file once started, then hang until killed. */
  hangAfter?: string;
  /** Append the prompt it received to this file. */
  promptLog?: string;
};

const scenario = JSON.parse(process.env.FAKE_CLAUDE ?? "{}") as Scenario;
const prompt = readFileSync(0, "utf8");
const say = (text: string) => {
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
};

if (scenario.promptLog) appendFileSync(scenario.promptLog, prompt);

if (scenario.commit) {
  writeFileSync(scenario.commit.file, scenario.commit.content);
  execFileSync("git", ["add", scenario.commit.file]);
  execFileSync("git", ["commit", "-qm", `Add ${scenario.commit.file}`]);
  execFileSync("git", ["push", "-q", "-u", "origin", "HEAD"]);
  say(`Committed ${scenario.commit.file}.`);
}

if (scenario.hangAfter) {
  writeFileSync(scenario.hangAfter, String(process.pid));
  setInterval(() => undefined, 1000);
} else {
  const result = scenario.complete === false ? "Done, without the signal." : "<promise>COMPLETE</promise>";
  say(result);
  console.log(JSON.stringify({ type: "result", result }));
}
