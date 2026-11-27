// The sandbox seam's Vercel adapter (lib/sandbox.ts), against a stand-in for @vercel/sandbox's
// Sandbox class that records what the adapter asked of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { vercelSandboxes, type VercelSandboxClass } from "../lib/sandbox.ts";

type Params = Parameters<VercelSandboxClass["getOrCreate"]>[0];

/** A stand-in SDK whose named sandbox is `state`: none yet, stopped, or running. */
function sdk(state: "none" | "stopped" | "running", setupExit = 0) {
  const calls: string[] = [];
  const commands = new Map<string, { exitCode: number | null }>([["old", { exitCode: null }]]);
  const vm = {
    runCommand(params: { cmd: string; args: string[]; sudo?: boolean; detached?: boolean }) {
      calls.push(
        `run ${params.sudo ? "sudo " : ""}${params.detached ? "detached " : ""}${params.args.join(" ")}`,
      );
      const id = `cmd-${String(commands.size)}`;
      commands.set(id, { exitCode: params.detached ? null : setupExit });
      return Promise.resolve({
        cmdId: id,
        exitCode: params.detached ? null : setupExit,
        stderr: () => Promise.resolve("no such package"),
      });
    },
    getCommand(id: string) {
      const command = commands.get(id) ?? { exitCode: 0 };
      return Promise.resolve({
        exitCode: command.exitCode,
        kill: () => {
          calls.push(`kill ${id}`);
          return Promise.resolve();
        },
      });
    },
    writeFiles(files: { path: string; content: string }[]) {
      calls.push(`write ${files.map((f) => f.path).join(" ")}`);
      return Promise.resolve();
    },
    readFileToBuffer() {
      return Promise.resolve(null);
    },
    update(params: unknown) {
      calls.push(`update ${JSON.stringify(params)}`);
      return Promise.resolve();
    },
    extendTimeout(ms: number) {
      calls.push(`extend ${String(ms)}`);
      return Promise.resolve();
    },
    stop() {
      calls.push("stop");
      return Promise.resolve();
    },
  };
  const Sandbox: VercelSandboxClass = {
    async getOrCreate(params: Params) {
      calls.push(
        `getOrCreate ${params.name} persistent=${String(params.persistent)} resume=${String(params.resume)} timeout=${String(params.timeout)}`,
      );
      calls.push(`policy ${JSON.stringify(params.networkPolicy)}`);
      if (state === "none") await params.onCreate(vm);
      if (state === "stopped") await params.onResume(vm);
      return vm;
    },
  };
  return { Sandbox, calls };
}

const options = {
  egress: [
    { host: "asf.example", headers: { authorization: "Bearer pass" } },
    { host: "*.githubcopilot.com", headers: { authorization: "Bearer real" }, onlyWith: "dummy.1" },
    { host: "registry.npmjs.org" },
  ],
  idleMs: 900_000,
  setup: ["npm install -g tool", "git clone repo"],
};

test("a new sandbox is persistent and named, runs its setup once, and reaches only its egress", async () => {
  const { Sandbox, calls } = sdk("none");

  const { found } = await vercelSandboxes(Sandbox).getOrCreate("asf-owner-repo-7", options);

  assert.equal(found, "created");
  assert.deepEqual(calls, [
    "getOrCreate asf-owner-repo-7 persistent=true resume=true timeout=900000",
    `policy ${JSON.stringify({
      allow: {
        "asf.example": [{ transform: [{ headers: { authorization: "Bearer pass" } }] }],
        "*.githubcopilot.com": [
          {
            match: { headers: [{ key: { exact: "authorization" }, value: { regex: ".*dummy\\.1.*" } }] },
            transform: [{ headers: { authorization: "Bearer real" } }],
          },
        ],
        "registry.npmjs.org": [],
      },
    })}`,
    "run -c npm install -g tool",
    "run -c git clone repo",
  ]);
});

test("a sandbox that was there, stopped or running, gets this run's egress in place of its old one", async () => {
  for (const [state, expected] of [
    ["stopped", "resumed"],
    ["running", "running"],
  ] as const) {
    const { Sandbox, calls } = sdk(state);

    const { found } = await vercelSandboxes(Sandbox).getOrCreate("asf-owner-repo-7", options);

    assert.equal(found, expected);
    assert.equal(calls.filter((c) => c.startsWith("run")).length, 0, "no setup");
    assert.match(calls.at(-1) ?? "", /^update \{"networkPolicy":\{"allow":\{"asf\.example"/);
  }
});

test("a failed setup fails getOrCreate, with its error", async () => {
  const { Sandbox } = sdk("none", 1);

  await assert.rejects(
    vercelSandboxes(Sandbox).getOrCreate("s", options),
    /Setup failed: npm install -g tool: no such package/,
  );
});

test("run kills the command it replaces while that runs, writes its files, and starts the script detached", async () => {
  const { Sandbox, calls } = sdk("running");
  const { sandbox } = await vercelSandboxes(Sandbox).getOrCreate("s", options);
  calls.length = 0;

  const id = await sandbox.run("node run.mjs", { files: [{ path: "/a", content: "x" }], replaces: "old" });
  await sandbox.run("node again.mjs", { files: [], replaces: "cmd-1" });
  await sandbox.extend(900_000);
  await sandbox.stop();

  assert.equal(id, "cmd-1");
  assert.deepEqual(calls, [
    "kill old",
    "write /a",
    "run detached -c node run.mjs",
    "kill cmd-1",
    "run detached -c node again.mjs",
    "extend 900000",
    "stop",
  ]);
  assert.equal(await sandbox.readBundle("/b.bundle"), undefined);
});
