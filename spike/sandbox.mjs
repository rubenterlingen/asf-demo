// Throwaway spike for #80 (Q144). Never merged: it answers how fast a warm Copilot session in a
// named, persistent Vercel Sandbox is, and whether Copilot CLI runs with its token brokered by the
// sandbox's firewall. Runs from .github/workflows/spike-sandbox.yml; prints a timing table.
import { randomUUID } from "node:crypto";
import { Sandbox } from "@vercel/sandbox";

const token = process.env.COPILOT_GITHUB_TOKEN;
const model = process.env.ASF_COPILOT_MODEL;
if (!token) throw new Error("COPILOT_GITHUB_TOKEN is missing.");

const rows = [];
const time = async (label, fn) => {
  const start = Date.now();
  try {
    const value = await fn();
    rows.push([label, ((Date.now() - start) / 1000).toFixed(1), "ok"]);
    return value;
  } catch (error) {
    rows.push([label, ((Date.now() - start) / 1000).toFixed(1), `failed: ${String(error).slice(0, 200)}`]);
    return undefined;
  }
};

const session = randomUUID();
const copilotArgs = (prompt) => [
  "-p", prompt, "--session-id", session, "--allow-all-tools", "-s",
  ...(model ? ["--model", model] : []),
];

/** Runs one prompt; returns its stdout, or throws with its stderr. */
async function prompt(sandbox, text, env) {
  const result = await sandbox.runCommand({ cmd: "copilot", args: copilotArgs(text), env });
  const out = (await result.stdout()).trim();
  if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${(await result.stderr()).trim()}`);
  return out;
}

async function ensureCopilot(sandbox) {
  const has = await sandbox.runCommand("bash", ["-c", "command -v copilot || true"]);
  if ((await has.stdout()).trim()) return "preinstalled";
  const install = await sandbox.runCommand({ cmd: "npm", args: ["install", "-g", "@github/copilot"], sudo: true });
  if (install.exitCode !== 0) throw new Error(await install.stderr());
  return "installed";
}

const name = `asf-spike-${process.env.GITHUB_RUN_ID ?? Date.now()}`;
const answers = {};

// A: the warm session, token in the VM's env (the baseline).
const env = { COPILOT_GITHUB_TOKEN: token };
const a = await time("A create (named, persistent)", () =>
  Sandbox.create({ name, persistent: true, timeout: 15 * 60_000 }),
);
if (a) {
  answers.install = await time("A copilot on the VM", () => ensureCopilot(a));
  answers.first = await time("A prompt 1 (new session)", () =>
    prompt(a, "Remember the number 4217. Reply with OK only.", env),
  );
  answers.warm = await time("A prompt 2 (same VM, same session)", () =>
    prompt(a, "Which number did I ask you to remember? Reply with the number only.", env),
  );
  await time("A extendTimeout 15 min", () => a.extendTimeout(15 * 60_000));
  await time("A stop (snapshots the filesystem)", () => a.stop());
  const resumed = await time("A get by name", () => Sandbox.get({ name }));
  if (resumed) {
    answers.resumed = await time("A prompt 3 (after stop + resume)", () =>
      prompt(resumed, "Which number did I ask you to remember? Reply with the number only.", env),
    );
    await time("A stop again", () => resumed.stop());
  }
}

// B: the token brokered by the firewall; the VM holds a dummy. Allow-all, so a failure is about
// the token, not about a blocked host.
const b = await time("B create (brokered token)", () =>
  Sandbox.create({
    persistent: false,
    timeout: 10 * 60_000,
    networkPolicy: {
      allow: [
        { domain: "api.githubcopilot.com", transform: { headers: { authorization: `Bearer ${token}` } } },
        { domain: "api.individual.githubcopilot.com", transform: { headers: { authorization: `Bearer ${token}` } } },
        { domain: "api.business.githubcopilot.com", transform: { headers: { authorization: `Bearer ${token}` } } },
        { domain: "api.github.com", transform: { headers: { authorization: `Bearer ${token}` } } },
        { domain: "registry.npmjs.org" },
      ],
    },
  }),
);
if (b) {
  await time("B copilot on the VM", () => ensureCopilot(b));
  answers.brokered = await time("B prompt (dummy token in the VM)", () =>
    prompt(b, "Reply with OK only.", { COPILOT_GITHUB_TOKEN: "github_pat_dummy" }),
  );
  await time("B stop", () => b.stop());
}

const table = [
  "| Step | Seconds | Result |",
  "|---|---:|---|",
  ...rows.map(([label, s, result]) => `| ${label} | ${s} | ${result.replaceAll("|", "\\|")} |`),
  "",
  `Answers: ${JSON.stringify(answers)}`,
  `Sandbox name: ${name} (persistent; delete it once read).`,
].join("\n");
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
}
