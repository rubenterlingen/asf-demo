// Stands in for the `claude` or `copilot` CLI that Sandcastle starts (FAKE_AGENT says which). It
// prints that CLI's JSON lines and acts out the scenario in FAKE_CLAUDE (JSON, see Scenario), in
// the directory it runs in.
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
  /** Post this comment on the run's ticket or PR, with the run's GH_TOKEN, and the reply tag its prompt gives. */
  reply?: string;
};

const scenario = JSON.parse(process.env.FAKE_CLAUDE ?? "{}") as Scenario;
const copilot = process.env.FAKE_AGENT === "copilot";
// Claude reads the prompt from stdin; Copilot gets it as the argument after -p.
const prompt = copilot ? `${process.argv[process.argv.indexOf("-p") + 1] ?? ""}\n` : readFileSync(0, "utf8");
// A non-interactive Copilot run without --allow-all-tools is denied every tool, so it can't work.
if (copilot && (!process.env.COPILOT_GITHUB_TOKEN || !process.argv.includes("--allow-all-tools"))) {
  console.error("Copilot needs COPILOT_GITHUB_TOKEN and --allow-all-tools.");
  process.exit(1);
}
const say = (text: string) => {
  console.log(
    JSON.stringify(
      copilot
        ? { type: "assistant.message", data: { content: text } }
        : { type: "assistant", message: { content: [{ type: "text", text }] } },
    ),
  );
};

if (scenario.promptLog) appendFileSync(scenario.promptLog, prompt);

if (scenario.commit) {
  writeFileSync(scenario.commit.file, scenario.commit.content);
  execFileSync("git", ["add", scenario.commit.file]);
  execFileSync("git", ["commit", "-qm", `Add ${scenario.commit.file}`]);
  execFileSync("git", ["push", "-q", "-u", "origin", "HEAD"]);
  say(`Committed ${scenario.commit.file}.`);
}

if (scenario.reply) {
  const { GITHUB_API_URL, GH_TOKEN, ASF_REPO, ASF_NUMBER } = process.env;
  const url = `${GITHUB_API_URL ?? ""}/repos/${ASF_REPO ?? ""}/issues/${ASF_NUMBER ?? ""}/comments`;
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${GH_TOKEN ?? ""}` },
    body: JSON.stringify({
      body: [scenario.reply, /<!-- asf-reply \S+ \S+ -->/.exec(prompt)?.[0]].filter(Boolean).join("\n\n"),
    }),
  });
  if (!response.ok) throw new Error(`The reply failed: ${String(response.status)}`);
  say("Replied.");
}

if (scenario.hangAfter) {
  writeFileSync(scenario.hangAfter, String(process.pid));
  setInterval(() => undefined, 1000);
} else {
  const result = scenario.complete === false ? "Done, without the signal." : "<promise>COMPLETE</promise>";
  say(result);
  if (!copilot) console.log(JSON.stringify({ type: "result", result }));
}
